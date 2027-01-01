/**
 * pi-loop — `/loop`: recurring scheduled prompts run in isolated background
 * headless Pi sessions, reported back into the user's session with a live
 * status widget and per-loop history.
 *
 * Recursion guard: background children inherit `PI_LOOP_CHILD=1`; the factory
 * returns immediately when that env var is set, so the child never registers
 * commands, tools, or timers.
 */

import { randomUUID } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { acquireLease, LEASE_STALE_MS, projectKey, releaseLease, renewLease } from './lease.ts'
import {
  formatCreatedNotice,
  formatHistory,
  formatList,
  formatResultMessage,
  formatShortNotice,
  formatSkippedNotice,
  formatStopNotice,
  helpText,
} from './messages.ts'
import { loopCompletions, parseLoopCommand } from './parse.ts'
import { DEFAULT_KILL_GRACE_MS, type RunLoopDeps, runLoopPrompt, type SpawnFn } from './runner.ts'
import { planTick, restoreLoops } from './scheduler.ts'
import {
  appendRun,
  createLoopFromInput,
  createLoopState,
  findLoop,
  finishActiveRun,
  isLoopRunning,
  type LoopRecord,
  type LoopState,
  MAX_HISTORY,
  type RunRecord,
  recordSkip,
  removeLoop,
  type StopReason,
  startActiveRun,
  stopReason,
  type ThinkingLevelName,
} from './state.ts'
import {
  loopsFilePath,
  type ReadStoreOptions,
  readLoopsState,
  type StoreReadResult,
  writeLoops,
} from './store.ts'
import { authorizeProject, isProjectAuthorized } from './trust.ts'
import { DEFAULT_WIDGET_WIDTH, type WidgetState, widgetLines } from './widget.ts'

const WIDGET_KEY = 'loop'
const SCHEDULER_INTERVAL_MS = 1_000
const ENTRY_RUN = 'loop.run'
const ENTRY_STOPPED = 'loop.stopped'
const MESSAGE_RESULT = 'loop.result'
const MESSAGE_STOPPED = 'loop.stopped'

const loopCreateSchema = Type.Object({
  interval: Type.String({
    description:
      'How often to fire: an integer plus unit s/m/h/d/w (e.g. 30m, 2h, 1d), minimum 60s',
  }),
  prompt: Type.String({
    description: 'The task prompt sent to the background headless Pi session on each fire',
  }),
  name: Type.Optional(
    Type.String({
      description: 'Optional loop name; slugified into a unique loop id (default: loop-<n>)',
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        'Model as provider/id (default: the current session model, captured at creation)',
    }),
  ),
  thinking: Type.Optional(
    Type.String({
      description:
        'Thinking level: off|minimal|low|medium|high|xhigh|max (default: session thinking level)',
    }),
  ),
  extensions: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Explicit extension entries for the child (isolated --no-extensions + -e mode). Omit to use ambient extensions, which is required for provider extensions to resolve.',
    }),
  ),
  maxIterations: Type.Optional(
    Type.Number({
      minimum: 1,
      description: 'Stop the loop automatically after this many launched runs',
    }),
  ),
  stopAt: Type.Optional(
    Type.String({
      description:
        'Stop boundary: ISO-8601 datetime (2027-01-02T14:15), local HH:MM (today or tomorrow), or relative (+24h / 24h)',
    }),
  ),
})

const loopListSchema = Type.Object({})

const loopCancelSchema = Type.Object({
  id: Type.String({ description: 'Loop id to remove' }),
})

const loopHistorySchema = Type.Object({
  id: Type.Optional(Type.String({ description: 'Limit history to one loop id' })),
  limit: Type.Optional(
    Type.Number({ minimum: 1, maximum: MAX_HISTORY, description: 'Runs per loop (1..5)' }),
  ),
})

type LoopCreateParams = Static<typeof loopCreateSchema>
type LoopCancelParams = Static<typeof loopCancelSchema>
type LoopHistoryParams = Static<typeof loopHistorySchema>

interface RunDetails {
  id: string
  intervalMs: number
  model: string
  thinking: ThinkingLevelName | null
  extensions: string[]
  nextFireAt: number
  maxIterations: number | null
  stopAt: number | null
}

/** Injectable seams for deterministic driver tests; production uses defaults. */
export interface LoopExtensionDeps {
  now?: () => number
  spawn?: SpawnFn
  tickIntervalMs?: number
  killGraceMs?: number
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  packageDir?: string
  isFile?: (path: string) => boolean
  /** Maximum time shutdown waits for aborted runs to settle. */
  shutdownWaitMs?: number
  /** Lease stale window override (driver tests with a controlled clock). */
  leaseStaleMs?: number
  /** Injectable store read (tests simulate unreadable/corrupt stores). */
  readStore?: (filePath: string, trusted: boolean, options?: ReadStoreOptions) => StoreReadResult
  /** Injectable store write (tests simulate unavailable persistence). */
  writeStore?: (filePath: string, trusted: boolean, loops: readonly LoopRecord[]) => boolean
}

interface RunHandle {
  loopId: string
  controller: AbortController
  task: Promise<void>
}

export default function loopExtension(pi: ExtensionAPI, deps: LoopExtensionDeps = {}): void {
  // Recursion guard: background children load ambient extensions but must
  // never register commands, tools, or timers.
  if (process.env.PI_LOOP_CHILD === '1') return

  const nowFn = deps.now ?? Date.now
  const tickIntervalMs = deps.tickIntervalMs ?? SCHEDULER_INTERVAL_MS
  const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  const shutdownWaitMs = deps.shutdownWaitMs ?? 2 * killGraceMs + 500
  const leaseStaleMs = deps.leaseStaleMs ?? LEASE_STALE_MS
  const readStoreFn =
    deps.readStore ??
    ((filePath: string, trusted: boolean, options?: ReadStoreOptions) =>
      readLoopsState(filePath, trusted, options))
  const writeStoreFn =
    deps.writeStore ??
    ((filePath: string, trusted: boolean, loops: readonly LoopRecord[]) =>
      writeLoops(filePath, trusted, loops))
  const state: LoopState = createLoopState()
  const ownerId = randomUUID()
  const runHandles = new Map<string, RunHandle>()
  const pendingTasks = new Set<Promise<void>>()
  let latestCtx: ExtensionContext | undefined
  let disposed = false
  let sessionGeneration = 0
  let schedulerHandle: ReturnType<typeof setInterval> | undefined
  let lastNonTuiWidget: string | undefined
  let readOnly = false
  let leaseCwd: string | undefined
  let storeBlocked = false
  let storeDirty = false
  let persistenceWarningNotified = false

  function rememberCtx(ctx: ExtensionContext): ExtensionContext {
    latestCtx = ctx
    return ctx
  }

  const READONLY_MESSAGE =
    'This session is read-only for loops: another Pi session owns the loop store for this project. /loop list and /loop history still work; close the other session or wait for its lease to go stale (~15s) before changing loops.'

  /** Stops scheduling, detaches in-flight runs, and switches to read-only mode. */
  function becomeReadOnly(): void {
    readOnly = true
    leaseCwd = undefined
    stopScheduler()
    for (const id of [...runHandles.keys()]) cancelActiveRun(id)
    state.activeRuns.clear()
    if (!disposed) {
      notify(
        latestCtx,
        'Another Pi session took over the loop lease for this project; this session is now read-only (list and history remain available).',
        'warning',
      )
    }
  }

  function leaseOptions(): { now: () => number; staleMs: number } {
    return { now: nowFn, staleMs: leaseStaleMs }
  }

  function storeReadOptions(ctx: ExtensionContext, recover: boolean): ReadStoreOptions {
    return {
      onWarning: (message) => notify(ctx, message, 'warning'),
      now: nowFn,
      recover,
    }
  }

  function detachAllRuns(): void {
    for (const id of [...runHandles.keys()]) cancelActiveRun(id)
    state.activeRuns.clear()
  }

  function sanitizedRestored(loops: readonly LoopRecord[], ctx: ExtensionContext): LoopRecord[] {
    const sanitized = loops.map((loop) => ({ ...loop, cwd: ctx.cwd }))
    return restoreLoops(sanitized, nowFn())
  }

  function replaceLoopsFromStore(ctx: ExtensionContext, loops: readonly LoopRecord[]): void {
    detachAllRuns()
    state.loops = sanitizedRestored(loops, ctx)
    state.activeRuns.clear()
    updateWidget()
  }

  /**
   * Reloads authoritative loops from disk for an owner session after a lease
   * re-acquire. Never writes the store back. Marks the store blocked when it
   * cannot be read/recovered or saved loops are not authorized.
   */
  function reloadOwnedStore(ctx: ExtensionContext): boolean {
    const path = loopsFilePath(ctx.cwd)
    const result = readStoreFn(path, true, storeReadOptions(ctx, true))
    storeDirty = false
    persistenceWarningNotified = false
    if (result.status === 'unreadable' || result.status === 'corrupt-unbacked') {
      storeBlocked = true
      replaceLoopsFromStore(ctx, [])
      return false
    }
    storeBlocked = false
    if (result.loops.length > 0) {
      const authorized = isProjectAuthorized(ctx.cwd, {
        onWarning: (message) => notify(ctx, message, 'warning'),
      })
      if (!authorized) {
        storeBlocked = true
        notify(
          ctx,
          `Warning: saved loops in ${path} are not authorized for this project; not restoring them.`,
          'warning',
        )
        replaceLoopsFromStore(ctx, [])
        return false
      }
    }
    replaceLoopsFromStore(ctx, result.loops)
    return true
  }

  /** Refreshes a read-only session's view from disk without backing up or resetting it. */
  function refreshReadOnlyView(ctx: ExtensionContext): void {
    if (!readOnly || !ctx.isProjectTrusted()) return
    const path = loopsFilePath(ctx.cwd)
    const result = readStoreFn(path, true, storeReadOptions(ctx, false))
    if (
      result.status === 'unreadable' ||
      result.status === 'corrupt-unbacked' ||
      result.status === 'untrusted'
    ) {
      state.loops = []
      updateWidget()
      return
    }
    replaceLoopsFromStore(ctx, result.loops)
  }

  /** Attempts to take over a free/stale lease from read-only mode and refresh the view. */
  function tryReacquireOwnership(ctx: ExtensionContext): boolean {
    if (!ctx.isProjectTrusted()) {
      readOnly = false
      return true
    }
    const key = projectKey(ctx.cwd)
    if (!acquireLease(key, ownerId, leaseOptions())) return false
    readOnly = false
    leaseCwd = key
    reloadOwnedStore(ctx)
    if (!storeBlocked && state.loops.length > 0) startScheduler()
    else maybeStopScheduler()
    return true
  }

  /** Heartbeats our lease; on loss tries an explicit re-acquire + authoritative reload. */
  function maintainOwnership(ctx: ExtensionContext): boolean {
    if (readOnly) return false
    if (leaseCwd === undefined) return true
    if (renewLease(leaseCwd, ownerId, leaseOptions())) return true
    if (!acquireLease(leaseCwd, ownerId, leaseOptions())) {
      becomeReadOnly()
      return false
    }
    // Re-acquired after a lapse: discard the old snapshot and reload from disk
    // before scheduling or writing anything.
    reloadOwnedStore(ctx)
    if (!storeBlocked && state.loops.length > 0) startScheduler()
    else maybeStopScheduler()
    return true
  }

  /** Refuses a mutating command/tool when this session is not the owner. */
  function guardMutation(ctx: ExtensionContext): string | undefined {
    if (readOnly) {
      if (!tryReacquireOwnership(ctx)) {
        notify(ctx, READONLY_MESSAGE, 'warning')
        return READONLY_MESSAGE
      }
    } else if (!maintainOwnership(ctx)) {
      return READONLY_MESSAGE
    }
    return undefined
  }

  function notify(
    ctx: ExtensionContext | undefined,
    message: string,
    level: 'info' | 'warning' | 'error',
  ): void {
    if (!ctx) return
    if (ctx.hasUI) ctx.ui.notify(message, level)
    else console.info(message)
  }

  function modelIdFromCtx(ctx: ExtensionContext): string | undefined {
    if (!ctx.model) return undefined
    return `${ctx.model.provider}/${ctx.model.id}`
  }

  function persist(): boolean {
    const ctx = latestCtx
    if (!ctx) return false
    if (!ctx.isProjectTrusted()) return false
    if (readOnly || storeBlocked) return false
    // Every store mutation requires current ownership: never flush a stale
    // snapshot after another session took over or the lease lapsed.
    if (leaseCwd !== undefined && !renewLease(leaseCwd, ownerId, leaseOptions())) {
      if (disposed) {
        readOnly = true
        leaseCwd = undefined
      } else {
        becomeReadOnly()
      }
      return false
    }
    const path = loopsFilePath(ctx.cwd)
    if (writeStoreFn(path, true, state.loops)) {
      storeDirty = false
      persistenceWarningNotified = false
      return true
    }
    storeDirty = true
    if (!persistenceWarningNotified) {
      persistenceWarningNotified = true
      notify(
        ctx,
        `Warning: could not write ${path} — changes are kept in memory and will be retried on later ticks and shutdown.`,
        'warning',
      )
    }
    return false
  }

  function updateWidget(): void {
    const ctx = latestCtx
    if (!ctx?.hasUI) return
    if (state.loops.length === 0) {
      ctx.ui.setWidget(WIDGET_KEY, undefined)
      lastNonTuiWidget = undefined
      return
    }
    const snapshot: WidgetState = {
      loops: state.loops,
      activeRuns: state.activeRuns,
      now: nowFn(),
    }
    if (ctx.mode === 'tui') {
      ctx.ui.setWidget(WIDGET_KEY, () => ({
        render: (width: number) => widgetLines(snapshot, width),
        invalidate: () => {},
      }))
      return
    }
    // Non-TUI UI modes only serialize string[] widgets; repaint only on change.
    const lines = widgetLines(snapshot, DEFAULT_WIDGET_WIDTH)
    const key = lines.join('\n')
    if (key !== lastNonTuiWidget) {
      lastNonTuiWidget = key
      ctx.ui.setWidget(WIDGET_KEY, lines)
    }
  }

  function maybeStopScheduler(): void {
    if (state.loops.length === 0 && !storeDirty) stopScheduler()
  }

  function startScheduler(): void {
    if (disposed || schedulerHandle !== undefined) return
    schedulerHandle = setInterval(tick, tickIntervalMs)
    schedulerHandle.unref?.()
  }

  function stopScheduler(): void {
    if (schedulerHandle !== undefined) {
      clearInterval(schedulerHandle)
      schedulerHandle = undefined
    }
  }

  /**
   * Cancels the run that currently owns `loopId` (if any). Deleting the handle
   * before aborting detaches its completion: a delayed close/fallback from
   * this child can no longer mutate state or a replacement loop with the same id.
   */
  function cancelActiveRun(loopId: string): boolean {
    const handle = runHandles.get(loopId)
    if (!handle) return false
    runHandles.delete(loopId)
    handle.controller.abort()
    return true
  }

  function reportRun(loop: LoopRecord, record: RunRecord): void {
    const ctx = latestCtx
    const full = formatResultMessage(loop, record)
    pi.appendEntry(ENTRY_RUN, record)
    pi.sendMessage(
      { customType: MESSAGE_RESULT, content: full, display: true, details: record },
      { deliverAs: 'followUp', triggerTurn: false },
    )
    if (ctx?.hasUI) {
      ctx.ui.notify(formatShortNotice(loop, record), record.status === 'ok' ? 'info' : 'warning')
    } else if (ctx) {
      console.info(full)
    }
  }

  function autoStop(loop: LoopRecord, reason: StopReason, now: number): void {
    if (!removeLoop(state, loop.id)) return
    cancelActiveRun(loop.id)
    persist()
    const details = { id: loop.id, reason, iterationsRun: loop.iterationsRun, stoppedAt: now }
    pi.appendEntry(ENTRY_STOPPED, details)
    const notice = formatStopNotice(loop, reason, now)
    pi.sendMessage(
      { customType: MESSAGE_STOPPED, content: notice, display: true, details },
      { deliverAs: 'followUp', triggerTurn: false },
    )
    const ctx = latestCtx
    if (ctx?.hasUI) ctx.ui.notify(notice, 'info')
    else if (ctx) console.info(notice)
    updateWidget()
    maybeStopScheduler()
  }

  /**
   * Completion handler bound to the exact run handle that launched the child.
   * If the loop was stopped/cleared/auto-stopped (and possibly recreated with
   * the same id) before this child finished, the handle no longer owns the id
   * and the delayed completion is ignored entirely.
   */
  function handleRunComplete(handle: RunHandle, record: RunRecord): void {
    if (runHandles.get(handle.loopId) !== handle) return
    runHandles.delete(handle.loopId)
    finishActiveRun(state, handle.loopId)
    if (disposed) return
    // Former owners must not report or persist through a stale snapshot.
    if (!readOnly && leaseCwd !== undefined && !renewLease(leaseCwd, ownerId, leaseOptions())) {
      becomeReadOnly()
      return
    }
    const loop = findLoop(state.loops, handle.loopId)
    if (!loop) {
      // The loop was stopped, cleared, or auto-stopped while the run was in flight.
      updateWidget()
      maybeStopScheduler()
      return
    }
    appendRun(loop, record)
    persist()
    updateWidget()
    reportRun(loop, record)
    const now = nowFn()
    const reason = stopReason(loop, now)
    if (reason !== undefined) autoStop(loop, reason, now)
  }

  function runLoopDeps(signal: AbortSignal): RunLoopDeps {
    return {
      signal,
      now: nowFn,
      killGraceMs,
      ...(deps.spawn !== undefined ? { spawn: deps.spawn } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(deps.packageDir !== undefined ? { packageDir: deps.packageDir } : {}),
      ...(deps.isFile !== undefined ? { isFile: deps.isFile } : {}),
    }
  }

  /** Spawns a child for a loop whose active run has already been recorded. */
  function spawnActiveRun(loop: LoopRecord, now: number): void {
    const controller = new AbortController()
    const handle: RunHandle = { loopId: loop.id, controller, task: Promise.resolve() }
    runHandles.set(loop.id, handle)
    // The runner only reads immutable loop fields; snapshot keeps history isolated.
    const snapshot: LoopRecord = { ...loop, history: [...loop.history] }
    const task = runLoopPrompt(snapshot, runLoopDeps(controller.signal))
      .then((record) => handleRunComplete(handle, record))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        const endedAt = nowFn()
        handleRunComplete(handle, {
          runId: `loop-${loop.id}-${now}`,
          startedAt: now,
          endedAt,
          durationMs: Math.max(0, endedAt - now),
          status: 'failed',
          exitCode: null,
          error: message,
          output: '(no output)',
        })
      })
    handle.task = task
    pendingTasks.add(task)
    void task.finally(() => {
      pendingTasks.delete(task)
    })
  }

  function tick(): void {
    if (disposed || readOnly) return
    const ctx = latestCtx
    if (!ctx) return
    if (!maintainOwnership(ctx)) return
    // Retry a previously failed store write before processing this tick; while
    // the store stays unhealthy no launches are allowed.
    if (storeDirty && !persist()) {
      updateWidget()
      maybeStopScheduler()
      return
    }
    const now = nowFn()
    const durableRequired = ctx.isProjectTrusted() && !readOnly
    let dirty = false
    for (const loop of [...state.loops]) {
      if (readOnly) break
      const running = isLoopRunning(state, loop.id)
      const decision = planTick(loop, now, running)
      if (decision.stop !== undefined) {
        if (!running) autoStop(loop, decision.stop, now)
        continue
      }
      if (!decision.fire && !decision.skip) continue
      const previousNextFireAt = loop.nextFireAt
      loop.nextFireAt = decision.nextFireAt
      if (decision.skip) {
        recordSkip(loop, now)
        dirty = true
        continue
      }
      // Prospective durable state (advanced slot + incremented iteration
      // counter) must be persisted before the child is launched; otherwise a
      // failed write could let a bounded loop run again after restart.
      const previousIterations = loop.iterationsRun
      startActiveRun(state, loop, now)
      if (durableRequired && !persist()) {
        finishActiveRun(state, loop.id)
        loop.iterationsRun = previousIterations
        loop.nextFireAt = previousNextFireAt
        continue
      }
      spawnActiveRun(loop, now)
    }
    if (dirty) persist()
    updateWidget()
    maybeStopScheduler()
  }

  function stopLoopById(id: string): boolean {
    const loop = findLoop(state.loops, id)
    if (!loop) return false
    cancelActiveRun(id)
    removeLoop(state, id)
    persist()
    updateWidget()
    maybeStopScheduler()
    return true
  }

  type CreateOutcome =
    | { ok: true; loop: LoopRecord; modelDefaulted: boolean; notice: string }
    | { ok: false; error: string }

  /** Single creation path shared by `/loop add` and `loop_create`. */
  function createLoopForSession(raw: Parameters<typeof createLoopFromInput>[0]): CreateOutcome {
    const ctx = latestCtx
    if (!ctx) return { ok: false, error: 'No session context is available.' }
    if (ctx.isProjectTrusted() && storeBlocked) {
      return {
        ok: false,
        error:
          'The loop store for this project is unavailable or not authorized; refusing to overwrite it. Resolve the store/authorization problem or restart the session before creating loops.',
      }
    }
    const result = createLoopFromInput(raw, {
      now: nowFn(),
      cwd: ctx.cwd,
      existingIds: state.loops.map((loop) => loop.id),
      defaultModel: modelIdFromCtx(ctx),
      defaultThinking: ctx.thinkingLevel as ThinkingLevelName | undefined,
    })
    if (!result.ok) return result
    if (ctx.isProjectTrusted()) {
      if (
        !authorizeProject(ctx.cwd, {
          onWarning: (message) => notify(ctx, message, 'warning'),
        })
      ) {
        notify(
          ctx,
          `Warning: could not record project authorization for ${ctx.cwd} — loop not created.`,
          'warning',
        )
        return {
          ok: false,
          error: `Could not record project authorization for ${ctx.cwd}; loop not created.`,
        }
      }
      state.loops.push(result.loop)
      persist()
    } else {
      state.loops.push(result.loop)
      notify(
        ctx,
        'Project is not trusted — this loop works for this session only and will not persist after the session ends.',
        'warning',
      )
    }
    startScheduler()
    updateWidget()
    return {
      ok: true,
      loop: result.loop,
      modelDefaulted: result.modelDefaulted,
      notice: formatCreatedNotice(result.loop, {
        modelDefaulted: result.modelDefaulted,
        now: result.loop.createdAt,
      }),
    }
  }

  pi.registerCommand('loop', {
    description:
      'Recurring scheduled prompts in background headless Pi sessions: /loop [list|add|stop|run|history|clear|help]',
    getArgumentCompletions: (prefix: string) =>
      loopCompletions(
        prefix,
        state.loops.map((loop) => loop.id),
      ),
    handler: async (args, ctx) => {
      rememberCtx(ctx)
      const command = parseLoopCommand(args)
      switch (command.action) {
        case 'list': {
          if (readOnly) refreshReadOnlyView(ctx)
          notify(ctx, formatList(state.loops, nowFn(), state.activeRuns), 'info')
          return
        }
        case 'help': {
          notify(ctx, helpText(), 'info')
          return
        }
        case 'error': {
          notify(ctx, command.message, 'warning')
          return
        }
        case 'add': {
          if (guardMutation(ctx) !== undefined) return
          const created = createLoopForSession({ ...command.input })
          if (!created.ok) {
            notify(ctx, `Loop not created: ${created.error}`, 'warning')
            return
          }
          notify(ctx, created.notice, 'info')
          return
        }
        case 'stop': {
          if (guardMutation(ctx) !== undefined) return
          const loop = findLoop(state.loops, command.id)
          if (!loop) {
            notify(ctx, `No loop "${command.id}".`, 'warning')
            return
          }
          const hadActive = isLoopRunning(state, loop.id)
          stopLoopById(loop.id)
          notify(
            ctx,
            `Loop "${loop.id}" stopped${hadActive ? ' (in-flight run cancelled)' : ''}.`,
            'info',
          )
          return
        }
        case 'run': {
          if (guardMutation(ctx) !== undefined) return
          const loop = findLoop(state.loops, command.id)
          if (!loop) {
            notify(ctx, `No loop "${command.id}".`, 'warning')
            return
          }
          const now = nowFn()
          if (isLoopRunning(state, loop.id)) {
            recordSkip(loop, now)
            persist()
            updateWidget()
            notify(ctx, formatSkippedNotice(loop.id), 'warning')
            return
          }
          // Manual runs are not scheduled slots: refuse strictly once stopAt has expired.
          const reason = stopReason(loop, now, { graceMs: 0 })
          if (reason !== undefined) {
            autoStop(loop, reason, now)
            notify(ctx, `Loop "${loop.id}" reached its bound and is no longer active.`, 'warning')
            return
          }
          startScheduler()
          const previousIterations = loop.iterationsRun
          startActiveRun(state, loop, now)
          const durableRequired = ctx.isProjectTrusted() && !readOnly
          if (durableRequired && !persist()) {
            finishActiveRun(state, loop.id)
            loop.iterationsRun = previousIterations
            updateWidget()
            notify(
              ctx,
              `Loop "${loop.id}" was not started: the loop store could not be written, so the run was not launched.`,
              'warning',
            )
            return
          }
          spawnActiveRun(loop, now)
          updateWidget()
          notify(ctx, `Loop "${loop.id}" started.`, 'info')
          return
        }
        case 'history': {
          if (readOnly) refreshReadOnlyView(ctx)
          if (command.id !== undefined && !findLoop(state.loops, command.id)) {
            notify(ctx, `No loop "${command.id}".`, 'warning')
            return
          }
          notify(ctx, formatHistory(state.loops, command.id, nowFn()), 'info')
          return
        }
        case 'clear': {
          if (guardMutation(ctx) !== undefined) return
          if (state.loops.length === 0) {
            notify(ctx, 'No loops.', 'info')
            return
          }
          const generation = sessionGeneration
          let confirmed = true
          if (ctx.hasUI) {
            confirmed = await ctx.ui.confirm(
              'Clear loops',
              `Remove all ${state.loops.length} loop(s)?`,
            )
          }
          // The confirmation can resolve after shutdown or a session switch;
          // never mutate, persist, or notify through a disposed/stale lifecycle.
          if (disposed || generation !== sessionGeneration) return
          if (!confirmed) {
            notify(ctx, 'Clear cancelled.', 'info')
            return
          }
          const count = state.loops.length
          for (const id of [...runHandles.keys()]) cancelActiveRun(id)
          state.loops = []
          state.activeRuns.clear()
          persist()
          updateWidget()
          maybeStopScheduler()
          notify(ctx, `Removed ${count} loop(s).`, 'info')
          return
        }
      }
    },
  })

  pi.registerTool({
    name: 'loop_create',
    label: 'Loop Create',
    description:
      'Create a recurring loop that runs a prompt on an interval in the background and reports the result back into this session. Use when the user asks to do something every N minutes/hours (e.g. "every 30 minutes check open PRs").',
    promptGuidelines: [
      'Use loop_create when the user asks to do something repeatedly on an interval; pass interval as integer+unit (30m, 2h, 1d) and the full task prompt.',
      'When the user gives a stop time or iteration limit, pass stopAt or maxIterations to loop_create so the loop stops automatically.',
    ],
    parameters: loopCreateSchema,
    async execute(_toolCallId, params: LoopCreateParams, _signal, _onUpdate, ctx) {
      rememberCtx(ctx)
      const refusal = guardMutation(ctx)
      if (refusal !== undefined) {
        return {
          content: [{ type: 'text', text: refusal }],
          details: { error: refusal, readOnly: true },
          isError: true,
        }
      }
      const created = createLoopForSession({
        interval: params.interval,
        prompt: params.prompt,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
        ...(params.extensions !== undefined ? { extensions: params.extensions } : {}),
        ...(params.maxIterations !== undefined ? { maxIterations: params.maxIterations } : {}),
        ...(params.stopAt !== undefined ? { stopAt: params.stopAt } : {}),
      })
      if (!created.ok) {
        return {
          content: [{ type: 'text', text: `Loop not created: ${created.error}` }],
          details: { error: created.error },
          isError: true,
        }
      }
      const loop = created.loop
      const details: RunDetails = {
        id: loop.id,
        intervalMs: loop.intervalMs,
        model: loop.model,
        thinking: loop.thinking ?? null,
        extensions: loop.extensions ?? [],
        nextFireAt: loop.nextFireAt,
        maxIterations: loop.maxIterations ?? null,
        stopAt: loop.stopAt ?? null,
      }
      notify(ctx, created.notice, 'info')
      return {
        content: [{ type: 'text', text: `${created.notice}\n${JSON.stringify(details)}` }],
        details,
      }
    },
  })

  pi.registerTool({
    name: 'loop_list',
    label: 'Loop List',
    description:
      'List active loops with interval, next-fire countdown, model, extension mode and last run outcome.',
    promptGuidelines: [
      'Use loop_list to inspect active loops before creating, running, or cancelling one.',
    ],
    parameters: loopListSchema,
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      rememberCtx(ctx)
      if (readOnly) refreshReadOnlyView(ctx)
      const now = nowFn()
      const details = state.loops.map((loop) => ({
        id: loop.id,
        intervalMs: loop.intervalMs,
        model: loop.model,
        nextFireAt: loop.nextFireAt,
        countdownMs: Math.max(0, loop.nextFireAt - now),
        running: isLoopRunning(state, loop.id),
        extensions: loop.extensions ?? [],
        iterationsRun: loop.iterationsRun,
        maxIterations: loop.maxIterations ?? null,
        stopAt: loop.stopAt ?? null,
        lastStatus: loop.history[0]?.status ?? null,
      }))
      return {
        content: [{ type: 'text', text: formatList(state.loops, now, state.activeRuns) }],
        details,
      }
    },
  })

  pi.registerTool({
    name: 'loop_cancel',
    label: 'Loop Cancel',
    description:
      'Remove an active loop by id; an in-flight background run for it is cancelled. Returns an error for an unknown id.',
    promptGuidelines: [
      'Use loop_cancel with the loop id from loop_list or loop_create when the user asks to stop a loop.',
    ],
    parameters: loopCancelSchema,
    async execute(_toolCallId, params: LoopCancelParams, _signal, _onUpdate, ctx) {
      rememberCtx(ctx)
      const refusal = guardMutation(ctx)
      if (refusal !== undefined) {
        return {
          content: [{ type: 'text', text: refusal }],
          details: { id: params.id, removed: false, error: refusal, readOnly: true },
          isError: true,
        }
      }
      const id = params.id
      const loop = findLoop(state.loops, id)
      if (!loop) {
        return {
          content: [{ type: 'text', text: `Unknown loop "${id}".` }],
          details: { id, removed: false },
          isError: true,
        }
      }
      const hadActive = isLoopRunning(state, id)
      stopLoopById(id)
      const text = `Loop "${id}" removed${hadActive ? ' (in-flight run cancelled)' : ''}.`
      notify(ctx, text, 'info')
      return {
        content: [{ type: 'text', text }],
        details: { id, removed: true },
      }
    },
  })

  pi.registerTool({
    name: 'loop_history',
    label: 'Loop History',
    description:
      'Return the last up-to-5 run records for one loop (by id) or all loops grouped by loop id, including status, exit code, stderr excerpt and clipped stdout.',
    promptGuidelines: [
      'Use loop_history to report what past loop runs produced; pass id to focus on one loop.',
    ],
    parameters: loopHistorySchema,
    async execute(_toolCallId, params: LoopHistoryParams, _signal, _onUpdate, ctx) {
      rememberCtx(ctx)
      if (readOnly) refreshReadOnlyView(ctx)
      const id = params.id
      const requestedLimit = params.limit === undefined ? MAX_HISTORY : Math.floor(params.limit)
      const limit = Math.max(1, Math.min(MAX_HISTORY, requestedLimit))
      if (id !== undefined && !findLoop(state.loops, id)) {
        return {
          content: [{ type: 'text', text: `Unknown loop "${id}".` }],
          details: { loops: [] },
          isError: true,
        }
      }
      const selected = id !== undefined ? state.loops.filter((loop) => loop.id === id) : state.loops
      const groups = selected.map((loop) => ({
        id: loop.id,
        intervalMs: loop.intervalMs,
        runs: loop.history.slice(0, limit),
      }))
      const details = { loops: groups }
      return {
        content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
        details,
      }
    },
  })

  pi.on('session_start', async (_event, ctx) => {
    rememberCtx(ctx)
    disposed = false
    sessionGeneration += 1
    const generation = sessionGeneration
    stopScheduler()
    // Abort any leftover runs from the previous session lifecycle.
    for (const id of [...runHandles.keys()]) cancelActiveRun(id)
    state.loops = []
    state.activeRuns.clear()
    lastNonTuiWidget = undefined
    // Reset lifecycle-scoped persistence/authorization state on every session start
    // so a prior lifecycle's dirty store or blocked store cannot leak across projects.
    storeDirty = false
    persistenceWarningNotified = false
    storeBlocked = false

    const trusted = ctx.isProjectTrusted()
    if (!trusted) {
      // Untrusted projects stay in memory only: never read or write the store.
      readOnly = false
      if (leaseCwd !== undefined) {
        releaseLease(leaseCwd, ownerId)
        leaseCwd = undefined
      }
      updateWidget()
      return
    }
    const key = projectKey(ctx.cwd)
    if (leaseCwd !== undefined && leaseCwd !== key) {
      releaseLease(leaseCwd, ownerId)
      leaseCwd = undefined
    }
    const acquired = acquireLease(key, ownerId, leaseOptions())
    readOnly = !acquired
    leaseCwd = acquired ? key : undefined
    if (readOnly) notify(ctx, READONLY_MESSAGE, 'warning')
    const path = loopsFilePath(ctx.cwd)
    // Only the owner may recover a corrupt store; a read-only session never
    // backs up or resets it.
    const storeResult = readStoreFn(path, true, storeReadOptions(ctx, !readOnly))
    if (storeResult.status === 'unreadable' || storeResult.status === 'corrupt-unbacked') {
      storeBlocked = true
      updateWidget()
      maybeStopScheduler()
      return
    }
    const stored = storeResult.loops
    if (stored.length > 0) {
      let authorized = isProjectAuthorized(ctx.cwd, {
        onWarning: (message) => notify(ctx, message, 'warning'),
      })
      if (!authorized) {
        const ids = stored.map((loop) => loop.id).join(', ')
        if (ctx.hasUI) {
          const confirmed = await ctx.ui.confirm(
            'Authorize scheduled loops?',
            `Project ${ctx.cwd} has ${stored.length} saved loop(s): ${ids}. Restoring them lets this project run scheduled prompts in background Pi sessions. Authorize this project for pi-loop?`,
          )
          // The confirmation can resolve after shutdown or a session switch.
          if (disposed || generation !== sessionGeneration) return
          if (confirmed) {
            authorized = authorizeProject(ctx.cwd, {
              onWarning: (message) => notify(ctx, message, 'warning'),
            })
            if (!authorized) {
              storeBlocked = true
              notify(
                ctx,
                `Warning: could not record project authorization for ${ctx.cwd}; saved loops were not restored and will not be scheduled.`,
                'warning',
              )
              updateWidget()
              return
            }
          } else {
            storeBlocked = true
            notify(
              ctx,
              `Saved loops in ${path} were not restored because this project is not authorized for pi-loop. Run /loop add in this project to authorize it.`,
              'warning',
            )
            updateWidget()
            return
          }
        } else {
          storeBlocked = true
          notify(
            ctx,
            `Warning: persisted loops found in ${path} (${ids}) but this project is not authorized for pi-loop; refusing to restore in a non-interactive session. Authorize this project from an interactive UI session first.`,
            'warning',
          )
          updateWidget()
          return
        }
      }
    }

    // Never accept a stored working directory: restored loops always run in
    // the current project cwd.
    const sanitized = stored.map((loop) => ({ ...loop, cwd: ctx.cwd }))
    const rolled = restoreLoops(sanitized, nowFn())
    state.loops = rolled
    state.activeRuns.clear()
    const cwdChanged = stored.some((loop) => loop.cwd !== ctx.cwd)
    const rolledChanged = rolled.some((loop, index) => loop !== sanitized[index])
    if (!readOnly && (cwdChanged || rolledChanged)) persist()
    updateWidget()
    if (!readOnly) {
      if (state.loops.length > 0) startScheduler()
      else maybeStopScheduler()
    } else {
      stopScheduler()
    }
  })

  pi.on('session_shutdown', async () => {
    disposed = true
    stopScheduler()
    for (const id of [...runHandles.keys()]) cancelActiveRun(id)
    state.activeRuns.clear()
    // Dirty flush is ownership-checked inside persist(); a lost lease never
    // overwrites another session's store, and storeBlocked prevents resets.
    if (storeDirty) persist()
    if (leaseCwd !== undefined) {
      releaseLease(leaseCwd, ownerId)
      leaseCwd = undefined
    }
    if (latestCtx?.hasUI) latestCtx.ui.setWidget(WIDGET_KEY, undefined)
    lastNonTuiWidget = undefined
    // Bound the wait so shutdown cannot hang forever, while still giving
    // aborted children time for SIGTERM -> SIGKILL escalation and cleanup.
    const tasks = [...pendingTasks]
    if (tasks.length > 0) {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.allSettled(tasks),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, shutdownWaitMs)
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  })
}
