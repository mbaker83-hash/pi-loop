import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { advanceNextFireAt, dueLoops, isDue, planTick, restoreLoops } from '../scheduler.ts'
import { appendRun, type LoopRecord, recordSkip, stopReason } from '../state.ts'

const MINUTE = 60_000
const TWO_AM = new Date(2027, 0, 2, 2, 0, 0, 0).getTime()

function loopAt(overrides: Partial<LoopRecord> = {}): LoopRecord {
  return {
    id: 'pr-check',
    prompt: 'check PRs',
    intervalMs: 30 * MINUTE,
    model: 'provider-a/model-b',
    cwd: '/tmp/project',
    createdAt: TWO_AM,
    nextFireAt: TWO_AM,
    iterationsRun: 0,
    history: [],
    ...overrides,
  }
}

function okRun(loop: LoopRecord, startedAt: number) {
  appendRun(loop, {
    runId: `loop-${loop.id}-${startedAt}`,
    startedAt,
    endedAt: startedAt + 1000,
    durationMs: 1000,
    status: 'ok',
    exitCode: 0,
    error: null,
    output: 'done',
  })
}

describe('advanceNextFireAt', () => {
  it('advances to the next slot at or after now when due, anchored to the planned time', () => {
    assert.equal(advanceNextFireAt(1000, 30_000, 1000), 31_000)
    assert.equal(advanceNextFireAt(1000, 30_000, 30_999), 31_000)
  })

  it('does not accumulate completion drift when ticks arrive late', () => {
    // Tick at 31_000 lands exactly on the slot -> next is 61_000, never 61_001.
    assert.equal(advanceNextFireAt(31_000, 30_000, 31_000), 61_000)
    // Tick 5s late -> still lands on the planned 61_000 phase.
    assert.equal(advanceNextFireAt(31_000, 30_000, 36_000), 61_000)
  })

  it('skips multiple missed slots and rolls forward without a burst', () => {
    assert.equal(advanceNextFireAt(1000, 30_000, 95_000), 121_000)
    assert.ok(advanceNextFireAt(1000, 30_000, 95_000) > 95_000)
  })

  it('leaves nextFireAt alone when the clock jumps backwards', () => {
    assert.equal(advanceNextFireAt(1000, 30_000, 500), 1000)
    assert.equal(advanceNextFireAt(1000, 30_000, 999), 1000)
  })
})

describe('due detection and restore', () => {
  it('detects due loops against nextFireAt', () => {
    const loop = loopAt()
    assert.equal(isDue(loop, TWO_AM - 1), false)
    assert.equal(isDue(loop, TWO_AM), true)
    assert.equal(isDue(loop, TWO_AM + 1), true)
    assert.deepEqual(
      dueLoops([loopAt({ id: 'a' }), loopAt({ id: 'b', nextFireAt: TWO_AM + MINUTE })], TWO_AM),
      [loopAt({ id: 'a' })],
    )
  })

  it('restore rolls overdue loops forward to the next future slot without mutating the input', () => {
    const overdue = loopAt({ nextFireAt: TWO_AM })
    const future = loopAt({ id: 'later', nextFireAt: TWO_AM + 120 * MINUTE })
    const now = TWO_AM + 60 * MINUTE // 3:00
    const restored = restoreLoops([overdue, future], now)
    // 2:00 slot, 30m interval -> next future slot after 3:00 is 3:30.
    assert.equal(restored[0]?.nextFireAt, TWO_AM + 90 * MINUTE)
    assert.equal(restored[1]?.nextFireAt, future.nextFireAt)
    assert.equal(overdue.nextFireAt, TWO_AM)
    assert.deepEqual(dueLoops(restored, now), [])
  })

  it('restore leaves a loop waiting if the clock moved backwards', () => {
    const loop = loopAt({ nextFireAt: TWO_AM + 60 * MINUTE })
    const restored = restoreLoops([loop], TWO_AM)
    assert.equal(restored[0]?.nextFireAt, TWO_AM + 60 * MINUTE)
  })

  it('no catch-up burst: one fire per due tick, then quiet until the next slot', () => {
    const loop = loopAt({ nextFireAt: TWO_AM })
    const now = TWO_AM + 5 * MINUTE
    const first = planTick(loop, now, false)
    assert.equal(first.fire, true)
    assert.equal(first.nextFireAt, TWO_AM + 30 * MINUTE)
    loop.nextFireAt = first.nextFireAt
    const second = planTick(loop, now + 1000, false)
    assert.equal(second.fire, false)
    assert.equal(second.skip, false)
    assert.equal(loop.nextFireAt, TWO_AM + 30 * MINUTE)
  })
})

describe('stopAt boundary (2:00 start, 30m interval, 2:15 stop)', () => {
  it('fires at 2:00 once, then stops with stop-at instead of firing at 2:30', () => {
    const loop = loopAt({ stopAt: TWO_AM + 15 * MINUTE })

    const tick = planTick(loop, TWO_AM, false)
    assert.equal(tick.stop, undefined)
    assert.equal(tick.fire, true)
    assert.equal(tick.skip, false)
    assert.equal(tick.nextFireAt, TWO_AM + 30 * MINUTE)

    // Apply the fire: advance schedule, count the launched iteration, record the run.
    loop.nextFireAt = tick.nextFireAt
    loop.iterationsRun += 1
    okRun(loop, TWO_AM)

    // While that run is still in flight, the next tick decides stop-at but does not fire.
    const whileRunning = planTick(loop, TWO_AM + MINUTE, true)
    assert.equal(whileRunning.stop, 'stop-at')
    assert.equal(whileRunning.fire, false)
    assert.equal(whileRunning.skip, false)

    // After the run finishes, the completion check auto-stops the loop.
    assert.equal(stopReason(loop, TWO_AM + 45_000), 'stop-at')

    // A tick at 2:16 with no run in flight stops instead of firing at 2:30.
    const idleTick = planTick(loop, TWO_AM + 16 * MINUTE, false)
    assert.equal(idleTick.stop, 'stop-at')
    assert.equal(idleTick.fire, false)
  })

  it('does not fire a slot long past an expired stopAt (suspension / clock jump)', () => {
    // nextFireAt 2:00, stopAt 2:15. At 2:20 the stop time has truly expired
    // (beyond the 60 s jitter grace), so the loop stops without firing.
    const loop = loopAt({ stopAt: TWO_AM + 15 * MINUTE })
    const decision = planTick(loop, TWO_AM + 20 * MINUTE, false)
    assert.equal(decision.stop, 'stop-at')
    assert.equal(decision.fire, false)
    assert.equal(decision.skip, false)
  })

  it('still processes a due slot within the jitter grace after stopAt', () => {
    const loop = loopAt({ stopAt: TWO_AM + 15 * MINUTE })
    const decision = planTick(loop, TWO_AM + 15 * MINUTE + 30_000, false)
    assert.equal(decision.stop, undefined)
    assert.equal(decision.fire, true)
    assert.equal(decision.nextFireAt, TWO_AM + 30 * MINUTE)
  })

  it('does not fire after a 24h clock jump on a 1m loop with --stop-after 1m', () => {
    const loop = loopAt({ intervalMs: MINUTE, stopAt: TWO_AM + MINUTE })
    const decision = planTick(loop, TWO_AM + 24 * 60 * MINUTE, false)
    assert.equal(decision.stop, 'stop-at')
    assert.equal(decision.fire, false)
  })

  it('fires once then stops when stopAt equals the first scheduled slot (exact tick)', () => {
    const stopAt = TWO_AM + 30 * MINUTE
    const loop = loopAt({ stopAt })
    // Tick arrives exactly at the stop/first-fire boundary.
    const tick = planTick(loop, stopAt, false)
    assert.equal(tick.stop, undefined)
    assert.equal(tick.fire, true)
    assert.equal(tick.skip, false)
    assert.equal(tick.nextFireAt, TWO_AM + 60 * MINUTE)
    loop.nextFireAt = tick.nextFireAt
    loop.iterationsRun += 1
    okRun(loop, stopAt)
    assert.equal(stopReason(loop, stopAt), 'stop-at')
    const after = planTick(loop, stopAt + 1000, false)
    assert.equal(after.stop, 'stop-at')
    assert.equal(after.fire, false)
  })

  it('fires once then stops on a slightly-late tick at the stop/first-fire boundary', () => {
    const stopAt = TWO_AM + 30 * MINUTE
    const loop = loopAt({ stopAt })
    const tick = planTick(loop, stopAt + 5, false)
    assert.equal(tick.stop, undefined)
    assert.equal(tick.fire, true)
    assert.equal(tick.nextFireAt, TWO_AM + 60 * MINUTE)
    loop.nextFireAt = tick.nextFireAt
    loop.iterationsRun += 1
    okRun(loop, stopAt + 5)
    assert.equal(stopReason(loop, stopAt + 5), 'stop-at')
  })

  it('1m interval with --stop-after 1m fires exactly once at the inclusive boundary', () => {
    const loop = loopAt({ intervalMs: MINUTE, stopAt: TWO_AM + MINUTE })
    const exact = planTick(loop, TWO_AM + MINUTE, false)
    assert.equal(exact.fire, true)
    assert.equal(exact.stop, undefined)
    assert.equal(exact.nextFireAt, TWO_AM + 2 * MINUTE)
    const late = planTick({ ...loop, nextFireAt: TWO_AM + MINUTE }, TWO_AM + MINUTE + 5, false)
    assert.equal(late.fire, true)
    assert.equal(late.stop, undefined)
  })

  it('does not fire at a slot beyond stopAt even before the clock reaches stopAt', () => {
    const loop = loopAt({
      nextFireAt: TWO_AM + 30 * MINUTE,
      stopAt: TWO_AM + 15 * MINUTE,
    })
    const decision = planTick(loop, TWO_AM + 1 * MINUTE, false)
    assert.equal(decision.stop, 'stop-at')
    assert.equal(decision.fire, false)
  })
})

describe('maxIterations boundary', () => {
  it('fires exactly N times then reports iterations reached', () => {
    const loop = loopAt({ maxIterations: 2 })

    const first = planTick(loop, TWO_AM, false)
    assert.equal(first.fire, true)
    loop.nextFireAt = first.nextFireAt
    loop.iterationsRun += 1
    okRun(loop, TWO_AM)
    assert.equal(stopReason(loop, TWO_AM + 1000), undefined)

    const second = planTick(loop, TWO_AM + 30 * MINUTE, false)
    assert.equal(second.stop, undefined)
    assert.equal(second.fire, true)
    loop.nextFireAt = second.nextFireAt
    loop.iterationsRun += 1
    okRun(loop, TWO_AM + 30 * MINUTE)
    assert.equal(stopReason(loop, TWO_AM + 30 * MINUTE + 1000), 'iterations')

    // No further fire after the limit is reached.
    const after = planTick(loop, TWO_AM + 31 * MINUTE, false)
    assert.equal(after.stop, 'iterations')
    assert.equal(after.fire, false)
    assert.equal(after.skip, false)
  })

  it('skipped overlap ticks do not consume iterations toward maxIterations', () => {
    const loop = loopAt({ maxIterations: 1 })
    const first = planTick(loop, TWO_AM, true)
    assert.equal(first.skip, true)
    assert.equal(first.fire, false)
    loop.nextFireAt = first.nextFireAt
    recordSkip(loop, TWO_AM)
    assert.equal(loop.iterationsRun, 0)
    assert.equal(stopReason(loop, TWO_AM + 1000), undefined)
    assert.equal(planTick(loop, TWO_AM + 30 * MINUTE, false).fire, true)
  })
})

describe('both bounds combined', () => {
  it('stops at stop-at when the iteration limit has not yet been reached', () => {
    const loop = loopAt({ maxIterations: 3, stopAt: TWO_AM + 15 * MINUTE })
    const tick = planTick(loop, TWO_AM, false)
    assert.equal(tick.fire, true)
    loop.nextFireAt = tick.nextFireAt
    loop.iterationsRun += 1
    okRun(loop, TWO_AM)
    assert.equal(loop.iterationsRun, 1)
    assert.equal(stopReason(loop, TWO_AM + 30_000), 'stop-at')
  })

  it('reports iterations when both bounds are reached together', () => {
    const loop = loopAt({
      maxIterations: 1,
      stopAt: TWO_AM + 15 * MINUTE,
      nextFireAt: TWO_AM + 30 * MINUTE,
    })
    loop.iterationsRun = 1
    okRun(loop, TWO_AM)
    assert.equal(stopReason(loop, TWO_AM + 30_000), 'iterations')
  })

  it('a loop with both bounds continues while neither is reached', () => {
    const loop = loopAt({
      maxIterations: 3,
      stopAt: TWO_AM + 45 * MINUTE,
      nextFireAt: TWO_AM + 30 * MINUTE,
    })
    loop.iterationsRun = 2
    okRun(loop, TWO_AM)
    const tick = planTick(loop, TWO_AM + 30 * MINUTE, false)
    assert.equal(tick.stop, undefined)
    assert.equal(tick.fire, true)
  })
})
