import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatInterval,
  generateLoopId,
  invalidIntervalMessage,
  isValidLoopId,
  LOOP_SUBCOMMANDS,
  loopCompletions,
  MIN_INTERVAL_MS,
  parseDurationMs,
  parseInterval,
  parseLoopCommand,
  parseStopAt,
  slugify,
} from '../parse.ts'

describe('parseInterval', () => {
  it('accepts integer values with single-letter units and optional spaces', () => {
    assert.equal(parseInterval('60s'), MIN_INTERVAL_MS)
    assert.equal(parseInterval('30m'), 1_800_000)
    assert.equal(parseInterval(' 2h '), 7_200_000)
    assert.equal(parseInterval('1d'), 86_400_000)
    assert.equal(parseInterval('1w'), 604_800_000)
    assert.equal(parseInterval('45 M'), 2_700_000)
    assert.equal(parseInterval('2H'), 7_200_000)
  })

  it('rejects zero, negative, fractional, unknown units, and under-60s values', () => {
    for (const bad of [
      '',
      '0m',
      '-5m',
      '1.5h',
      '30',
      '30min',
      '30ms',
      'abc',
      '59s',
      '1x',
      '30mm',
      '999999999999999999999w',
    ]) {
      assert.equal(parseInterval(bad), null, `expected ${JSON.stringify(bad)} to be invalid`)
    }
  })

  it('parses durations below the interval minimum but rejects non-positive values', () => {
    assert.equal(parseDurationMs('30s'), 30_000)
    assert.equal(parseDurationMs('0s'), null)
    assert.equal(parseDurationMs('-1m'), null)
    assert.match(invalidIntervalMessage('5s'), /minimum 60s/)
  })

  it('formats intervals compactly', () => {
    assert.equal(formatInterval(1_800_000), '30m')
    assert.equal(formatInterval(3_600_000), '1h')
    assert.equal(formatInterval(86_400_000), '1d')
    assert.equal(formatInterval(604_800_000), '1w')
    assert.equal(formatInterval(90_000), '90s')
    assert.equal(formatInterval(5_400_000), '90m')
  })
})

describe('parseStopAt', () => {
  const now = new Date(2027, 0, 2, 14, 0, 0, 0).getTime()

  it('accepts relative durations with or without a leading plus', () => {
    assert.equal(parseStopAt('+24h', now), now + 24 * 3_600_000)
    assert.equal(parseStopAt('24h', now), now + 24 * 3_600_000)
    assert.equal(parseStopAt('30m', now), now + 30 * 60_000)
    assert.equal(parseStopAt('1d', now), now + 86_400_000)
  })

  it('interprets local HH:MM as today when still in the future, else tomorrow', () => {
    const laterToday = new Date(2027, 0, 2, 14, 15, 0, 0).getTime()
    assert.equal(parseStopAt('14:15', now), laterToday)
    const tomorrow = new Date(2027, 0, 3, 13, 59, 0, 0).getTime()
    assert.equal(parseStopAt('13:59', now), tomorrow)
    // Exactly now is not "still in the future".
    assert.equal(parseStopAt('14:00', now), new Date(2027, 0, 3, 14, 0, 0, 0).getTime())
    assert.equal(parseStopAt('25:00', now), null)
    assert.equal(parseStopAt('12:60', now), null)
  })

  it('accepts absolute ISO-8601 datetimes and rejects invalid ones', () => {
    const iso = new Date(2027, 0, 2, 14, 15, 0, 0).getTime()
    assert.equal(parseStopAt('2027-01-02T14:15', now), iso)
    assert.equal(parseStopAt('2027-01-02T14:15:30', now), iso + 30_000)
    assert.equal(parseStopAt('2027-02-30T10:00', now), null)
    assert.equal(parseStopAt('2027-01-02T25:00', now), null)
    assert.equal(parseStopAt('not-a-time', now), null)
    assert.equal(parseStopAt('', now), null)
    const withZone = parseStopAt('2027-01-02T14:15:00Z', now)
    assert.ok(withZone !== null && Number.isFinite(withZone))
  })

  it('rejects impossible dates for both zoned and unzoned ISO forms (no normalization)', () => {
    // Date.parse would normalize these to March 2; strict validation must reject them.
    assert.equal(parseStopAt('2027-02-30T10:00Z', now), null)
    assert.equal(parseStopAt('2027-02-30T10:00+02:00', now), null)
    assert.equal(parseStopAt('2027-02-29T10:00', now), null)
    assert.equal(parseStopAt('2027-04-31T10:00Z', now), null)
    assert.equal(parseStopAt('2027-13-01T10:00Z', now), null)
    // Valid leap day and day after are accepted.
    assert.ok(parseStopAt('2028-02-29T10:00Z', now) !== null)
    assert.ok(parseStopAt('2028-02-29T10:00', now) !== null)
  })

  it('keeps local fractional seconds instead of silently dropping them', () => {
    const expected = new Date(2027, 0, 2, 14, 15, 30, 250).getTime()
    assert.equal(parseStopAt('2027-01-02T14:15:30.250', now), expected)
    assert.equal(
      parseStopAt('2027-01-02T14:15:30.25', now),
      new Date(2027, 0, 2, 14, 15, 30, 250).getTime(),
    )
  })
})

describe('loop id rules', () => {
  it('slugifies names to lowercase [a-z0-9-] capped at 32 chars', () => {
    assert.equal(slugify('PR Check!!'), 'pr-check')
    assert.equal(slugify('  nightly__build  '), 'nightly-build')
    assert.equal(slugify('a'.repeat(50)).length, 32)
    assert.equal(slugify('!!!'), '')
  })

  it('validates ids', () => {
    assert.equal(isValidLoopId('pr-check'), true)
    assert.equal(isValidLoopId('loop-1'), true)
    assert.equal(isValidLoopId('A_b9'), true)
    assert.equal(isValidLoopId(''), false)
    assert.equal(isValidLoopId('-bad'), false)
    assert.equal(isValidLoopId('has space'), false)
    assert.equal(isValidLoopId('x'.repeat(65)), false)
  })

  it('generates slug ids and rejects duplicates; falls back to loop-<n>', () => {
    assert.deepEqual(generateLoopId([], 'PR Check'), { ok: true, id: 'pr-check' })
    assert.deepEqual(generateLoopId(['pr-check'], 'PR Check'), {
      ok: false,
      error: 'Loop "pr-check" already exists.',
    })
    assert.deepEqual(generateLoopId([], undefined), { ok: true, id: 'loop-1' })
    assert.deepEqual(generateLoopId(['loop-1'], undefined), { ok: true, id: 'loop-2' })
    assert.deepEqual(generateLoopId(['loop-1', 'loop-3'], undefined), { ok: true, id: 'loop-2' })
    assert.deepEqual(generateLoopId([], '!!!'), {
      ok: false,
      error: 'Name "!!!" does not produce a valid loop id.',
    })
  })
})

describe('parseLoopCommand', () => {
  const now = new Date(2027, 0, 2, 14, 0, 0, 0).getTime()

  it('parses bare and simple subcommands', () => {
    assert.deepEqual(parseLoopCommand(''), { action: 'list' })
    assert.deepEqual(parseLoopCommand('   '), { action: 'list' })
    assert.deepEqual(parseLoopCommand('list'), { action: 'list' })
    assert.deepEqual(parseLoopCommand('status'), { action: 'list' })
    assert.deepEqual(parseLoopCommand('help'), { action: 'help' })
    assert.deepEqual(parseLoopCommand('clear'), { action: 'clear' })
    assert.deepEqual(parseLoopCommand('stop pr-check'), { action: 'stop', id: 'pr-check' })
    assert.deepEqual(parseLoopCommand('cancel pr-check'), { action: 'stop', id: 'pr-check' })
    assert.deepEqual(parseLoopCommand('remove pr-check'), { action: 'stop', id: 'pr-check' })
    assert.deepEqual(parseLoopCommand('run pr-check'), { action: 'run', id: 'pr-check' })
    assert.deepEqual(parseLoopCommand('history'), { action: 'history' })
    assert.deepEqual(parseLoopCommand('history pr-check'), { action: 'history', id: 'pr-check' })
  })

  it('parses add with all flags in any order before the prompt', () => {
    const parsed = parseLoopCommand(
      'add 30m --name pr-check --model provider-a/model-b --thinking high --extensions npm:ext-a,./ext-b.ts --iterations 3 --stop-at 2027-01-02T14:15 Check open PRs',
      now,
    )
    assert.deepEqual(parsed, {
      action: 'add',
      input: {
        interval: '30m',
        prompt: 'Check open PRs',
        name: 'pr-check',
        model: 'provider-a/model-b',
        thinking: 'high',
        extensions: ['npm:ext-a', './ext-b.ts'],
        maxIterations: 3,
        stopAt: '2027-01-02T14:15',
      },
    })

    const reordered = parseLoopCommand(
      'add 2h --stop-after 24h --max-iterations 2 --model provider-a/model-c do the thing',
      now,
    )
    assert.deepEqual(reordered, {
      action: 'add',
      input: {
        interval: '2h',
        prompt: 'do the thing',
        model: 'provider-a/model-c',
        maxIterations: 2,
        stopAfter: '24h',
      },
    })
  })

  it('treats prompt text after the first non-flag token verbatim, even with flag-looking text', () => {
    const parsed = parseLoopCommand('add 30m check PRs --verbose and --model not-a-flag', now)
    assert.equal(parsed.action, 'add')
    if (parsed.action === 'add') {
      assert.equal(parsed.input.prompt, 'check PRs --verbose and --model not-a-flag')
      assert.equal(parsed.input.model, undefined)
      assert.equal(parsed.input.interval, '30m')
    }
  })

  it('supports -- to end flags and quoted flag values', () => {
    const parsed = parseLoopCommand('add 1h -- --flag prompt text', now)
    assert.equal(parsed.action, 'add')
    if (parsed.action === 'add') {
      assert.equal(parsed.input.prompt, '--flag prompt text')
      assert.equal(parsed.input.interval, '1h')
    }
    const quoted = parseLoopCommand('add 1h --name "my loop" do work', now)
    assert.equal(quoted.action, 'add')
    if (quoted.action === 'add') {
      assert.equal(quoted.input.name, 'my loop')
      assert.equal(quoted.input.prompt, 'do work')
    }
  })

  it('rejects duplicate flags, unknowns, missing values and bad arguments', () => {
    const duplicate = parseLoopCommand('add 30m --model a/b --model c/d foo', now)
    assert.equal(duplicate.action, 'error')
    if (duplicate.action === 'error') assert.match(duplicate.message, /Duplicate flag --model/)

    const duplicateIterations = parseLoopCommand(
      'add 30m --iterations 2 --max-iterations 3 foo',
      now,
    )
    assert.equal(duplicateIterations.action, 'error')
    if (duplicateIterations.action === 'error') {
      assert.match(duplicateIterations.message, /Duplicate flag --max-iterations/)
    }

    const unknown = parseLoopCommand('add 30m --bogus 1 foo', now)
    assert.equal(unknown.action, 'error')
    if (unknown.action === 'error') assert.match(unknown.message, /Unknown flag --bogus/)

    const missingValue = parseLoopCommand('add 30m --name', now)
    assert.equal(missingValue.action, 'error')

    const missingPrompt = parseLoopCommand('add 30m --name x', now)
    assert.equal(missingPrompt.action, 'error')
    if (missingPrompt.action === 'error') assert.match(missingPrompt.message, /prompt is required/i)

    const badCommand = parseLoopCommand('frobnicate', now)
    assert.equal(badCommand.action, 'error')
    if (badCommand.action === 'error') assert.match(badCommand.message, /Unknown \/loop subcommand/)

    assert.equal(parseLoopCommand('stop', now).action, 'error')
    assert.equal(parseLoopCommand('stop a b', now).action, 'error')
    assert.equal(parseLoopCommand('history a b', now).action, 'error')
    assert.equal(parseLoopCommand('list extra', now).action, 'error')
  })

  it('rejects a flag whose next token starts with -- as a missing value', () => {
    const missingName = parseLoopCommand('add 1m --name --iterations 1 Hi', now)
    assert.equal(missingName.action, 'error')
    if (missingName.action === 'error') assert.match(missingName.message, /--name requires a value/)

    const missingIterations = parseLoopCommand('add 1m --iterations --name x Hi', now)
    assert.equal(missingIterations.action, 'error')
    if (missingIterations.action === 'error')
      assert.match(missingIterations.message, /--iterations requires a value/)

    const missingModel = parseLoopCommand('add 1m --model --thinking high Hi', now)
    assert.equal(missingModel.action, 'error')

    // Explicit quoting or = escaping still allows a flag-looking value.
    const quoted = parseLoopCommand('add 1m --name "--iterations" Hi', now)
    assert.equal(quoted.action, 'add')
    if (quoted.action === 'add') {
      assert.equal(quoted.input.name, '--iterations')
      assert.equal(quoted.input.prompt, 'Hi')
      assert.equal(quoted.input.maxIterations, undefined)
    }
    const inline = parseLoopCommand('add 1m --name=--iterations Hi', now)
    assert.equal(inline.action, 'add')
    if (inline.action === 'add') assert.equal(inline.input.name, '--iterations')
  })

  it('supports quoted inline = flag values without losing following flags or bounds', () => {
    const parsed = parseLoopCommand('add 1m --name="My Loop" --iterations 1 hi', now)
    assert.equal(parsed.action, 'add')
    if (parsed.action === 'add') {
      assert.equal(parsed.input.name, 'My Loop')
      assert.equal(parsed.input.maxIterations, 1)
      assert.equal(parsed.input.prompt, 'hi')
    }

    const single = parseLoopCommand("add 1m --name='Nightly Build' --iterations 2 do work", now)
    assert.equal(single.action, 'add')
    if (single.action === 'add') {
      assert.equal(single.input.name, 'Nightly Build')
      assert.equal(single.input.maxIterations, 2)
      assert.equal(single.input.prompt, 'do work')
    }

    const extensions = parseLoopCommand(
      'add 1m --extensions="npm:ext-a,./ext-b.ts" --name=quoted run it',
      now,
    )
    assert.equal(extensions.action, 'add')
    if (extensions.action === 'add') {
      assert.deepEqual(extensions.input.extensions, ['npm:ext-a', './ext-b.ts'])
      assert.equal(extensions.input.name, 'quoted')
      assert.equal(extensions.input.prompt, 'run it')
    }

    const unterminated = parseLoopCommand('add 1m --name="oops hi', now)
    assert.equal(unterminated.action, 'error')
    if (unterminated.action === 'error') assert.match(unterminated.message, /Unterminated quote/)

    const trailing = parseLoopCommand('add 1m --name="My Loop"x hi', now)
    assert.equal(trailing.action, 'error')
    if (trailing.action === 'error')
      assert.match(trailing.message, /Unexpected text after quoted value/)
  })

  it('takes the prompt after flags verbatim, including quotes and @', () => {
    const unterminated = parseLoopCommand('add 30m "unterminated', now)
    assert.equal(unterminated.action, 'add')
    if (unterminated.action === 'add') assert.equal(unterminated.input.prompt, '"unterminated')

    const mixedQuotes = parseLoopCommand('add 30m --name x check \'a b\' "c"', now)
    assert.equal(mixedQuotes.action, 'add')
    if (mixedQuotes.action === 'add') {
      assert.equal(mixedQuotes.input.prompt, 'check \'a b\' "c"')
      assert.equal(mixedQuotes.input.name, 'x')
    }

    const atPrompt = parseLoopCommand('add 30m @team check status', now)
    assert.equal(atPrompt.action, 'add')
    if (atPrompt.action === 'add') assert.equal(atPrompt.input.prompt, '@team check status')

    const afterSeparator = parseLoopCommand('add 30m -- @file "quoted"', now)
    assert.equal(afterSeparator.action, 'add')
    if (afterSeparator.action === 'add') assert.equal(afterSeparator.input.prompt, '@file "quoted"')
  })

  it('accepts the documented optional spacing in the add interval token', () => {
    const spaced = parseLoopCommand('add 30 m check status', now)
    assert.equal(spaced.action, 'add')
    if (spaced.action === 'add') {
      assert.equal(spaced.input.interval, '30 m')
      assert.equal(spaced.input.prompt, 'check status')
    }
    const spacedFlag = parseLoopCommand('add 1 h --name x do work', now)
    assert.equal(spacedFlag.action, 'add')
    if (spacedFlag.action === 'add') {
      assert.equal(spacedFlag.input.interval, '1 h')
      assert.equal(spacedFlag.input.prompt, 'do work')
    }
  })

  it('validates flag value formats', () => {
    assert.equal(parseLoopCommand('add 59s do', now).action, 'error')
    assert.equal(parseLoopCommand('add 30m --thinking turbo do', now).action, 'error')
    assert.equal(parseLoopCommand('add 30m --iterations 0 do', now).action, 'error')
    assert.equal(parseLoopCommand('add 30m --iterations 1.5 do', now).action, 'error')
    assert.equal(parseLoopCommand('add 30m --extensions ,,, do', now).action, 'error')
    assert.equal(parseLoopCommand('add 30m --stop-at nope do', now).action, 'error')
    assert.equal(parseLoopCommand('add 30m --stop-after nope do', now).action, 'error')
    assert.equal(parseLoopCommand('--name x 30m do', now).action, 'error')
  })
})

describe('loopCompletions', () => {
  it('completes subcommands and loop ids for stop/run/history', () => {
    const all = loopCompletions('', ['pr-check', 'nightly'])
    assert.equal(all?.length, LOOP_SUBCOMMANDS.length)
    assert.ok(all?.some((item) => item.value === 'add'))

    const stop = loopCompletions('st', ['pr-check'])
    assert.deepEqual(stop, [{ value: 'stop', label: 'stop <id> — remove a loop' }])

    const ids = loopCompletions('stop ', ['pr-check', 'nightly'])
    assert.deepEqual(ids, [
      { value: 'stop pr-check', label: 'pr-check' },
      { value: 'stop nightly', label: 'nightly' },
    ])
    const filtered = loopCompletions('history pr', ['pr-check', 'nightly'])
    assert.deepEqual(filtered, [{ value: 'history pr-check', label: 'pr-check' }])
    assert.equal(loopCompletions('stop zzz', ['pr-check']), null)
    assert.equal(loopCompletions('add ', ['pr-check']), null)
  })
})
