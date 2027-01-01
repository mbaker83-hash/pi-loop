/**
 * Pure message/notice formatters: run results, auto-stop notices, `/loop`
 * list/history output, creation notices and help text.
 */

import { replaceControlCharacters, stripTerminalSequences } from '@earendil-works/pi-tui'
import { formatInterval } from './parse.ts'
import {
  formatLocalClock,
  type LoopRecord,
  MAX_HISTORY,
  type RunRecord,
  type StopReason,
} from './state.ts'
import { formatCountdown, formatElapsed } from './widget.ts'

export const HISTORY_EXCERPT_CHARS = 120
export const RESULT_EXCERPT_CHARS = 500

export const MODEL_NOT_FOUND_HINT =
  "Hint: the loop runs with its explicit --extensions list; make sure the extension that provides this model's provider is included, or recreate the loop without --extensions to use ambient extensions."

/** Whether an error/output excerpt reports Pi's "Model ... not found" failure. */
export function isModelNotFound(text: string | null | undefined): boolean {
  if (!text) return false
  return /Model\s+"[^"]*"\s+not found/i.test(text) || /Model not found/i.test(text)
}

/** The explicit-extensions hint applies only to loops that use an explicit list. */
function explicitExtensionsHint(loop: LoopRecord): string | undefined {
  if (!loop.extensions || loop.extensions.length === 0) return undefined
  return MODEL_NOT_FOUND_HINT
}

function sanitizeInline(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text)).replace(/ +/g, ' ').trim()
}

function clipDisplay(text: string, max: number): string {
  const clean = sanitizeInline(text)
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1))}…`
}

function formatSeconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))}s`
}

function recordExcerpt(record: RunRecord, max: number): string {
  if (record.status === 'skipped') return 'previous run still active'
  const source =
    record.status === 'ok'
      ? record.output || '(no output)'
      : record.error || record.output || '(no output)'
  return clipDisplay(source, max)
}

/**
 * Session-visible result message:
 * `Loop "<id>" finished (<status>, <duration>s, model <model>) — <excerpt>`,
 * with a `--extensions` hint when a failure's stderr matches "Model ... not found".
 */
export function formatResultMessage(loop: LoopRecord, record: RunRecord): string {
  const excerpt = recordExcerpt(record, RESULT_EXCERPT_CHARS)
  let message = `Loop "${loop.id}" finished (${record.status}, ${formatSeconds(record.durationMs)}, model ${loop.model}) — ${excerpt}`
  if (record.status === 'failed' && isModelNotFound(record.error ?? record.output)) {
    const hint = explicitExtensionsHint(loop)
    if (hint) message = `${message} ${hint}`
  }
  return message
}

/** Short single-line notice for `ctx.ui.notify`. */
export function formatShortNotice(loop: LoopRecord, record: RunRecord): string {
  const excerpt = recordExcerpt(record, HISTORY_EXCERPT_CHARS)
  let message = `Loop "${loop.id}" ${record.status} (${formatSeconds(record.durationMs)}) — ${excerpt}`
  if (record.status === 'failed' && isModelNotFound(record.error ?? record.output)) {
    const hint = explicitExtensionsHint(loop)
    if (hint) message = `${message} ${hint}`
  }
  return message
}

/**
 * Auto-stop notice. Iterations: `Loop "<id>" stopped after N run(s) — iteration
 * limit reached`. Stop time: `Loop "<id>" stopped — stop time <local> reached
 * (last fire <time>).`
 */
export function formatStopNotice(loop: LoopRecord, reason: StopReason, now?: number): string {
  if (reason === 'iterations') {
    return `Loop "${loop.id}" stopped after ${loop.iterationsRun} run(s) — iteration limit reached`
  }
  const lastFireRecord = loop.history.find((record) => record.status !== 'skipped')
  const lastFire = lastFireRecord ? formatLocalClock(lastFireRecord.startedAt) : 'never'
  const stopTime = formatLocalClock(loop.stopAt ?? now ?? Date.now())
  return `Loop "${loop.id}" stopped — stop time ${stopTime} reached (last fire ${lastFire}).`
}

/** `/loop list` (or `/loop`) output: id, interval, countdown/running, model, mode, last status. */
export function formatList(
  loops: readonly LoopRecord[],
  now: number,
  activeRuns?: ReadonlyMap<string, { startedAt: number }>,
): string {
  if (loops.length === 0) return 'No loops.'
  return loops
    .map((loop) => {
      const active = activeRuns?.get(loop.id)
      const schedule = active
        ? `running ${formatElapsed(now - active.startedAt)}`
        : `next ${formatCountdown(loop.nextFireAt - now)}`
      const mode = loop.extensions?.length ? `extensions: ${loop.extensions.join(', ')}` : 'ambient'
      const last = loop.history[0]?.status ?? '—'
      return `#${loop.id} — every ${formatInterval(loop.intervalMs)} · ${schedule} · model ${loop.model} · ${mode} · last ${last}`
    })
    .join('\n')
}

/** `/loop history [id]` output: per-loop groups, newest first, excerpt clipped to ~120 chars. */
export function formatHistory(loops: readonly LoopRecord[], id?: string, _now?: number): string {
  if (id !== undefined) {
    const loop = loops.find((candidate) => candidate.id === id)
    if (!loop) return `No loop "${id}".`
    return formatHistoryGroup(loop)
  }
  if (loops.length === 0) return 'No loops.'
  return loops.map(formatHistoryGroup).join('\n\n')
}

function formatHistoryGroup(loop: LoopRecord): string {
  const header =
    loop.history.length > 0
      ? `#${loop.id} — every ${formatInterval(loop.intervalMs)} · last ${MAX_HISTORY} runs`
      : `#${loop.id} — every ${formatInterval(loop.intervalMs)} · no runs yet`
  const rows = loop.history.map((record, index) => {
    const time = formatLocalClock(record.startedAt)
    if (record.status === 'skipped') {
      return `${index + 1}. ${time} skipped — previous run still active`
    }
    return `${index + 1}. ${time} ${record.status} ${formatSeconds(record.durationMs)} — ${recordExcerpt(record, HISTORY_EXCERPT_CHARS)}`
  })
  return [header, ...rows].join('\n')
}

/** Creation confirmation notice for `/loop add` and `loop_create`. */
export function formatCreatedNotice(
  loop: LoopRecord,
  options: { modelDefaulted?: boolean; now?: number } = {},
): string {
  const now = options.now ?? Date.now()
  const parts: string[] = [
    `Loop "${loop.id}" created — every ${formatInterval(loop.intervalMs)}`,
    `first fire in ${formatCountdown(loop.nextFireAt - now)}`,
    `model ${loop.model}`,
  ]
  if (loop.thinking) parts.push(`thinking ${loop.thinking}`)
  parts.push(
    loop.extensions?.length ? `extensions: ${loop.extensions.join(', ')}` : 'ambient extensions',
  )
  if (loop.maxIterations !== undefined) parts.push(`stops after ${loop.maxIterations} run(s)`)
  if (loop.stopAt !== undefined) parts.push(`stops at ${formatLocalClock(loop.stopAt)}`)
  let message = parts.join(' · ')
  if (loop.extensions?.length && options.modelDefaulted) {
    message +=
      ' Note: the model was taken from the session; if an extension provides it, include that provider extension in --extensions or runs will fail with "Model not found".'
  }
  return message
}

export function formatSkippedNotice(loopId: string): string {
  return `Loop "${loopId}" is already running — skipped.`
}

export function helpText(): string {
  return [
    '/loop — recurring scheduled prompts run in background headless Pi sessions',
    '',
    'Commands:',
    '  /loop | /loop list                     show active loops',
    '  /loop add <interval> [flags] <prompt>  create a loop (interval: integer + s/m/h/d/w, min 60s)',
    '  /loop stop <id>                        remove a loop (aliases: cancel, remove)',
    '  /loop run <id>                         fire a loop now',
    '  /loop history [id]                     show the last 5 runs per loop',
    '  /loop clear                            remove all loops (asks for confirmation in the UI)',
    '  /loop help                             this usage text',
    '',
    'Flags for add (before the prompt):',
    '  --name <name>            loop id slug (default: loop-<n>)',
    '  --model <provider/id>    model for the background run (default: session model)',
    '  --thinking <level>       off|minimal|low|medium|high|xhigh|max (default: session level)',
    '  --extensions <csv>       explicit extension entries for the child (default: ambient)',
    '  --iterations <N>         stop after N launched runs (alias: --max-iterations)',
    '  --stop-at <when>         stop boundary: ISO time (2027-01-02T14:15), local HH:MM, or +24h',
    '  --stop-after <duration>  shorthand for stopAt = now + duration (e.g. 24h)',
    '',
    'Notes:',
    '  - By default the background child loads ambient extensions (no --no-extensions), so',
    '    provider models resolve as they do in this session. With --extensions the child runs',
    '    with --no-extensions plus one -e per entry; include the extension that provides the',
    '    chosen model\'s provider, or the run fails with "Model not found".',
    '  - Loops fire only while Pi is running; missed fires while Pi was closed are skipped',
    '    (no catch-up burst). Overlapping ticks are recorded as skipped.',
  ].join('\n')
}
