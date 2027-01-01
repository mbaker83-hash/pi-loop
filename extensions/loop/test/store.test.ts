import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent'
import type { LoopRecord } from '../state.ts'
import { loopsFilePath, readLoops, readLoopsState, writeLoops } from '../store.ts'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-loop-store-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function sampleLoop(id = 'pr-check'): LoopRecord {
  return {
    id,
    prompt: 'Check the status of all open PRs',
    intervalMs: 1_800_000,
    model: 'provider-a/model-b',
    thinking: 'high',
    extensions: ['npm:fake-provider-ext'],
    cwd: '/tmp/project',
    createdAt: 1000,
    nextFireAt: 1_801_000,
    iterationsRun: 3,
    maxIterations: 10,
    stopAt: 10_801_000,
    history: [
      {
        runId: `loop-${id}-1000`,
        startedAt: 1000,
        endedAt: 43_000,
        durationMs: 42_000,
        status: 'ok',
        exitCode: 0,
        error: null,
        output: '5 open PRs',
      },
      {
        runId: `loop-${id}-500`,
        startedAt: 500,
        endedAt: 500,
        durationMs: 0,
        status: 'skipped',
        exitCode: null,
        error: null,
        output: '',
        skippedReason: 'previous-run-active',
      },
    ],
  }
}

describe('loopsFilePath', () => {
  it('uses CONFIG_DIR_NAME/loops.json under the project cwd', () => {
    assert.equal(loopsFilePath('/tmp/project'), join('/tmp/project', CONFIG_DIR_NAME, 'loops.json'))
  })
})

describe('store read/write', () => {
  it('round-trips a full loop record through pretty version-1 JSON', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    const loop = sampleLoop()
    assert.equal(writeLoops(path, true, [loop]), true)

    const raw = readFileSync(path, 'utf8')
    assert.match(raw, /\n/)
    const parsed = JSON.parse(raw)
    assert.equal(parsed.version, 1)
    assert.equal(parsed.loops.length, 1)

    const restored = readLoops(path, true)
    assert.deepEqual(restored, [loop])
  })

  it('atomically replaces an existing file and leaves no temp files behind', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    assert.equal(writeLoops(path, true, [sampleLoop('a')]), true)
    assert.equal(writeLoops(path, true, [sampleLoop('b'), sampleLoop('c')]), true)

    const restored = readLoops(path, true)
    assert.deepEqual(
      restored.map((loop) => loop.id),
      ['b', 'c'],
    )
    const files = readdirSync(dirname(path))
    assert.deepEqual(files, ['loops.json'])
  })

  it('returns empty for a missing file without warning', () => {
    const dir = tempDir()
    const warnings: string[] = []
    assert.deepEqual(
      readLoops(loopsFilePath(dir), true, { onWarning: (message) => warnings.push(message) }),
      [],
    )
    assert.deepEqual(warnings, [])
  })

  it('never reads or writes in an untrusted project', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, loops: [sampleLoop()] }))
    assert.deepEqual(readLoops(path, false), [])

    const otherDir = tempDir()
    const otherPath = loopsFilePath(otherDir)
    assert.equal(writeLoops(otherPath, false, [sampleLoop()]), false)
    assert.equal(existsSync(otherPath), false)
    assert.equal(existsSync(dirname(otherPath)), false)
  })

  it('truncates over-long restored history to 5 records', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    const loop = sampleLoop()
    loop.history = Array.from({ length: 8 }, (_, index) => ({
      runId: `run-${index}`,
      startedAt: 1000 + index,
      endedAt: 1001 + index,
      durationMs: 1,
      status: 'ok' as const,
      exitCode: 0,
      error: null,
      output: 'ok',
    }))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ version: 1, loops: [loop] }))
    const restored = readLoops(path, true)
    assert.equal(restored[0]?.history.length, 5)
  })
})

describe('corrupt store handling', () => {
  const corruptCases: Array<[string, string]> = [
    ['unparseable JSON', '{ not json'],
    ['wrong version', JSON.stringify({ version: 2, loops: [] })],
    ['missing loops array', JSON.stringify({ version: 1 })],
    ['invalid loop record', JSON.stringify({ version: 1, loops: [{ id: 'bad id' }] })],
    [
      'duplicate ids',
      JSON.stringify({ version: 1, loops: [sampleLoop('dup'), sampleLoop('dup')] }),
    ],
    [
      'invalid run status',
      JSON.stringify({
        version: 1,
        loops: [
          {
            ...sampleLoop(),
            history: [{ ...sampleLoop().history[0], status: 'weird' }],
          },
        ],
      }),
    ],
  ]

  for (const [label, content] of corruptCases) {
    it(`backs up and resets on ${label}`, () => {
      const dir = tempDir()
      const path = loopsFilePath(dir)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)

      const warnings: string[] = []
      const loops = readLoops(path, true, {
        onWarning: (message) => warnings.push(message),
        now: () => 1234567890,
      })
      assert.deepEqual(loops, [])
      assert.equal(warnings.length, 1)
      assert.match(warnings[0] ?? '', /corrupt or invalid/)

      const backup = `${path}.bak-1234567890`
      assert.equal(existsSync(backup), true)
      assert.equal(readFileSync(backup, 'utf8'), content)

      const reset = JSON.parse(readFileSync(path, 'utf8'))
      assert.deepEqual(reset, { version: 1, loops: [] })
      assert.deepEqual(readLoops(path, true), [])
    })
  }

  it('preserves the original corrupt file when the backup copy fails', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const original = '{ not json but valuable'
    writeFileSync(path, original)

    const warnings: string[] = []
    const loops = readLoops(path, true, {
      onWarning: (message) => warnings.push(message),
      now: () => 1234567890,
      copyFile: () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      },
    })
    assert.deepEqual(loops, [])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /backing it up .* failed/)
    assert.match(warnings[0] ?? '', /left untouched/)
    // Original bytes must survive: no empty reset write happened.
    assert.equal(readFileSync(path, 'utf8'), original)
    assert.equal(existsSync(`${path}.bak-1234567890`), false)
  })

  it('warns and leaves an unreadable store untouched instead of overwriting it', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const original = JSON.stringify({ version: 1, loops: [sampleLoop()] })
    writeFileSync(path, original)

    const warnings: string[] = []
    const loops = readLoops(path, true, {
      onWarning: (message) => warnings.push(message),
      readFile: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      },
    })
    assert.deepEqual(loops, [])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /could not be read/)
    assert.match(warnings[0] ?? '', /EACCES/)
    assert.match(warnings[0] ?? '', /untouched/)
    assert.equal(readFileSync(path, 'utf8'), original)
  })
})

describe('explicit store read status', () => {
  it('reports missing and ok stores distinctly', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    assert.deepEqual(readLoopsState(path, true), { status: 'missing', loops: [] })
    assert.equal(writeLoops(path, true, [sampleLoop()]), true)
    const result = readLoopsState(path, true)
    assert.equal(result.status, 'ok')
    assert.deepEqual(
      result.loops.map((loop) => loop.id),
      ['pr-check'],
    )
    assert.deepEqual(readLoopsState(path, false), { status: 'untrusted', loops: [] })
  })

  it('reports corrupt-backed-up when recovery succeeds', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '{ bad json')
    const warnings: string[] = []
    const result = readLoopsState(path, true, {
      onWarning: (message) => warnings.push(message),
      now: () => 777,
    })
    assert.equal(result.status, 'corrupt-backed-up')
    assert.deepEqual(result.loops, [])
    assert.equal(warnings.length, 1)
    assert.equal(existsSync(`${path}.bak-777`), true)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, loops: [] })
  })

  it('reports corrupt-unbacked when backup fails and preserves the original', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const original = '{ corrupt but important'
    writeFileSync(path, original)
    const result = readLoopsState(path, true, {
      copyFile: () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      },
      onWarning: () => {},
    })
    assert.equal(result.status, 'corrupt-unbacked')
    assert.deepEqual(result.loops, [])
    assert.equal(readFileSync(path, 'utf8'), original)
  })

  it('reports corrupt-unbacked without backup or reset when recover is false', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const original = '{ corrupt read-only view'
    writeFileSync(path, original)
    const warnings: string[] = []
    const result = readLoopsState(path, true, {
      recover: false,
      onWarning: (message) => warnings.push(message),
      now: () => 999,
    })
    assert.equal(result.status, 'corrupt-unbacked')
    assert.deepEqual(result.loops, [])
    assert.equal(readFileSync(path, 'utf8'), original, 'read-only read must not reset the file')
    assert.equal(existsSync(`${path}.bak-999`), false, 'read-only read must not create a backup')
    assert.equal(warnings.length, 1)
  })

  it('reports unreadable when the read itself fails without ENOENT', () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const original = JSON.stringify({ version: 1, loops: [sampleLoop()] })
    writeFileSync(path, original)
    const result = readLoopsState(path, true, {
      readFile: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      },
      onWarning: () => {},
    })
    assert.equal(result.status, 'unreadable')
    assert.deepEqual(result.loops, [])
    assert.equal(readFileSync(path, 'utf8'), original)
  })
})
