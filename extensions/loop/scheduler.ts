/**
 * Pure scheduler time math. The driver in index.ts owns the single 1-second
 * interval; these helpers decide what each tick should do.
 */

import { type LoopRecord, type StopReason, stopReason } from './state.ts'

/**
 * Planned-time-anchored advance: moves `nextFireAt` to the first slot strictly
 * after `now` without completion drift. When `now` is before `nextFireAt`
 * (e.g. the clock jumped backwards) the schedule is left untouched.
 */
export function advanceNextFireAt(nextFireAt: number, intervalMs: number, now: number): number {
  if (now < nextFireAt) return nextFireAt
  const missed = Math.floor((now - nextFireAt) / intervalMs) + 1
  return nextFireAt + missed * intervalMs
}

export function isDue(loop: LoopRecord, now: number): boolean {
  return now >= loop.nextFireAt
}

export function dueLoops(loops: readonly LoopRecord[], now: number): LoopRecord[] {
  return loops.filter((loop) => isDue(loop, now))
}

export interface TickDecision {
  /** Bound reached: the loop should stop (deferred while a run is active). */
  stop?: StopReason
  /** Launch a run for this loop. */
  fire: boolean
  /** A run is already active: record a skipped tick instead of firing. */
  skip: boolean
  /** The loop's nextFireAt after this tick. */
  nextFireAt: number
}

/**
 * Decides one scheduler tick for one loop:
 * 1. a reached bound (iteration limit or stop time) stops the loop;
 * 2. not due -> wait;
 * 3. due -> advance nextFireAt drift-free, then skip on overlap or fire.
 */
export function planTick(loop: LoopRecord, now: number, running: boolean): TickDecision {
  const stop = stopReason(loop, now)
  if (stop !== undefined) {
    return { stop, fire: false, skip: false, nextFireAt: loop.nextFireAt }
  }
  if (now < loop.nextFireAt) {
    return { fire: false, skip: false, nextFireAt: loop.nextFireAt }
  }
  const nextFireAt = advanceNextFireAt(loop.nextFireAt, loop.intervalMs, now)
  if (running) {
    return { fire: false, skip: true, nextFireAt }
  }
  return { fire: true, skip: false, nextFireAt }
}

/**
 * Restore policy: no daemon and no catch-up burst. Any loop whose next fire is
 * already overdue is rolled forward to the next future slot.
 */
export function restoreLoops(loops: readonly LoopRecord[], now: number): LoopRecord[] {
  return loops.map((loop) => {
    if (now < loop.nextFireAt) return loop
    return { ...loop, nextFireAt: advanceNextFireAt(loop.nextFireAt, loop.intervalMs, now) }
  })
}
