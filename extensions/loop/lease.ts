/**
 * Project-level ownership lease for persisted loops. Stored under the Pi agent
 * directory (never in the repository), keyed by a canonical project path: one
 * Pi session owns scheduling and writes for a project while other sessions stay
 * read-only. Acquisition is atomic: an exclusive create (`wx`) succeeds only
 * for the first racer, and stale takeover coordinates through an atomic
 * rename-to-quarantine followed by an exclusive create, so at most one owner
 * can win. The owner heartbeats on scheduler ticks; a lease whose heartbeat is
 * older than `LEASE_STALE_MS` can be taken over by a new session.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { canonicalizeProjectKey } from './project-key.ts'

export const LEASE_STALE_MS = 15_000
export const LEASE_VERSION = 1
export const LEASE_DIRNAME = 'pi-loop-leases'

export interface LeaseOptions {
  /** Agent directory override (defaults to `getAgentDir()` at call time). */
  agentDir?: string
  now?: () => number
  staleMs?: number
  /** Test seam invoked immediately before each exclusive create attempt. */
  onBeforeExclusiveCreate?: () => void
  /** Test seam invoked after the stale-read and before the takeover rename. */
  onBeforeTakeoverRename?: () => void
  /** Test seam invoked after writing the heartbeat temp and before its rename. */
  onBeforeReplaceLease?: () => void
}

export interface LeaseRecord {
  version: 1
  cwd: string
  ownerId: string
  heartbeatAt: number
}

/** Canonical project key shared with the authorization record. */
export function projectKey(cwd: string): string {
  return canonicalizeProjectKey(cwd)
}

/** Per-project lease file under the agent directory (hash of canonical cwd). */
export function leaseFilePath(cwd: string, agentDir: string = getAgentDir()): string {
  const hash = createHash('sha256').update(projectKey(cwd)).digest('hex').slice(0, 32)
  return join(agentDir, LEASE_DIRNAME, `${hash}.json`)
}

function parseLease(raw: string): LeaseRecord | undefined {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  if (record.version !== LEASE_VERSION) return undefined
  if (typeof record.ownerId !== 'string' || record.ownerId.length === 0) return undefined
  if (typeof record.heartbeatAt !== 'number' || !Number.isFinite(record.heartbeatAt))
    return undefined
  if (typeof record.cwd !== 'string') return undefined
  return {
    version: LEASE_VERSION,
    cwd: record.cwd,
    ownerId: record.ownerId,
    heartbeatAt: record.heartbeatAt,
  }
}

function readLeaseRaw(path: string): LeaseRecord | undefined {
  const raw = readRawString(path)
  return raw === undefined ? undefined : parseLease(raw)
}

function readRawString(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** Reads the current lease record for `cwd`, or undefined when absent/corrupt. */
export function readLease(cwd: string, options: LeaseOptions = {}): LeaseRecord | undefined {
  return readLeaseRaw(leaseFilePath(cwd, options.agentDir))
}

function serializeLease(record: LeaseRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`
}

type ExclusiveCreateResult = 'created' | 'exists' | 'error'

function tryExclusiveCreate(
  path: string,
  record: LeaseRecord,
  options: LeaseOptions,
): ExclusiveCreateResult {
  options.onBeforeExclusiveCreate?.()
  try {
    writeFileSync(path, serializeLease(record), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return 'created'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EEXIST') return 'exists'
    return 'error'
  }
}

/**
 * Atomically replaces an owned lease file (temp + rename, unique temp name).
 * When `expected` is provided, the on-disk record is re-verified immediately
 * before the rename so a lease that lapsed in the meantime cannot clobber a
 * fresh takeover.
 */
function replaceLease(
  path: string,
  record: LeaseRecord,
  expected?: { ownerId: string; heartbeatAt: number },
  options?: LeaseOptions,
): boolean {
  const stillExpected = (): boolean => {
    if (expected === undefined) return true
    const current = readLeaseRaw(path)
    return (
      current !== undefined &&
      current.ownerId === expected.ownerId &&
      current.heartbeatAt === expected.heartbeatAt
    )
  }
  if (!stillExpected()) return false
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmpPath, serializeLease(record), { encoding: 'utf8', mode: 0o600 })
    options?.onBeforeReplaceLease?.()
    if (!stillExpected()) {
      rmSync(tmpPath, { force: true })
      return false
    }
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
}

/**
 * Tries to become the owner of `cwd`'s loop store. First racer wins via
 * exclusive create; an existing live lease held by another owner blocks
 * acquisition; a stale lease (or corrupt/vanished file) is taken over by
 * renaming it to a unique quarantine path and racing an exclusive create, so
 * simultaneous takeovers cannot both succeed.
 */
export function acquireLease(cwd: string, ownerId: string, options: LeaseOptions = {}): boolean {
  const path = leaseFilePath(cwd, options.agentDir)
  const now = (options.now ?? Date.now)()
  const staleMs = options.staleMs ?? LEASE_STALE_MS
  const record: LeaseRecord = {
    version: LEASE_VERSION,
    cwd: projectKey(cwd),
    ownerId,
    heartbeatAt: now,
  }
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {
    return false
  }

  const first = tryExclusiveCreate(path, record, options)
  if (first === 'created') return true
  if (first === 'error') return false

  const existing = readLeaseRaw(path)
  if (existing !== undefined && existing.ownerId === ownerId) {
    if (now - existing.heartbeatAt <= staleMs) {
      return replaceLease(
        path,
        record,
        { ownerId: existing.ownerId, heartbeatAt: existing.heartbeatAt },
        options,
      )
    }
    // Our own lease is stale: fall through to coordinated takeover.
  } else if (existing !== undefined && now - existing.heartbeatAt <= staleMs) {
    return false // live other owner
  }

  // Stale other owner, stale own lease, or corrupt/vanished file: move the old
  // file aside atomically, verify it is still the stale/corrupt record we
  // observed, then race an exclusive create. If a fresh takeover won between
  // our read and rename, put its lease back and fail instead of clobbering it.
  const quarantinePath = `${path}.quarantine-${process.pid}-${randomUUID()}`
  let quarantined = false
  try {
    options.onBeforeTakeoverRename?.()
    renameSync(path, quarantinePath)
    quarantined = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    // ENOENT means another racer already quarantined it; anything else means
    // the lease path could not be moved, so do not clobber it.
    if (code !== 'ENOENT') return false
  }
  if (quarantined) {
    const quarantinedRaw = readRawString(quarantinePath)
    const quarantinedRecord = quarantinedRaw === undefined ? undefined : parseLease(quarantinedRaw)
    const sameObserved =
      existing !== undefined &&
      quarantinedRecord !== undefined &&
      quarantinedRecord.ownerId === existing.ownerId &&
      quarantinedRecord.heartbeatAt === existing.heartbeatAt
    const stillStale =
      quarantinedRecord !== undefined && now - quarantinedRecord.heartbeatAt > staleMs
    const mayTakeOver = quarantinedRecord === undefined || sameObserved || stillStale
    if (!mayTakeOver) {
      if (quarantinedRaw !== undefined) {
        try {
          writeFileSync(path, quarantinedRaw, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        } catch {
          // Path occupied by another racer; do not clobber it.
        }
      }
      try {
        rmSync(quarantinePath, { force: true })
      } catch {
        // best-effort cleanup
      }
      return false
    }
  }
  try {
    return tryExclusiveCreate(path, record, options) === 'created'
  } finally {
    if (quarantined) {
      try {
        rmSync(quarantinePath, { force: true })
      } catch {
        // best-effort cleanup
      }
    }
  }
}

/**
 * Heartbeats an existing, still-live lease owned by `ownerId`. Never creates
 * or takes over a lease: returns false when the record is missing, owned by
 * another session, or already stale (the owner must explicitly re-acquire and
 * reload authoritative state before writing again).
 */
export function renewLease(cwd: string, ownerId: string, options: LeaseOptions = {}): boolean {
  const path = leaseFilePath(cwd, options.agentDir)
  const now = (options.now ?? Date.now)()
  const staleMs = options.staleMs ?? LEASE_STALE_MS
  const existing = readLeaseRaw(path)
  if (existing === undefined || existing.ownerId !== ownerId) return false
  if (now - existing.heartbeatAt > staleMs) return false
  return replaceLease(
    path,
    {
      version: LEASE_VERSION,
      cwd: projectKey(cwd),
      ownerId,
      heartbeatAt: now,
    },
    { ownerId: existing.ownerId, heartbeatAt: existing.heartbeatAt },
    options,
  )
}

/** Releases the lease only when `ownerId` still owns it. */
export function releaseLease(cwd: string, ownerId: string, options: LeaseOptions = {}): boolean {
  const path = leaseFilePath(cwd, options.agentDir)
  const existing = readLeaseRaw(path)
  if (existing === undefined) return true
  if (existing.ownerId !== ownerId) return false
  try {
    rmSync(path, { force: true })
    return true
  } catch {
    return false
  }
}
