import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  authorizeProject,
  isProjectAuthorized,
  projectKey,
  TRUST_FILENAME,
  trustFilePath,
} from '../trust.ts'

const tempDirs: string[] = []

function tempDir(prefix = 'pi-loop-trust-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe('trust file location and keying', () => {
  it('stores the authorization record under the agent directory, never the project', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    assert.equal(trustFilePath(agentDir), join(agentDir, TRUST_FILENAME))

    assert.equal(isProjectAuthorized(projectDir, { agentDir }), false)
    assert.equal(authorizeProject(projectDir, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectDir, { agentDir }), true)

    assert.equal(readdirSync(projectDir).length, 0, 'nothing may be written into the project')
    const document = JSON.parse(readFileSync(trustFilePath(agentDir), 'utf8'))
    assert.equal(document.version, 1)
    assert.ok(Object.hasOwn(document.projects, projectKey(projectDir)))
  })

  it('keys authorization by resolved cwd independently for each project', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectA = tempDir('pi-loop-project-a-')
    const projectB = tempDir('pi-loop-project-b-')
    assert.equal(authorizeProject(projectA, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectA, { agentDir }), true)
    assert.equal(isProjectAuthorized(`${projectA}/./`, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectB, { agentDir }), false)

    assert.equal(authorizeProject(projectB, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectA, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectB, { agentDir }), true)
  })

  it('is idempotent and returns true when already authorized', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    assert.equal(authorizeProject(projectDir, { agentDir, now: () => 100 }), true)
    const first = readFileSync(trustFilePath(agentDir), 'utf8')
    assert.equal(authorizeProject(projectDir, { agentDir, now: () => 200 }), true)
    assert.equal(readFileSync(trustFilePath(agentDir), 'utf8'), first)
  })

  it('does not confuse a project directory named like the trust file with authorization', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, TRUST_FILENAME), JSON.stringify({ version: 1, projects: {} }))
    assert.equal(isProjectAuthorized(projectDir, { agentDir }), false)
  })
})

describe('corrupt or unreadable authorization file', () => {
  it('treats a corrupt file as unauthorized, warns, and rewrites it on authorize', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    writeFileSync(trustFilePath(agentDir), '{ not json')

    const warnings: string[] = []
    assert.equal(
      isProjectAuthorized(projectDir, { agentDir, onWarning: (m) => warnings.push(m) }),
      false,
    )
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /invalid/)

    assert.equal(authorizeProject(projectDir, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectDir, { agentDir }), true)
    const parsed = JSON.parse(readFileSync(trustFilePath(agentDir), 'utf8'))
    assert.equal(parsed.version, 1)
  })

  it('recovers a stale lock directory after verifying it is stale', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectDir = tempDir('pi-loop-project-')
    const lockPath = `${trustFilePath(agentDir)}.lock`
    mkdirSync(lockPath, { recursive: true })
    const old = new Date(Date.now() - 60_000)
    utimesSync(lockPath, old, old)

    assert.equal(authorizeProject(projectDir, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectDir, { agentDir }), true)
    const leftovers = readdirSync(agentDir).filter((name) => name.includes('.lock'))
    assert.deepEqual(leftovers, [])
  })

  it('returns false instead of throwing when writing the record fails', () => {
    const agentDir = tempDir('pi-loop-agent-')
    // Make the agent directory path unusable by placing a file where a dir must be.
    const blocker = join(agentDir, 'blocked')
    writeFileSync(blocker, 'x')
    const projectDir = tempDir('pi-loop-project-')
    assert.equal(authorizeProject(projectDir, { agentDir: join(blocker, 'nested') }), false)
    assert.equal(isProjectAuthorized(projectDir, { agentDir: join(blocker, 'nested') }), false)
  })
})

describe('concurrent authorization updates', () => {
  it('merges concurrent authorizations so both projects remain authorized', () => {
    const agentDir = tempDir('pi-loop-agent-')
    const projectA = tempDir('pi-loop-project-a-')
    const projectB = tempDir('pi-loop-project-b-')

    let resultB = false
    // Simulate a concurrent authorization landing between our initial read and commit.
    const resultA = authorizeProject(projectA, {
      agentDir,
      onBeforeCommit: () => {
        resultB = authorizeProject(projectB, { agentDir })
      },
    })
    assert.equal(resultA, true)
    assert.equal(resultB, true)
    assert.equal(isProjectAuthorized(projectA, { agentDir }), true)
    assert.equal(isProjectAuthorized(projectB, { agentDir }), true)
    const document = JSON.parse(readFileSync(trustFilePath(agentDir), 'utf8'))
    assert.ok(Object.hasOwn(document.projects, projectKey(projectA)))
    assert.ok(Object.hasOwn(document.projects, projectKey(projectB)))
    // No lock or temp artifacts remain.
    const leftovers = readdirSync(agentDir).filter(
      (name) => name.includes('.lock') || name.includes('.tmp-'),
    )
    assert.deepEqual(leftovers, [])
  })
})
