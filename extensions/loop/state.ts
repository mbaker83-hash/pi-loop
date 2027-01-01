/**
 * Loop and run data model plus pure in-memory CRUD and bookkeeping helpers.
 * No I/O and no timers live here.
 */

import {
  generateLoopId,
  invalidIntervalMessage,
  parseDurationMs,
  parseInterval,
  parseStopAt,
  THINKING_LEVELS,
  type ThinkingLevelName,
} from './parse.ts'

export type { ThinkingLevelName } from './parse.ts'

export const MAX_HISTORY = 5

export type RunStatus = 'ok' | 'failed' | 'timeout' | 'skipped' | 'cancelled'
export type StopReason = 'iterations' | 'stop-at'

export interface RunRecord {
  runId: string
  startedAt: number
  endedAt: number
  durationMs: number
  status: RunStatus
  exitCode: number | null
  error: string | null
  output: string
  skippedReason?: 'previous-run-active'
}

export interface LoopRecord {
  id: string
  prompt: string
  intervalMs: number
  model: string
  thinking?: ThinkingLevelName
  extensions?: string[]
  cwd: string
  createdAt: number
  nextFireAt: number
  iterationsRun: number
  maxIterations?: number
  stopAt?: number
  history: RunRecord[]
}

export interface ActiveRunInfo {
  runId: string
  startedAt: number
}

/** Runtime-only state: loops plus in-flight run bookkeeping (never persisted). */
export interface LoopState {
  loops: LoopRecord[]
  activeRuns: Map<string, ActiveRunInfo>
}

export function createLoopState(loops: LoopRecord[] = []): LoopState {
  return { loops, activeRuns: new Map() }
}

export function findLoop(loops: readonly LoopRecord[], id: string): LoopRecord | undefined {
  return loops.find((loop) => loop.id === id)
}

export function makeRunId(loopId: string, startedAt: number): string {
  return `loop-${loopId}-${startedAt}`
}

/** Appends a run record newest-first, keeping at most the last 5. */
export function appendRun(loop: LoopRecord, record: RunRecord): void {
  loop.history.unshift(record)
  if (loop.history.length > MAX_HISTORY) loop.history.length = MAX_HISTORY
}

export function makeSkippedRun(loopId: string, now: number): RunRecord {
  return {
    runId: makeRunId(loopId, now),
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    status: 'skipped',
    exitCode: null,
    error: null,
    output: '',
    skippedReason: 'previous-run-active',
  }
}

/** A skipped overlap tick consumes a history slot but does not count as an iteration. */
export function recordSkip(loop: LoopRecord, now: number): RunRecord {
  const record = makeSkippedRun(loop.id, now)
  appendRun(loop, record)
  return record
}

/** Marks a run as active and counts it toward `iterationsRun`. */
export function startActiveRun(
  state: LoopState,
  loop: LoopRecord,
  startedAt: number,
): ActiveRunInfo {
  loop.iterationsRun += 1
  const active: ActiveRunInfo = { runId: makeRunId(loop.id, startedAt), startedAt }
  state.activeRuns.set(loop.id, active)
  return active
}

export function finishActiveRun(state: LoopState, loopId: string): void {
  state.activeRuns.delete(loopId)
}

export function isLoopRunning(state: LoopState, loopId: string): boolean {
  return state.activeRuns.has(loopId)
}

export function removeLoop(state: LoopState, id: string): boolean {
  const index = state.loops.findIndex((loop) => loop.id === id)
  if (index === -1) return false
  state.loops.splice(index, 1)
  state.activeRuns.delete(id)
  return true
}

export function iterationLimitReached(loop: LoopRecord): boolean {
  return loop.maxIterations !== undefined && loop.iterationsRun >= loop.maxIterations
}

/**
 * A scheduled slot at or before `stopAt` may still fire while a tick arrives
 * shortly after `stopAt` (scheduler jitter). Beyond this grace the stop time is
 * considered expired and the loop stops without firing. Manual `/loop run`
 * uses a zero grace (strict expiry).
 */
export const STOP_AT_GRACE_MS = 60_000

/** Whether `stopAt` has truly expired at `now`; slots beyond `stopAt` always expire. */
export function stopAtExpired(loop: LoopRecord, now: number, graceMs: number): boolean {
  if (loop.stopAt === undefined) return false
  if (loop.nextFireAt > loop.stopAt) return true
  return now - loop.stopAt > graceMs
}

/**
 * A loop has reached its stop-time bound when its next scheduled slot lies
 * beyond `stopAt`, or when `stopAt` expired beyond the jitter grace. The stop
 * boundary is inclusive: a slot exactly at `stopAt` still fires once when the
 * tick arrives on time (or within `graceMs`), before the stop lands on the
 * nearest scheduled tick.
 */
export function stopAtReached(
  loop: LoopRecord,
  now?: number,
  graceMs: number = STOP_AT_GRACE_MS,
): boolean {
  if (loop.stopAt === undefined) return false
  if (now === undefined) return loop.nextFireAt > loop.stopAt
  return stopAtExpired(loop, now, graceMs)
}

/** Auto-stop reason for a loop at time `now`, or undefined when it may continue. */
export function stopReason(
  loop: LoopRecord,
  now?: number,
  options: { graceMs?: number } = {},
): StopReason | undefined {
  if (iterationLimitReached(loop)) return 'iterations'
  if (stopAtReached(loop, now, options.graceMs ?? STOP_AT_GRACE_MS)) return 'stop-at'
  return undefined
}

export function formatLocalClock(timestamp: number): string {
  const date = new Date(timestamp)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export interface CreateDefaults {
  now: number
  cwd: string
  existingIds: Iterable<string>
  defaultModel?: string
  defaultThinking?: ThinkingLevelName
}

export interface CreateLoopRawInput {
  interval: string
  prompt: string
  name?: string
  model?: string
  thinking?: string
  extensions?: string[]
  maxIterations?: number
  stopAt?: string
  stopAfter?: string
}

export type CreateLoopResult =
  { ok: true; loop: LoopRecord; modelDefaulted: boolean } | { ok: false; error: string }

/**
 * The single creation path shared by `/loop add` and the `loop_create` tool:
 * resolves defaults, validates interval/bounds/model, generates the id, and
 * builds the persisted loop record.
 */
export function createLoopFromInput(
  input: CreateLoopRawInput,
  defaults: CreateDefaults,
): CreateLoopResult {
  const prompt = input.prompt.trim()
  if (!prompt) return { ok: false, error: 'A non-empty prompt is required.' }

  const intervalMs = parseInterval(input.interval)
  if (intervalMs === null) {
    return { ok: false, error: invalidIntervalMessage(input.interval) }
  }

  const model = (input.model ?? defaults.defaultModel)?.trim()
  const modelDefaulted = input.model === undefined
  if (!model) {
    return {
      ok: false,
      error: 'No model specified and the session has no model — pass --model provider/id.',
    }
  }
  if (!model.includes('/') || /\s/.test(model)) {
    return {
      ok: false,
      error: `Invalid model "${model}" — use provider/id (e.g. provider-a/model-b).`,
    }
  }

  let thinking: ThinkingLevelName | undefined
  const rawThinking = input.thinking ?? defaults.defaultThinking
  if (rawThinking !== undefined) {
    const level = rawThinking.trim().toLowerCase()
    if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
      return {
        ok: false,
        error: `Invalid thinking level "${rawThinking}" — use ${THINKING_LEVELS.join('|')}.`,
      }
    }
    thinking = level as ThinkingLevelName
  }

  let extensions: string[] | undefined
  if (input.extensions !== undefined) {
    const entries = input.extensions
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
    if (entries.length > 0) extensions = [...new Set(entries)]
  }

  if (
    input.maxIterations !== undefined &&
    (!Number.isSafeInteger(input.maxIterations) || input.maxIterations < 1)
  ) {
    return { ok: false, error: 'maxIterations/--iterations must be an integer >= 1.' }
  }

  const now = defaults.now
  const nextFireAt = now + intervalMs

  if (input.stopAt !== undefined && input.stopAfter !== undefined) {
    return { ok: false, error: 'Use either --stop-at or --stop-after, not both.' }
  }
  let stopAt: number | undefined
  if (input.stopAt !== undefined) {
    const parsed = parseStopAt(input.stopAt, now)
    if (parsed === null) {
      return {
        ok: false,
        error: `Invalid stop time "${input.stopAt}" — use ISO time (2027-01-02T14:15), local HH:MM, or +24h.`,
      }
    }
    stopAt = parsed
  } else if (input.stopAfter !== undefined) {
    const duration = parseDurationMs(input.stopAfter)
    if (duration === null) {
      return {
        ok: false,
        error: `Invalid --stop-after "${input.stopAfter}" — use a duration like 30m, 24h, 1d.`,
      }
    }
    stopAt = now + duration
  }
  if (stopAt !== undefined) {
    if (stopAt <= now) {
      return {
        ok: false,
        error: `Stop time ${formatLocalClock(stopAt)} is in the past — choose a future time.`,
      }
    }
    if (stopAt < nextFireAt) {
      return {
        ok: false,
        error: `Stop time ${formatLocalClock(stopAt)} is before the first scheduled fire (${formatLocalClock(nextFireAt)}).`,
      }
    }
  }

  const idResult = generateLoopId(defaults.existingIds, input.name)
  if (!idResult.ok) return { ok: false, error: idResult.error }

  const loop: LoopRecord = {
    id: idResult.id,
    prompt,
    intervalMs,
    model,
    cwd: defaults.cwd,
    createdAt: now,
    nextFireAt,
    iterationsRun: 0,
    history: [],
    ...(thinking !== undefined ? { thinking } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
    ...(input.maxIterations !== undefined ? { maxIterations: input.maxIterations } : {}),
    ...(stopAt !== undefined ? { stopAt } : {}),
  }
  return { ok: true, loop, modelDefaulted }
}
