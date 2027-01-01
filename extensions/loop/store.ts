/**
 * Persistence for loops: `<cwd>/.pi/loops.json` (schema version 1). Reads and
 * writes are trust-gated; writes are atomic (temp file + rename); a corrupt
 * file is backed up and reset instead of crashing session startup.
 */

import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent'
import { isValidLoopId, MIN_INTERVAL_MS, THINKING_LEVELS } from './parse.ts'
import {
  type LoopRecord,
  MAX_HISTORY,
  type RunRecord,
  type RunStatus,
  type ThinkingLevelName,
} from './state.ts'

export const STORE_VERSION = 1
export const STORE_FILENAME = 'loops.json'

export function loopsFilePath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, STORE_FILENAME)
}

const RUN_STATUSES: readonly RunStatus[] = ['ok', 'failed', 'timeout', 'skipped', 'cancelled']

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseRunRecord(value: unknown): RunRecord | undefined {
  if (!isObject(value)) return undefined
  if (typeof value.runId !== 'string' || value.runId.length === 0) return undefined
  if (!isFiniteNumber(value.startedAt) || !isFiniteNumber(value.endedAt)) return undefined
  if (!isFiniteNumber(value.durationMs)) return undefined
  if (typeof value.status !== 'string' || !RUN_STATUSES.includes(value.status as RunStatus)) {
    return undefined
  }
  if (value.exitCode !== null && !isFiniteNumber(value.exitCode)) return undefined
  if (value.error !== null && typeof value.error !== 'string') return undefined
  if (typeof value.output !== 'string') return undefined
  if (value.skippedReason !== undefined && value.skippedReason !== 'previous-run-active') {
    return undefined
  }
  return {
    runId: value.runId,
    startedAt: value.startedAt,
    endedAt: value.endedAt,
    durationMs: Math.max(0, value.durationMs),
    status: value.status as RunStatus,
    exitCode: value.exitCode as number | null,
    error: value.error as string | null,
    output: value.output,
    ...(value.skippedReason === 'previous-run-active'
      ? { skippedReason: 'previous-run-active' as const }
      : {}),
  }
}

function parseLoopRecord(value: unknown): LoopRecord | undefined {
  if (!isObject(value)) return undefined
  if (typeof value.id !== 'string' || !isValidLoopId(value.id)) return undefined
  if (typeof value.prompt !== 'string' || value.prompt.trim().length === 0) return undefined
  if (!Number.isSafeInteger(value.intervalMs) || (value.intervalMs as number) < MIN_INTERVAL_MS) {
    return undefined
  }
  if (typeof value.model !== 'string' || !value.model.includes('/')) return undefined
  if (typeof value.cwd !== 'string' || value.cwd.length === 0) return undefined
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.nextFireAt)) return undefined
  if (!Number.isSafeInteger(value.iterationsRun) || (value.iterationsRun as number) < 0) {
    return undefined
  }

  let thinking: ThinkingLevelName | undefined
  if (value.thinking !== undefined) {
    if (
      typeof value.thinking !== 'string' ||
      !(THINKING_LEVELS as readonly string[]).includes(value.thinking)
    ) {
      return undefined
    }
    thinking = value.thinking as ThinkingLevelName
  }

  let extensions: string[] | undefined
  if (value.extensions !== undefined) {
    if (
      !Array.isArray(value.extensions) ||
      value.extensions.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)
    ) {
      return undefined
    }
    if (value.extensions.length > 0) extensions = [...(value.extensions as string[])]
  }

  let maxIterations: number | undefined
  if (value.maxIterations !== undefined) {
    if (!Number.isSafeInteger(value.maxIterations) || (value.maxIterations as number) < 1) {
      return undefined
    }
    maxIterations = value.maxIterations as number
  }

  let stopAt: number | undefined
  if (value.stopAt !== undefined) {
    if (!isFiniteNumber(value.stopAt)) return undefined
    stopAt = value.stopAt
  }

  if (!Array.isArray(value.history)) return undefined
  const history: RunRecord[] = []
  for (const rawRecord of value.history) {
    const record = parseRunRecord(rawRecord)
    if (!record) return undefined
    history.push(record)
  }

  return {
    id: value.id,
    prompt: value.prompt,
    intervalMs: value.intervalMs as number,
    model: value.model,
    cwd: value.cwd,
    createdAt: value.createdAt,
    nextFireAt: value.nextFireAt,
    iterationsRun: value.iterationsRun as number,
    history: history.slice(0, MAX_HISTORY),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(stopAt !== undefined ? { stopAt } : {}),
  }
}

function parseStoreDocument(raw: string): LoopRecord[] | undefined {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isObject(data)) return undefined
  if (data.version !== STORE_VERSION) return undefined
  if (!Array.isArray(data.loops)) return undefined
  const loops: LoopRecord[] = []
  const seen = new Set<string>()
  for (const rawLoop of data.loops) {
    const loop = parseLoopRecord(rawLoop)
    if (!loop) return undefined
    if (seen.has(loop.id)) return undefined
    seen.add(loop.id)
    loops.push(loop)
  }
  return loops
}

export type StoreReadStatus =
  'untrusted' | 'missing' | 'ok' | 'corrupt-backed-up' | 'corrupt-unbacked' | 'unreadable'

export interface StoreReadResult {
  status: StoreReadStatus
  loops: LoopRecord[]
}

export interface ReadStoreOptions {
  /** Called with a warning when a corrupt file was backed up and reset, or recovery failed. */
  onWarning?: (message: string) => void
  /** Injectable clock for backup filenames (tests). */
  now?: () => number
  /** Injectable raw read (tests inject permission errors). */
  readFile?: (path: string) => string
  /** Injectable backup copy (tests inject backup failures). */
  copyFile?: (source: string, destination: string) => void
  /**
   * Whether this reader may recover a corrupt store (backup + reset). Owner
   * sessions pass true; read-only sessions pass false so they never mutate a
   * corrupt store while another session owns it.
   */
  recover?: boolean
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    return code ? `${code}: ${error.message}` : error.message
  }
  return String(error)
}

/**
 * Reads loops from `filePath` and reports an explicit store status so the
 * driver can distinguish a safely missing store from a corrupt/unreadable one
 * that must be preserved:
 * - `untrusted`: never touched, empty list;
 * - `missing`: ENOENT, safe to initialize;
 * - `ok`: parsed loops loaded;
 * - `corrupt-backed-up`: corrupt file backed up and reset to empty (safe);
 * - `corrupt-unbacked`: corrupt and not recovered (backup/reset failed, or
 *   `recover: false`); original preserved and unsafe to overwrite;
 * - `unreadable`: read failed (other than ENOENT); original untouched/unsafe.
 */
export function readLoopsState(
  filePath: string,
  trusted: boolean,
  options: ReadStoreOptions = {},
): StoreReadResult {
  if (!trusted) return { status: 'untrusted', loops: [] }
  const now = options.now ?? Date.now
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  const copyFile =
    options.copyFile ?? ((source: string, dest: string) => copyFileSync(source, dest))
  let raw: string
  try {
    raw = readFile(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { status: 'missing', loops: [] }
    }
    options.onWarning?.(
      `Loops file ${filePath} could not be read (${describeError(error)}); leaving it untouched and starting with no loops.`,
    )
    return { status: 'unreadable', loops: [] }
  }
  const loops = parseStoreDocument(raw)
  if (loops !== undefined) return { status: 'ok', loops }

  if (options.recover === false) {
    options.onWarning?.(
      `Loops file ${filePath} is corrupt or invalid; this read-only session left it untouched.`,
    )
    return { status: 'corrupt-unbacked', loops: [] }
  }

  const backupPath = `${filePath}.bak-${now()}`
  try {
    copyFile(filePath, backupPath)
  } catch (error) {
    options.onWarning?.(
      `Loops file ${filePath} was corrupt or invalid, but backing it up to ${backupPath} failed (${describeError(error)}); original file left untouched and no loops loaded.`,
    )
    return { status: 'corrupt-unbacked', loops: [] }
  }
  if (!writeLoops(filePath, true, [])) {
    options.onWarning?.(
      `Loops file ${filePath} was corrupt or invalid; backed up to ${backupPath}, but resetting it failed; original left untouched and no loops loaded.`,
    )
    return { status: 'corrupt-unbacked', loops: [] }
  }
  options.onWarning?.(
    `Loops file ${filePath} was corrupt or invalid; backed up to ${backupPath} and reset to no loops.`,
  )
  return { status: 'corrupt-backed-up', loops: [] }
}

/** Backwards-compatible helper that returns only the loaded loops. */
export function readLoops(
  filePath: string,
  trusted: boolean,
  options: ReadStoreOptions = {},
): LoopRecord[] {
  return readLoopsState(filePath, trusted, options).loops
}

/**
 * Atomically writes the store when the project is trusted: temp file in the
 * same directory, then rename over the target. Returns false when untrusted
 * or when the write failed.
 */
export function writeLoops(
  filePath: string,
  trusted: boolean,
  loops: readonly LoopRecord[],
): boolean {
  if (!trusted) return false
  const dir = dirname(filePath)
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(dir, { recursive: true })
    const content = `${JSON.stringify({ version: STORE_VERSION, loops }, null, 2)}\n`
    writeFileSync(tmpPath, content, 'utf8')
    renameSync(tmpPath, filePath)
    return true
  } catch {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // best-effort cleanup
    }
    return false
  }
}
