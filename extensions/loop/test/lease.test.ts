import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  acquireLease,
  LEASE_STALE_MS,
  leaseFilePath,
  projectKey,
  readLease,
  releaseLease,
  renewLease,
} from '../lease.ts'

const tempDirs: string[] = []

function tempDir(prefix = 'pi-loop-lease-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe('lease acquire and renew', () => {
  it('lets one owner acquire and keeps a second owner out while the heartbeat is live', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    let now = 1_000

    assert.equal(acquireLease(projectDir, 'owner-a', { agentDir, now: () => now }), true)
    assert.equal(acquireLease(projectDir, 'owner-b', { agentDir, now: () => now }), false)

    now = 1_500
    assert.equal(renewLease(projectDir, 'owner-a', { agentDir, now: () => now }), true)
    assert.equal(renewLease(projectDir, 'owner-b', { agentDir, now: () => now }), false)

    const record = readLease(projectDir, { agentDir })
    assert.equal(record?.ownerId, 'owner-a')
    assert.equal(record?.heartbeatAt, 1_500)
    assert.equal(record?.cwd, projectKey(projectDir))
  })

  it('allows stale takeover after the stale window, and rejects a cold owner renew', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    let now = 10_000
    assert.equal(acquireLease(projectDir, 'owner-a', { agentDir, now: () => now }), true)

    // Exactly at the stale boundary the lease is still live.
    now = 10_000 + LEASE_STALE_MS
    assert.equal(acquireLease(projectDir, 'owner-b', { agentDir, now: () => now }), false)

    now = 10_000 + LEASE_STALE_MS + 1
    assert.equal(acquireLease(projectDir, 'owner-b', { agentDir, now: () => now }), true)
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, 'owner-b')

    // The previous owner cannot renew or steal it back while owner-b is live.
    assert.equal(renewLease(projectDir, 'owner-a', { agentDir, now: () => now }), false)
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, 'owner-b')
  })

  it('renewLease never creates or takes over a lease; it only heartbeats a live owned one', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    let now = 1_000
    // Missing lease: renew must fail (explicit re-acquire + reload is required).
    assert.equal(renewLease(projectDir, 'owner-a', { agentDir, now: () => now }), false)
    assert.equal(readLease(projectDir, { agentDir }), undefined)

    assert.equal(acquireLease(projectDir, 'owner-a', { agentDir, now: () => now }), true)
    assert.equal(acquireLease(projectDir, 'owner-b', { agentDir, now: () => now }), false)
    now += 5_000
    assert.equal(renewLease(projectDir, 'owner-a', { agentDir, now: () => now }), true)
    assert.equal(readLease(projectDir, { agentDir })?.heartbeatAt, 6_000)

    // Once stale, renew also refuses; the owner must explicitly re-acquire.
    now += LEASE_STALE_MS + 1
    assert.equal(renewLease(projectDir, 'owner-a', { agentDir, now: () => now }), false)
    assert.equal(readLease(projectDir, { agentDir })?.heartbeatAt, 6_000)
  })

  it('releases only for the owning session', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    assert.equal(acquireLease(projectDir, 'owner-a', { agentDir, now: () => 1_000 }), true)

    assert.equal(releaseLease(projectDir, 'owner-b', { agentDir }), false)
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, 'owner-a')

    assert.equal(releaseLease(projectDir, 'owner-a', { agentDir }), true)
    assert.equal(readLease(projectDir, { agentDir }), undefined)
    assert.equal(acquireLease(projectDir, 'owner-b', { agentDir, now: () => 1_100 }), true)
  })

  it('keeps leases per project under the agent directory and out of the repository', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectA = tempDir('pi-loop-project-a-')
    const projectB = tempDir('pi-loop-project-b-')
    assert.equal(acquireLease(projectA, 'owner-a', { agentDir, now: () => 1_000 }), true)
    assert.equal(acquireLease(projectB, 'owner-b', { agentDir, now: () => 1_000 }), true)
    assert.equal(readLease(projectA, { agentDir })?.ownerId, 'owner-a')
    assert.equal(readLease(projectB, { agentDir })?.ownerId, 'owner-b')

    assert.equal(leaseFilePath(projectA, agentDir).startsWith(agentDir), true)
    assert.equal(readdirSync(projectA).length, 0)
    assert.equal(readdirSync(projectB).length, 0)
  })

  it('treats a corrupt lease file as absent so a new session can take over', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    const path = leaseFilePath(projectDir, agentDir)
    acquireLease(projectDir, 'owner-a', { agentDir, now: () => 1_000 })
    writeFileSync(path, '{ corrupt')
    assert.equal(readLease(projectDir, { agentDir }), undefined)
    assert.equal(acquireLease(projectDir, 'owner-b', { agentDir, now: () => 1_000 }), true)
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, 'owner-b')
  })

  it('allows exactly one winner when two sessions race to create an absent lease', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    let raced = false
    let resultB = false
    const resultA = acquireLease(projectDir, 'owner-a', {
      agentDir,
      now: () => 1_000,
      onBeforeExclusiveCreate: () => {
        if (raced) return
        raced = true
        resultB = acquireLease(projectDir, 'owner-b', { agentDir, now: () => 1_000 })
      },
    })
    assert.equal(Number(resultA) + Number(resultB), 1, 'exactly one racer may acquire')
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, resultB ? 'owner-b' : 'owner-a')
  })

  it('allows exactly one winner when two sessions race to take over a stale lease', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    acquireLease(projectDir, 'dead-owner', { agentDir, now: () => 0 })

    let attempts = 0
    let resultB = false
    const resultA = acquireLease(projectDir, 'owner-a', {
      agentDir,
      now: () => 20_000,
      onBeforeExclusiveCreate: () => {
        attempts += 1
        // On the second attempt A has quarantined the stale lease; B races to create.
        if (attempts === 2 && !resultB) {
          resultB = acquireLease(projectDir, 'owner-b', { agentDir, now: () => 20_000 })
        }
      },
    })
    assert.equal(Number(resultA) + Number(resultB), 1, 'exactly one takeover may win')
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, resultB ? 'owner-b' : 'owner-a')
    // Quarantine copies are cleaned up.
    const leftovers = readdirSync(join(agentDir, 'pi-loop-leases')).filter((name) =>
      name.includes('.quarantine-'),
    )
    assert.deepEqual(leftovers, [])
  })

  it('maps differently-cased Windows paths to one canonical project key and lease', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    const upper = projectDir.toUpperCase()
    const lower = projectDir.toLowerCase()
    if (process.platform === 'win32') {
      assert.equal(projectKey(upper), projectKey(lower))
      assert.equal(leaseFilePath(upper, agentDir), leaseFilePath(lower, agentDir))
      assert.equal(acquireLease(lower, 'owner-a', { agentDir, now: () => 1_000 }), true)
      assert.equal(acquireLease(upper, 'owner-b', { agentDir, now: () => 1_000 }), false)
      assert.equal(readLease(upper, { agentDir })?.ownerId, 'owner-a')
    } else {
      assert.equal(projectKey(projectDir), projectDir)
    }
  })

  it('re-verifies the quarantined record so a racer cannot steal a fresh takeover', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    // Stale lease observed by both racers.
    acquireLease(projectDir, 'dead-owner', { agentDir, now: () => 0 })

    let resultA = false
    // B reads the stale record, then A completes a full takeover before B renames.
    const resultB = acquireLease(projectDir, 'owner-b', {
      agentDir,
      now: () => 20_000,
      onBeforeTakeoverRename: () => {
        resultA = acquireLease(projectDir, 'owner-a', { agentDir, now: () => 20_000 })
      },
    })

    assert.equal(resultA, true)
    assert.equal(resultB, false, "B must not win by quarantining A's fresh lease")
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, 'owner-a')
    const leftovers = readdirSync(join(agentDir, 'pi-loop-leases')).filter(
      (name) => name.includes('.quarantine-') || name.includes('.tmp-'),
    )
    assert.deepEqual(leftovers, [])
  })

  it('re-verifies ownership before a heartbeat rename so a stale owner cannot clobber a takeover', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    assert.equal(
      acquireLease(projectDir, 'owner-a', { agentDir, now: () => 1_000, staleMs: 1_000 }),
      true,
    )

    let resultB = false
    // A's own-live refresh runs at the stale boundary; B takes over before A's rename.
    const resultA = acquireLease(projectDir, 'owner-a', {
      agentDir,
      now: () => 2_000,
      staleMs: 1_000,
      onBeforeReplaceLease: () => {
        resultB = acquireLease(projectDir, 'owner-b', {
          agentDir,
          now: () => 2_001,
          staleMs: 1_000,
        })
      },
    })

    assert.equal(resultB, true)
    assert.equal(resultA, false, 'stale owner must not overwrite a fresh takeover')
    assert.equal(readLease(projectDir, { agentDir })?.ownerId, 'owner-b')
  })
})
