import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatCreatedNotice,
  formatHistory,
  formatList,
  formatResultMessage,
  formatShortNotice,
  formatSkippedNotice,
  formatStopNotice,
  HISTORY_EXCERPT_CHARS,
  helpText,
  isModelNotFound,
  MODEL_NOT_FOUND_HINT,
} from '../messages.ts'
import type { LoopRecord, RunRecord } from '../state.ts'

const NOW = new Date(2027, 0, 2, 14, 0, 0, 0).getTime()

function loop(overrides: Partial<LoopRecord> = {}): LoopRecord {
  return {
    id: 'pr-check',
    prompt: 'check PRs',
    intervalMs: 1_800_000,
    model: 'provider-a/model-b',
    cwd: '/tmp/project',
    createdAt: NOW,
    nextFireAt: NOW + 28 * 60_000 + 14_000,
    iterationsRun: 0,
    history: [],
    ...overrides,
  }
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: 'loop-pr-check-1',
    startedAt: new Date(2027, 0, 2, 9, 12, 0, 0).getTime(),
    endedAt: new Date(2027, 0, 2, 9, 12, 42, 0).getTime(),
    durationMs: 42_000,
    status: 'ok',
    exitCode: 0,
    error: null,
    output: '5 open PRs; 2 failing checks: #12, #19',
    ...overrides,
  }
}

describe('formatResultMessage and formatShortNotice', () => {
  it('formats ok results with status, duration seconds, model and excerpt', () => {
    const message = formatResultMessage(loop(), run())
    assert.equal(
      message,
      'Loop "pr-check" finished (ok, 42s, model provider-a/model-b) — 5 open PRs; 2 failing checks: #12, #19',
    )
    assert.equal(
      formatShortNotice(loop(), run()),
      'Loop "pr-check" ok (42s) — 5 open PRs; 2 failing checks: #12, #19',
    )
  })

  it('uses (no output) when the output is empty', () => {
    const message = formatResultMessage(loop(), run({ output: '' }))
    assert.match(message, /— \(no output\)$/)
  })

  it('includes the stderr excerpt and --extensions hint for explicit-extensions model-not-found failures', () => {
    const error = 'Model "provider-a/model-b" not found'
    const record = run({
      status: 'failed',
      exitCode: 1,
      error,
      output: '(no output)',
    })
    assert.equal(isModelNotFound(error), true)
    const explicitLoop = loop({ extensions: ['npm:ext-a'] })
    const message = formatResultMessage(explicitLoop, record)
    assert.match(message, /finished \(failed, 42s, model provider-a\/model-b\)/)
    assert.ok(message.includes(error))
    assert.ok(message.includes(MODEL_NOT_FOUND_HINT))
    assert.match(message, /--extensions/)
    assert.ok(formatShortNotice(explicitLoop, record).includes('--extensions'))
  })

  it('does not claim an explicit --extensions list for ambient model-not-found failures', () => {
    const error = 'Model "provider-a/model-b" not found'
    const record = run({ status: 'failed', exitCode: 1, error, output: '(no output)' })
    const ambientLoop = loop()
    const message = formatResultMessage(ambientLoop, record)
    assert.ok(message.includes(error))
    assert.ok(!message.includes(MODEL_NOT_FOUND_HINT))
    assert.ok(!formatShortNotice(ambientLoop, record).includes(MODEL_NOT_FOUND_HINT))
  })

  it('does not add the hint for ordinary failures and shows timeout/cancelled status', () => {
    const failed = formatResultMessage(
      loop(),
      run({ status: 'failed', exitCode: 1, error: 'syntax error', output: '(no output)' }),
    )
    assert.ok(!failed.includes(MODEL_NOT_FOUND_HINT))
    assert.match(failed, /failed/)

    const timeout = formatResultMessage(
      loop(),
      run({ status: 'timeout', exitCode: null, error: 'Timed out after 900s.', output: 'partial' }),
    )
    assert.match(timeout, /finished \(timeout, 42s, model provider-a\/model-b\) — Timed out/)

    const cancelled = formatResultMessage(
      loop(),
      run({ status: 'cancelled', exitCode: null, error: 'Cancelled.', output: '(no output)' }),
    )
    assert.match(cancelled, /finished \(cancelled, 42s/)
  })
})

describe('formatStopNotice', () => {
  it('formats iteration-limit stops', () => {
    const loopAtLimit = loop({ iterationsRun: 3, maxIterations: 3 })
    assert.equal(
      formatStopNotice(loopAtLimit, 'iterations'),
      'Loop "pr-check" stopped after 3 run(s) — iteration limit reached',
    )
  })

  it('formats stop-at notices with the local stop time and last fire time', () => {
    const stopAt = new Date(2027, 0, 2, 2, 15, 0, 0).getTime()
    const loopWithHistory = loop({
      stopAt,
      history: [run({ startedAt: new Date(2027, 0, 2, 2, 0, 0, 0).getTime(), endedAt: 0 })],
    })
    assert.equal(
      formatStopNotice(loopWithHistory, 'stop-at'),
      'Loop "pr-check" stopped — stop time 02:15 reached (last fire 02:00).',
    )
  })

  it('reports last fire never when only skipped runs exist', () => {
    const stopAt = new Date(2027, 0, 2, 2, 15, 0, 0).getTime()
    const loopWithSkips = loop({
      stopAt,
      history: [
        run({
          status: 'skipped',
          skippedReason: 'previous-run-active',
          startedAt: new Date(2027, 0, 2, 2, 0, 0, 0).getTime(),
        }),
      ],
    })
    assert.match(formatStopNotice(loopWithSkips, 'stop-at'), /\(last fire never\)\.$/)
  })
})

describe('formatList', () => {
  it('prints No loops. when empty', () => {
    assert.equal(formatList([], NOW), 'No loops.')
  })

  it('lists id, interval, countdown, model, extension mode and last status', () => {
    const ambient = loop({
      history: [run()],
    })
    const explicit = loop({
      id: 'nightly',
      model: 'provider-x/model-y',
      extensions: ['npm:ext-a', './ext-b.ts'],
      nextFireAt: NOW + 24 * 3_600_000,
      history: [run({ status: 'failed', exitCode: 1, error: 'boom' })],
    })
    const text = formatList([ambient, explicit], NOW)
    const lines = text.split('\n')
    assert.equal(lines.length, 2)
    assert.equal(
      lines[0],
      '#pr-check — every 30m · next 28:14 · model provider-a/model-b · ambient · last ok',
    )
    assert.equal(
      lines[1],
      '#nightly — every 30m · next 24:00 · model provider-x/model-y · extensions: npm:ext-a, ./ext-b.ts · last failed',
    )
  })

  it('shows live running elapsed when a run is active', () => {
    const active = new Map([['pr-check', { startedAt: NOW - 5_000 }]])
    assert.match(formatList([loop()], NOW, active), /running 0:05/)
  })
})

describe('formatHistory', () => {
  it('prints No loops. or No loop "<id>". for empty/unknown selections', () => {
    assert.equal(formatHistory([], undefined, NOW), 'No loops.')
    assert.equal(formatHistory([loop()], 'missing', NOW), 'No loop "missing".')
  })

  it('groups rows newest first with status, duration, skipped reason and clipped excerpts', () => {
    const longOutput = `${'word '.repeat(40)}end`
    const history: RunRecord[] = [
      run({ startedAt: new Date(2027, 0, 2, 9, 12, 0, 0).getTime(), durationMs: 42_000 }),
      run({
        runId: 'r2',
        startedAt: new Date(2027, 0, 2, 8, 42, 0, 0).getTime(),
        durationMs: 39_000,
        output: longOutput,
      }),
      {
        runId: 'r3',
        startedAt: new Date(2027, 0, 2, 8, 12, 0, 0).getTime(),
        endedAt: new Date(2027, 0, 2, 8, 12, 0, 0).getTime(),
        durationMs: 0,
        status: 'skipped',
        exitCode: null,
        error: null,
        output: '',
        skippedReason: 'previous-run-active',
      },
    ]
    const text = formatHistory([loop({ history }), loop({ id: 'nightly' })], undefined, NOW)
    const blocks = text.split('\n\n')
    assert.equal(blocks.length, 2)
    const rows = (blocks[0] ?? '').split('\n')
    assert.equal(rows[0], '#pr-check — every 30m · last 5 runs')
    assert.match(rows[1] ?? '', /^1\. 09:12 ok 42s — 5 open PRs; 2 failing checks: #12, #19$/)
    assert.match(rows[2] ?? '', /^2\. 08:42 ok 39s — word /)
    const row2 = rows[2] ?? ''
    assert.ok(row2.endsWith('…'))
    const excerpt = row2.slice(row2.indexOf('—') + 2)
    assert.equal(excerpt.length, HISTORY_EXCERPT_CHARS)
    assert.equal(rows[3], '3. 08:12 skipped — previous run still active')
    assert.equal(blocks[1], '#nightly — every 30m · no runs yet')
  })

  it('limits output to one loop when an id is given', () => {
    const text = formatHistory([loop(), loop({ id: 'nightly' })], 'nightly', NOW)
    assert.match(text, /^#nightly/)
    assert.ok(!text.includes('#pr-check'))
  })

  it('strips ANSI/control characters from stored excerpts', () => {
    const history = [run({ output: '\u001b[31mred\u001b[0m\u0007' })]
    const text = formatHistory([loop({ history })], 'pr-check', NOW)
    assert.ok(!text.includes('\u001b'))
    assert.ok(!text.includes('\u0007'))
    assert.match(text, /— red$/)
  })
})

describe('formatCreatedNotice and help', () => {
  it('describes interval, first fire, model, mode and bounds', () => {
    const text = formatCreatedNotice(
      loop({
        stopAt: new Date(2027, 0, 2, 15, 0, 0, 0).getTime(),
        maxIterations: 4,
      }),
      { now: NOW },
    )
    assert.match(text, /Loop "pr-check" created — every 30m/)
    assert.match(text, /first fire in 28:14/)
    assert.match(text, /model provider-a\/model-b/)
    assert.match(text, /ambient extensions/)
    assert.match(text, /stops after 4 run\(s\)/)
    assert.match(text, /stops at 15:00/)
  })

  it('reminds the user to include provider extensions when model was defaulted with explicit extensions', () => {
    const text = formatCreatedNotice(loop({ extensions: ['npm:ext-a'] }), {
      modelDefaulted: true,
      now: NOW,
    })
    assert.match(text, /extensions: npm:ext-a/)
    assert.match(text, /--extensions/)
    const ambient = formatCreatedNotice(loop(), { now: NOW })
    assert.ok(!ambient.includes('Model not found'))
  })

  it('help text documents commands, flags, ambient vs explicit extensions and no daemon', () => {
    const text = helpText()
    for (const needed of [
      '/loop add',
      '--name',
      '--model',
      '--thinking',
      '--extensions',
      '--iterations',
      '--stop-at',
      '--stop-after',
      '/loop history',
      '/loop clear',
      '--no-extensions',
      'Model not found',
      'no catch-up burst',
    ]) {
      assert.ok(text.includes(needed), `help text missing ${needed}`)
    }
  })

  it('formats skipped notices', () => {
    assert.equal(formatSkippedNotice('pr-check'), 'Loop "pr-check" is already running — skipped.')
  })
})
