/**
 * User-level project authorization for persisted loops. Pi's trust manager does
 * not treat `.pi/loops.json` as trust-requiring (and can default a project to
 * trusted), so pi-loop keeps its own authorization record under the Pi agent
 * directory, keyed by resolved project cwd. The record is never stored in the
 * repository.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { canonicalizeProjectKey } from './project-key.ts'

export const TRUST_FILENAME = 'pi-loop-trusted.json'
export const TRUST_VERSION = 1
export const TRUST_LOCK_STALE_MS = 5_000

export interface TrustStoreOptions {
  /** Agent directory override (defaults to `getAgentDir()` at call time). */
  agentDir?: string
  onWarning?: (message: string) => void
  now?: () => number
  /** Test seam invoked after the initial read and before the locked commit. */
  onBeforeCommit?: () => void
}

interface TrustDocument {
  version: 1
  projects: Record<string, number>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Canonical project key shared with the ownership lease. */
export function projectKey(cwd: string): string {
  return canonicalizeProjectKey(cwd)
}

export function trustFilePath(agentDir: string = getAgentDir()): string {
  return join(agentDir, TRUST_FILENAME)
}

function emptyDocument(): TrustDocument {
  return { version: TRUST_VERSION, projects: {} }
}

function parseDocument(raw: string): TrustDocument | undefined {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isObject(data) || data.version !== TRUST_VERSION || !isObject(data.projects)) {
    return undefined
  }
  const projects: Record<string, number> = {}
  for (const [key, value] of Object.entries(data.projects)) {
    if (typeof value === 'number' && Number.isFinite(value)) projects[key] = value
  }
  return { version: TRUST_VERSION, projects }
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // If waiting is unavailable, the next attempt simply retries immediately.
  }
}

const TRUST_LOCK_MAX_ATTEMPTS = 200

/**
 * Removes a stale lock only after quarantining it atomically and verifying
 * the quarantined lock is still stale; a fresh lock that replaced the stale
 * one between stat and rename is put back untouched.
 */
function clearStaleTrustLock(lockPath: string): void {
  let stale = false
  try {
    stale = Date.now() - statSync(lockPath).mtimeMs > TRUST_LOCK_STALE_MS
  } catch {
    return // lock vanished; retry mkdir directly
  }
  if (!stale) return
  const quarantinePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`
  try {
    renameSync(lockPath, quarantinePath)
  } catch {
    return // someone else moved it first
  }
  try {
    const stillStale = Date.now() - statSync(quarantinePath).mtimeMs > TRUST_LOCK_STALE_MS
    if (stillStale) {
      rmSync(quarantinePath, { recursive: true, force: true })
    } else {
      // A fresh lock was swapped in between stat and rename: restore it.
      try {
        renameSync(quarantinePath, lockPath)
      } catch {
        // Another writer already recreated the lock; leave the quarantine for cleanup.
        rmSync(quarantinePath, { recursive: true, force: true })
      }
    }
  } catch {
    // Best-effort cleanup of the quarantine copy.
    try {
      rmSync(quarantinePath, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

function acquireTrustLock(lockPath: string): boolean {
  try {
    mkdirSync(dirname(lockPath), { recursive: true })
  } catch {
    return false
  }
  for (let attempt = 0; attempt < TRUST_LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      mkdirSync(lockPath)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') return false
      clearStaleTrustLock(lockPath)
      sleepSync(2)
    }
  }
  return false
}

function mergeDocuments(a: TrustDocument, b: TrustDocument): TrustDocument {
  return {
    version: TRUST_VERSION,
    projects: { ...a.projects, ...b.projects },
  }
}

function readDocument(path: string, onWarning?: (message: string) => void): TrustDocument {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return emptyDocument()
    onWarning?.(
      `Could not read the pi-loop authorization file ${path}; treating this project as unauthorized.`,
    )
    return emptyDocument()
  }
  const document = parseDocument(raw)
  if (document === undefined) {
    onWarning?.(
      `The pi-loop authorization file ${path} is invalid; treating projects as unauthorized until re-authorized.`,
    )
    return emptyDocument()
  }
  return document
}

/** Whether `cwd` has an explicit user-level authorization record. */
export function isProjectAuthorized(cwd: string, options: TrustStoreOptions = {}): boolean {
  const path = trustFilePath(options.agentDir)
  const document = readDocument(path, options.onWarning)
  return Object.hasOwn(document.projects, projectKey(cwd))
}

/**
 * Records authorization for `cwd` in the user-level file. Updates are
 * serialized with an exclusive lock directory and merge the latest on-disk
 * document with the initial read, so concurrent authorizations for unrelated
 * projects are retained. Atomic temp+rename write, owner-only permissions on
 * POSIX. Returns false when the record could not be written.
 */
export function authorizeProject(cwd: string, options: TrustStoreOptions = {}): boolean {
  const path = trustFilePath(options.agentDir)
  const key = projectKey(cwd)
  const initial = readDocument(path, options.onWarning)
  if (Object.hasOwn(initial.projects, key)) return true
  options.onBeforeCommit?.()

  const lockPath = `${path}.lock`
  if (!acquireTrustLock(lockPath)) return false
  try {
    const latest = readDocument(path, options.onWarning)
    const document = mergeDocuments(initial, latest)
    document.projects[key] = (options.now ?? Date.now)()
    const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(tmpPath, `${JSON.stringify(document, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      renameSync(tmpPath, path)
      return true
    } catch {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // best-effort cleanup
      }
      return false
    }
  } finally {
    try {
      rmSync(lockPath, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
}
