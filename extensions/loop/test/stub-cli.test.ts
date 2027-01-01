import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { runLoopPrompt } from '../runner.ts'
import type { LoopRecord } from '../state.ts'

const STUB_CLI = `
const fs = require('node:fs')
const args = process.argv.slice(2)
const dash = args.indexOf('--')
const prompt = dash >= 0 && dash + 1 < args.length ? args[dash + 1] : '(no prompt)'
const logPath = process.env.PI_LOOP_STUB_LOG
if (logPath) {
  fs.writeFileSync(logPath, JSON.stringify({
    argv: args,
    child: process.env.PI_LOOP_CHILD,
    cwd: process.cwd(),
  }))
}
const exitCode = Number(process.env.PI_LOOP_STUB_EXIT || '0')
if (exitCode !== 0) {
  process.stderr.write(process.env.PI_LOOP_STUB_STDERR || 'stub failure\\n')
  process.exit(exitCode)
}
const ansi = process.env.PI_LOOP_STUB_ANSI === '1' ? '\\u001b[31m' : ''
const reset = ansi ? '\\u001b[0m' : ''
const sleepMs = Number(process.env.PI_LOOP_STUB_SLEEP_MS || '0')
if (sleepMs > 0) {
  setTimeout(() => {
    process.stdout.write(ansi + 'stub:' + prompt + reset + '\\n')
    process.exit(0)
  }, sleepMs)
} else {
  process.stdout.write(ansi + 'stub:' + prompt + reset + '\\n')
  process.exit(0)
}
`

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function stubPackage(): { root: string; packageDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'pi-loop-stub-'))
  tempDirs.push(root)
  const packageDir = join(root, 'pkg')
  mkdirSync(join(packageDir, 'dist', 'bundle'), { recursive: true })
  writeFileSync(join(packageDir, 'dist', 'bundle', 'cli.js'), STUB_CLI, 'utf8')
  return { root, packageDir }
}

function stubLoop(root: string, overrides: Partial<LoopRecord> = {}): LoopRecord {
  return {
    id: 'stub-check',
    prompt: 'hello loop',
    intervalMs: 60_000,
    model: 'provider-a/model-b',
    cwd: root,
    createdAt: Date.now(),
    nextFireAt: Date.now() + 60_000,
    iterationsRun: 0,
    history: [],
    ...overrides,
  }
}

function stubEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PI_LOOP_PI_BINARY: '',
    PI_LOOP_RUN_TIMEOUT_MS: '',
    PI_LOOP_STUB_EXIT: '0',
    PI_LOOP_STUB_SLEEP_MS: '0',
    PI_LOOP_STUB_ANSI: '0',
    ...extra,
  }
}

interface StubLog {
  argv: string[]
  child: string | undefined
  cwd: string
}

describe('stub-cli real spawn path', () => {
  it('spawns node + fake cli.js, passes ambient args, captures output and cwd', async () => {
    const { root, packageDir } = stubPackage()
    const logPath = join(root, 'log.json')
    const record = await runLoopPrompt(stubLoop(root), {
      env: stubEnv({ PI_LOOP_STUB_LOG: logPath }),
      packageDir,
      isFile: existsSync,
      timeoutMs: 5_000,
    })

    assert.equal(record.status, 'ok')
    assert.equal(record.exitCode, 0)
    assert.equal(record.error, null)
    assert.equal(record.output, 'stub:hello loop')
    assert.ok(record.runId.startsWith('loop-stub-check-'))
    assert.ok(record.durationMs >= 0)

    assert.equal(existsSync(logPath), true)
    const log = JSON.parse(readFileSync(logPath, 'utf8')) as StubLog
    assert.deepEqual(log.argv, [
      '--print',
      '--no-session',
      '--model',
      'provider-a/model-b',
      '--',
      'hello loop',
    ])
    assert.equal(log.argv.includes('--no-extensions'), false)
    assert.equal(log.child, '1')
    assert.equal(resolve(log.cwd).toLowerCase(), resolve(root).toLowerCase())
  })

  it('passes explicit extensions as --no-extensions -e entries', async () => {
    const { root, packageDir } = stubPackage()
    const logPath = join(root, 'log-ext.json')
    const loop = stubLoop(root, {
      prompt: 'with extensions',
      extensions: ['npm:ext-a', './ext-b.ts'],
    })
    const record = await runLoopPrompt(loop, {
      env: stubEnv({ PI_LOOP_STUB_LOG: logPath }),
      packageDir,
      isFile: existsSync,
      timeoutMs: 5_000,
    })
    assert.equal(record.status, 'ok')
    const log = JSON.parse(readFileSync(logPath, 'utf8')) as StubLog
    assert.deepEqual(log.argv, [
      '--print',
      '--no-session',
      '--no-extensions',
      '-e',
      'npm:ext-a',
      '-e',
      './ext-b.ts',
      '--model',
      'provider-a/model-b',
      '--',
      'with extensions',
    ])
  })

  it('captures non-zero exit as failed with stderr', async () => {
    const { root, packageDir } = stubPackage()
    const record = await runLoopPrompt(stubLoop(root), {
      env: stubEnv({ PI_LOOP_STUB_EXIT: '3', PI_LOOP_STUB_STDERR: 'stub failure from cli\n' }),
      packageDir,
      isFile: existsSync,
      timeoutMs: 5_000,
    })
    assert.equal(record.status, 'failed')
    assert.equal(record.exitCode, 3)
    assert.equal(record.error, 'stub failure from cli')
    assert.equal(record.output, '(no output)')
  })

  it('strips ANSI sequences from real child stdout', async () => {
    const { root, packageDir } = stubPackage()
    const record = await runLoopPrompt(stubLoop(root), {
      env: stubEnv({ PI_LOOP_STUB_ANSI: '1' }),
      packageDir,
      isFile: existsSync,
      timeoutMs: 5_000,
    })
    assert.equal(record.status, 'ok')
    assert.equal(record.output, 'stub:hello loop')
    assert.ok(!record.output.includes('\u001b'))
  })

  it('kills a real child on timeout and records timeout', async () => {
    const { root, packageDir } = stubPackage()
    const record = await runLoopPrompt(stubLoop(root), {
      env: stubEnv({ PI_LOOP_STUB_SLEEP_MS: '5000' }),
      packageDir,
      isFile: existsSync,
      timeoutMs: 150,
      killGraceMs: 100,
    })
    assert.equal(record.status, 'timeout')
    assert.match(record.error ?? '', /Timed out/)
    assert.ok(record.durationMs < 3_000, `timeout took too long: ${record.durationMs}ms`)
  })
})
