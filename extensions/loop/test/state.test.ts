import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  appendRun,
  createLoopFromInput,
  createLoopState,
  findLoop,
  finishActiveRun,
  isLoopRunning,
  iterationLimitReached,
  type LoopRecord,
  MAX_HISTORY,
  makeRunId,
  type RunRecord,
  recordSkip,
  removeLoop,
  startActiveRun,
  stopAtReached,
  stopReason,
} from '../state.ts'

const NOW = new Date(2027, 0, 2, 14, 0, 0, 0).getTime()

function baseLoop(overrides: Partial<LoopRecord> = {}): LoopRecord {
  return {
    id: 'loop-1',
    prompt: 'do work',
    intervalMs: 1_800_000,
    model: 'provider-a/model-b',
    cwd: '/tmp/project',
    createdAt: NOW,
    nextFireAt: NOW + 1_800_000,
    iterationsRun: 0,
    history: [],
    ...overrides,
  }
}

function runRecord(
  status: RunRecord['status'],
  startedAt: number,
  extra: Partial<RunRecord> = {},
): RunRecord {
  return {
    runId: makeRunId('loop-1', startedAt),
    startedAt,
    endedAt: startedAt + 1000,
    durationMs: 1000,
    status,
    exitCode: status === 'ok' ? 0 : null,
    error: null,
    output: 'result',
    ...extra,
  }
}

describe('createLoopFromInput', () => {
  const defaults = {
    now: NOW,
    cwd: '/tmp/project',
    existingIds: [] as string[],
    defaultModel: 'provider-a/model-b',
    defaultThinking: 'medium' as const,
  }

  it('creates a persisted record with defaults, captured model/thinking and nextFireAt', () => {
    const result = createLoopFromInput({ interval: '30m', prompt: '  check PRs  ' }, defaults)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.modelDefaulted, true)
    assert.deepEqual(result.loop, {
      id: 'loop-1',
      prompt: 'check PRs',
      intervalMs: 1_800_000,
      model: 'provider-a/model-b',
      thinking: 'medium',
      cwd: '/tmp/project',
      createdAt: NOW,
      nextFireAt: NOW + 1_800_000,
      iterationsRun: 0,
      history: [],
    })
  })

  it('honours explicit model, thinking, name, extensions and bounds', () => {
    const result = createLoopFromInput(
      {
        interval: '2h',
        prompt: 'nightly build',
        name: 'Nightly Build',
        model: 'provider-x/model-y',
        thinking: 'xhigh',
        extensions: ['npm:a', './b.ts', 'npm:a'],
        maxIterations: 4,
        stopAfter: '24h',
      },
      defaults,
    )
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.modelDefaulted, false)
    assert.equal(result.loop.id, 'nightly-build')
    assert.equal(result.loop.model, 'provider-x/model-y')
    assert.equal(result.loop.thinking, 'xhigh')
    assert.deepEqual(result.loop.extensions, ['npm:a', './b.ts'])
    assert.equal(result.loop.maxIterations, 4)
    assert.equal(result.loop.stopAt, NOW + 86_400_000)
    assert.equal(result.loop.nextFireAt, NOW + 7_200_000)
  })

  it('omits thinking when neither input nor default provides it', () => {
    const result = createLoopFromInput(
      { interval: '30m', prompt: 'x', model: 'provider-x/model-y' },
      { now: NOW, cwd: '/tmp', existingIds: [] },
    )
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal('thinking' in result.loop, false)
    assert.equal('extensions' in result.loop, false)
  })

  it('rejects invalid inputs with clear messages', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ interval: '30m', prompt: '   ' }, /non-empty prompt/],
      [{ interval: '10s', prompt: 'x' }, /Invalid interval/],
      [{ interval: '30m', prompt: 'x', model: 'no-slash' }, /provider\/id/],
      [{ interval: '30m', prompt: 'x', thinking: 'turbo' }, /Invalid thinking level/],
      [{ interval: '30m', prompt: 'x', maxIterations: 0 }, /maxIterations/],
      [{ interval: '30m', prompt: 'x', stopAt: 'nope' }, /Invalid stop time/],
      [{ interval: '30m', prompt: 'x', stopAfter: 'nope' }, /Invalid --stop-after/],
      [{ interval: '30m', prompt: 'x', stopAt: '10m', stopAfter: '1h' }, /not both/],
      [{ interval: '30m', prompt: 'x', stopAt: '+10m' }, /before the first scheduled fire/],
      [{ interval: '1h', prompt: 'x', stopAt: '+30m' }, /before the first scheduled fire/],
      [{ interval: '1h', prompt: 'x', stopAt: '2027-01-02T13:00' }, /in the past/],
    ]
    for (const [input, pattern] of cases) {
      const result = createLoopFromInput(input as never, defaults)
      assert.equal(result.ok, false, `expected failure for ${JSON.stringify(input)}`)
      if (!result.ok) assert.match(result.error, pattern)
    }
  })

  it('rejects a missing model when the session has none', () => {
    const result = createLoopFromInput(
      { interval: '30m', prompt: 'x' },
      { now: NOW, cwd: '/tmp', existingIds: [] },
    )
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.error, /No model/)
  })

  it('accepts stopAt exactly at the first scheduled fire', () => {
    const firstFire = NOW + 1_800_000
    const result = createLoopFromInput(
      { interval: '30m', prompt: 'x', stopAt: String(new Date(firstFire).toISOString()) },
      defaults,
    )
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.loop.stopAt, firstFire)
  })

  it('rejects duplicate names and accepts a time-of-day stopAt in the future', () => {
    const dup = createLoopFromInput(
      { interval: '30m', prompt: 'x', name: 'pr-check' },
      { ...defaults, existingIds: ['pr-check'] },
    )
    assert.equal(dup.ok, false)
    if (!dup.ok) assert.match(dup.error, /already exists/)

    const timed = createLoopFromInput({ interval: '30m', prompt: 'x', stopAt: '14:45' }, defaults)
    assert.equal(timed.ok, true)
    if (timed.ok) assert.equal(timed.loop.stopAt, new Date(2027, 0, 2, 14, 45).getTime())
  })
})

describe('history retention and run bookkeeping', () => {
  it('appendRun keeps newest first and caps at 5', () => {
    const loop = baseLoop()
    for (let i = 0; i < 7; i++) appendRun(loop, runRecord('ok', NOW + i * 1000))
    assert.equal(loop.history.length, MAX_HISTORY)
    assert.equal(loop.history.length, 5)
    assert.equal(loop.history[0]?.startedAt, NOW + 6000)
    assert.equal(loop.history[4]?.startedAt, NOW + 2000)
  })

  it('skipped overlap ticks consume a history slot without incrementing iterationsRun', () => {
    const loop = baseLoop({ iterationsRun: 2 })
    const skipped = recordSkip(loop, NOW + 9000)
    assert.equal(skipped.status, 'skipped')
    assert.equal(skipped.skippedReason, 'previous-run-active')
    assert.equal(loop.iterationsRun, 2)
    assert.equal(loop.history.length, 1)
    assert.equal(loop.history[0]?.runId, makeRunId('loop-1', NOW + 9000))
  })

  it('startActiveRun counts iterations and tracks overlap; finish clears it', () => {
    const state = createLoopState([baseLoop()])
    const loop = state.loops[0]
    assert.ok(loop)
    assert.equal(isLoopRunning(state, loop.id), false)

    const active = startActiveRun(state, loop, NOW)
    assert.equal(loop.iterationsRun, 1)
    assert.equal(active.runId, makeRunId(loop.id, NOW))
    assert.equal(isLoopRunning(state, loop.id), true)

    finishActiveRun(state, loop.id)
    assert.equal(isLoopRunning(state, loop.id), false)
  })

  it('finds and removes loops by id', () => {
    const a = baseLoop({ id: 'a' })
    const b = baseLoop({ id: 'b' })
    const state = createLoopState([a, b])
    assert.equal(findLoop(state.loops, 'b'), b)
    assert.equal(findLoop(state.loops, 'zzz'), undefined)
    assert.equal(removeLoop(state, 'a'), true)
    assert.equal(removeLoop(state, 'missing'), false)
    assert.deepEqual(
      state.loops.map((loop) => loop.id),
      ['b'],
    )
  })
})

describe('bound decisions', () => {
  it('iterationLimitReached is false without a limit and true at/over it', () => {
    assert.equal(iterationLimitReached(baseLoop()), false)
    assert.equal(iterationLimitReached(baseLoop({ maxIterations: 3, iterationsRun: 2 })), false)
    assert.equal(iterationLimitReached(baseLoop({ maxIterations: 3, iterationsRun: 3 })), true)
    assert.equal(iterationLimitReached(baseLoop({ maxIterations: 3, iterationsRun: 4 })), true)
  })

  it('stopAtReached only when the next slot lies beyond stopAt or stopAt expired past grace', () => {
    const loop = baseLoop({
      nextFireAt: NOW,
      stopAt: NOW + 15 * 60_000,
    })
    assert.equal(stopAtReached(loop, NOW), false)
    // The clock reaching stopAt is NOT enough while a slot at/before it is still due.
    assert.equal(stopAtReached(loop, NOW + 15 * 60_000), false)
    // Within the jitter grace a late tick can still process the due slot.
    assert.equal(stopAtReached(loop, NOW + 15 * 60_000 + 30_000), false)
    // Beyond the grace the stop time is truly expired and the loop must stop.
    assert.equal(stopAtReached(loop, NOW + 15 * 60_000 + 60_001), true)
    assert.equal(stopAtReached(loop, NOW + 16 * 60_000), false, 'exact grace is still allowed')
    assert.equal(stopAtReached(loop, NOW + 16 * 60_000 + 1), true)

    // A slot exactly at stopAt is still due and fires once on time or slightly late.
    const exact = baseLoop({ nextFireAt: NOW + 15 * 60_000, stopAt: NOW + 15 * 60_000 })
    assert.equal(stopAtReached(exact, NOW + 15 * 60_000), false)
    assert.equal(stopAtReached(exact, NOW + 15 * 60_000 + 5), false)
    assert.equal(stopAtReached(exact, NOW + 15 * 60_000 + 60_001), true)

    // After advancing past the stop time, the next slot lies beyond stopAt.
    const advanced = baseLoop({
      nextFireAt: NOW + 30 * 60_000,
      stopAt: NOW + 15 * 60_000,
    })
    assert.equal(stopAtReached(advanced, NOW + 1_000), true)

    assert.equal(stopAtReached(baseLoop({ stopAt: undefined }), NOW), false)
  })

  it('stopReason supports strict zero-grace expiry for manual runs', () => {
    const loop = baseLoop({ nextFireAt: NOW, stopAt: NOW + 5 })
    assert.equal(stopReason(loop, NOW + 6, { graceMs: 0 }), 'stop-at')
    assert.equal(stopReason(loop, NOW + 5, { graceMs: 0 }), undefined)
    assert.equal(stopReason(loop, NOW + 6), undefined, 'scheduler grace still allows late ticks')
  })

  it('stopReason reports iteration limit, then stop-at, else none', () => {
    assert.equal(stopReason(baseLoop(), NOW), undefined)
    assert.equal(stopReason(baseLoop({ maxIterations: 1, iterationsRun: 1 }), NOW), 'iterations')
    assert.equal(
      stopReason(baseLoop({ nextFireAt: NOW + 30 * 60_000, stopAt: NOW + 15 * 60_000 }), NOW),
      'stop-at',
    )
    assert.equal(
      stopReason(
        baseLoop({
          maxIterations: 1,
          iterationsRun: 1,
          nextFireAt: NOW + 30 * 60_000,
          stopAt: NOW + 15 * 60_000,
        }),
        NOW,
      ),
      'iterations',
    )
  })
})
