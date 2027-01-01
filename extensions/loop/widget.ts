/**
 * Pure string builders for the boxed `loops` status widget shown above the
 * editor, plus countdown/elapsed formatting.
 */

import {
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
} from '@earendil-works/pi-tui'
import { formatInterval } from './parse.ts'
import type { LoopRecord } from './state.ts'

/** Default outer width of the widget's box, in columns. */
export const DEFAULT_WIDGET_WIDTH = 80
/** Widest box width the widget will render. */
export const WIDGET_MAX_WIDTH = 80
/** Maximum loop lines shown before the `+N more` hint. */
export const MAX_WIDGET_LOOP_LINES = 3

export interface WidgetState {
  loops: readonly LoopRecord[]
  activeRuns?: ReadonlyMap<string, { startedAt: number }>
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number
}

/** Elapsed/remaining time as H:MM from one hour up, M:SS below. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}`
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function formatCountdown(ms: number): string {
  return formatElapsed(ms)
}

/** Clamps a requested widget width to 1..80 columns; omitted/non-finite defaults to 80. */
export function widgetWidth(width?: number): number {
  if (width === undefined || !Number.isFinite(width)) return DEFAULT_WIDGET_WIDTH
  return Math.max(1, Math.min(WIDGET_MAX_WIDTH, Math.floor(width)))
}

/**
 * Fits one content line to exactly `width` visible columns: strips ANSI/OSC
 * sequences, replaces control characters and embedded newlines with spaces,
 * then truncates with `…` and pads by display width.
 */
export function fitLine(text: string, width: number): string {
  if (width <= 0) return ''
  const sanitized = replaceControlCharacters(stripTerminalSequences(text))
  return stripTerminalSequences(truncateToWidth(sanitized, width, '…', true))
}

/** Border width at which the `loops` label fits on the top border: `┌─ loops ┐`. */
const LABELLED_BORDER_MIN_WIDTH = '┌─ loops '.length + 1

function loopLine(
  loop: LoopRecord,
  active: { startedAt: number } | undefined,
  now: number,
): string {
  const last = loop.history[0]
  const lastOutcome = last ? `last ${last.status}` : 'last —'
  const schedule = active
    ? `running ${formatElapsed(now - active.startedAt)}`
    : `next ${formatCountdown(loop.nextFireAt - now)}`
  return `#${loop.id} every ${formatInterval(loop.intervalMs)} · ${schedule} · ${lastOutcome}`
}

/**
 * The boxed `loops` widget lines. Returns [] when there are no loops (the
 * caller clears the widget). Every boxed line is exactly the clamped width
 * (1..80 columns, default 80); below 4 columns plain fitted lines are returned.
 */
export function widgetLines(state: WidgetState, width?: number): string[] {
  const loops = state.loops
  if (loops.length === 0) return []
  const now = state.now ?? Date.now()
  const activeRuns = state.activeRuns
  const running = loops.filter((loop) => activeRuns?.has(loop.id)).length

  const content: string[] = [
    `${loops.length} ${loops.length === 1 ? 'loop' : 'loops'} · ${running} running`,
  ]
  for (const loop of loops.slice(0, MAX_WIDGET_LOOP_LINES)) {
    content.push(loopLine(loop, activeRuns?.get(loop.id), now))
  }
  if (loops.length > MAX_WIDGET_LOOP_LINES) {
    content.push(`+${loops.length - MAX_WIDGET_LOOP_LINES} more`)
  }

  const boxWidth = widgetWidth(width)
  if (boxWidth < 4) {
    return content.map((line) => fitLine(line, boxWidth))
  }
  const innerWidth = boxWidth - 4
  const fitted = content.map((line) => fitLine(line, innerWidth))
  const top =
    boxWidth >= LABELLED_BORDER_MIN_WIDTH
      ? `┌─ loops ${'─'.repeat(boxWidth - LABELLED_BORDER_MIN_WIDTH)}┐`
      : `┌${'─'.repeat(boxWidth - 2)}┐`
  const bottom = `└${'─'.repeat(boxWidth - 2)}┘`
  return [top, ...fitted.map((line) => `│ ${line} │`), bottom]
}
