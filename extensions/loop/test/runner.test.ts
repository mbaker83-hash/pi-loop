import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildChildInvocation,
  buildLoopArgs,
  cleanExcerpt,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_OUTPUT_CAP_BYTES,
  DEFAULT_RUN_TIMEOUT_MS,
  MAX_INLINE_PROMPT_CHARS,
  MAX_TIMER_TIMEOUT_MS,
  type RunnerChild,
  resolvePiCommand,
  resolveTimeoutMs,
  runLoopPrompt,
  type SpawnFn,
  type SpawnOptions,
} from '../runner.ts'
import type { LoopRecord } from '../state.ts'

const NOW = 1_000_000

function baseLoop(overrides: Partial<LoopRecord> = {}): LoopRecord {
  return {
    id: 'pr-check',
    prompt: 'check open PRs',
    intervalMs: 1_800_000,
    model: 'provider-a/model-b',
    cwd: '/tmp/project',
    createdAt: NOW,
    nextFireAt: NOW + 1_800_000,
    iterationsRun: 0,
    history: [],
    ...overrides,
  }
}

class TestChild {
  emitter = new EventEmitter()
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  kills: Array<string | number | undefined> = []
  onKill?: (signal: NodeJS.Signals | number | undefined) => void

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal)
    this.onKill?.(signal)
    return true
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.emitter.on(event, listener)
    return this
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null): void {
    this.emitter.emit('close', code, signal)
  }

  emitError(error: Error): void {
    this.emitter.emit('error', error)
  }
}

interface SpawnCall {
  command: string
  args: string[]
  options: SpawnOptions
}

function fakeSpawnFactory(runner: () => TestChild, calls: SpawnCall[] = []): SpawnFn {
  return (command, args, options) => {
    calls.push({ command, args: [...args], options })
    return runner() as unknown as RunnerChild
  }
}

const fakeEnv = { PI_LOOP_PI_BINARY: 'fake-pi' }

describe('resolvePiCommand', () => {
  it('prefers PI_LOOP_PI_BINARY over the package bundle and execPath', () => {
    const resolved = resolvePiCommand({ PI_LOOP_PI_BINARY: 'custom-pi' }, '/pkg', () => true)
    assert.deepEqual(resolved, { command: 'custom-pi', baseArgs: [] })
  })

  it('uses node + the package cli.js bundle when that file exists', () => {
    const bundle = join('/pkg', 'dist', 'bundle', 'cli.js')
    const resolved = resolvePiCommand({}, '/pkg', (path) => path === bundle)
    assert.deepEqual(resolved, { command: process.execPath, baseArgs: [bundle] })
  })

  it('falls back to process.execPath directly when no bundle exists', () => {
    const resolved = resolvePiCommand({}, '/pkg', () => false)
    assert.deepEqual(resolved, { command: process.execPath, baseArgs: [] })
  })

  it('ignores a blank PI_LOOP_PI_BINARY', () => {
    const resolved = resolvePiCommand({ PI_LOOP_PI_BINARY: '   ' }, '/pkg', () => false)
    assert.deepEqual(resolved, { command: process.execPath, baseArgs: [] })
  })
})

describe('buildChildInvocation', () => {
  it('builds ambient-mode args without --no-extensions', () => {
    const loop = baseLoop({ thinking: 'high' })
    const invocation = buildChildInvocation(loop, {
      env: { PI_LOOP_PI_BINARY: 'fake-pi' },
    })
    assert.equal(invocation.command, 'fake-pi')
    assert.deepEqual(invocation.args, [
      '--print',
      '--no-session',
      '--model',
      'provider-a/model-b',
      '--thinking',
      'high',
      '--',
      'check open PRs',
    ])
    assert.equal(invocation.args.includes('--no-extensions'), false)
    assert.equal(invocation.env.PI_LOOP_CHILD, '1')
    assert.equal(invocation.cwd, loop.cwd)
  })

  it('omits --thinking when the loop has no thinking level', () => {
    const args = buildLoopArgs(baseLoop(), 'hello')
    assert.deepEqual(args, [
      '--print',
      '--no-session',
      '--model',
      'provider-a/model-b',
      '--',
      'hello',
    ])
  })

  it('adds --no-extensions and one -e per entry in explicit extensions mode', () => {
    const loop = baseLoop({ extensions: ['npm:ext-a', './ext-b.ts'] })
    const invocation = buildChildInvocation(loop, { env: fakeEnv })
    assert.deepEqual(invocation.args, [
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
      'check open PRs',
    ])
    const separator = invocation.args.indexOf('--')
    assert.ok(invocation.args.indexOf('--no-extensions') < separator)
    assert.ok(invocation.args.indexOf('-e') < separator)
  })

  it('uses a custom prompt argument when provided (long-prompt @file path)', () => {
    const invocation = buildChildInvocation(baseLoop(), {
      prompt: '@/tmp/prompt.txt',
      env: fakeEnv,
    })
    assert.equal(invocation.args.at(-1), '@/tmp/prompt.txt')
  })

  it('prepends the resolved bundle/base args before the CLI flags', () => {
    const bundle = join('/pkg', 'dist', 'bundle', 'cli.js')
    const invocation = buildChildInvocation(baseLoop(), {
      env: {},
      packageDir: '/pkg',
      isFile: (path) => path === bundle,
    })
    assert.equal(invocation.command, process.execPath)
    assert.equal(invocation.args[0], bundle)
    assert.equal(invocation.args[1], '--print')
  })
})

describe('cleanExcerpt', () => {
  it('strips ANSI/control characters, collapses whitespace, and clips with an ellipsis', () => {
    assert.equal(cleanExcerpt('\u001b[31mred\u001b[0m\u0007 text\r\n', 100), 'red text')
    assert.equal(cleanExcerpt('   ', 100), '')
    const long = cleanExcerpt('x'.repeat(20), 10)
    assert.equal(long.length, 10)
    assert.match(long, /…$/)
  })
})

describe('runLoopPrompt with a fake spawn', () => {
  it('classifies exit 0 as ok and captures stdout/stderr, cwd and env', async () => {
    const child = new TestChild()
    const calls: SpawnCall[] = []
    const spawn = fakeSpawnFactory(() => child, calls)
    const loop = baseLoop()

    let callsRead = 0
    const times = [NOW, NOW + 42_000]
    const promise = runLoopPrompt(loop, {
      spawn,
      env: fakeEnv,
      now: () => times[Math.min(callsRead++, times.length - 1)] ?? NOW,
    })
    child.stdout.emit('data', '5 open PRs\n')
    child.stderr.emit('data', 'warning line\n')
    child.emitClose(0, null)
    const record = await promise

    assert.equal(record.status, 'ok')
    assert.equal(record.exitCode, 0)
    assert.equal(record.error, null)
    assert.equal(record.output, '5 open PRs')
    assert.equal(record.runId, `loop-pr-check-${NOW}`)
    assert.equal(record.startedAt, NOW)
    assert.equal(record.endedAt, NOW + 42_000)
    assert.equal(record.durationMs, 42_000)

    assert.equal(calls.length, 1)
    const call = calls[0]
    assert.ok(call)
    assert.equal(call.command, 'fake-pi')
    assert.deepEqual(call.args, [
      '--print',
      '--no-session',
      '--model',
      'provider-a/model-b',
      '--',
      'check open PRs',
    ])
    assert.equal(call.options.cwd, loop.cwd)
    assert.equal(call.options.windowsHide, true)
    assert.equal(call.options.detached, false)
    assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe'])
    assert.equal(call.options.env.PI_LOOP_CHILD, '1')
  })

  it('classifies non-zero exits as failed with the stderr excerpt', async () => {
    const child = new TestChild()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
    })
    child.stderr.emit('data', '\u001b[31mModel "provider-a/model-b" not found\u001b[0m\n')
    child.emitClose(1, null)
    const record = await promise

    assert.equal(record.status, 'failed')
    assert.equal(record.exitCode, 1)
    assert.match(record.error ?? '', /Model "provider-a\/model-b" not found/)
    assert.equal(record.output, '(no output)')
  })

  it('reports (no output) for empty stdout and strips ANSI from output', async () => {
    const child = new TestChild()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
    })
    child.emitClose(0, null)
    assert.equal((await promise).output, '(no output)')

    const child2 = new TestChild()
    const promise2 = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child2),
      env: fakeEnv,
      now: () => NOW,
    })
    child2.stdout.emit('data', '\u001b[32mall good\u001b[0m\u0007\n')
    child2.emitClose(0, null)
    assert.equal((await promise2).output, 'all good')
  })

  it('clips stdout and stderr excerpts to 500 chars and keeps capture caps bounded', async () => {
    assert.equal(DEFAULT_OUTPUT_CAP_BYTES, 65_536)
    const child = new TestChild()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
    })
    child.stdout.emit('data', 'a'.repeat(70_000))
    child.stderr.emit('data', 'b'.repeat(70_000))
    child.emitClose(1, null)
    const record = await promise
    assert.equal(record.status, 'failed')
    assert.equal(record.output.length, 500)
    assert.match(record.output, /…$/)
    assert.equal(record.error?.length, 500)
    assert.match(record.error ?? '', /…$/)
  })

  it('actually stops capturing at the byte cap before excerpting (truncation marker)', async () => {
    const child = new TestChild()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
      maxStdoutBytes: 16,
      maxStderrBytes: 16,
    })
    child.stdout.emit('data', 'a'.repeat(1000))
    child.stderr.emit('data', 'b'.repeat(1000))
    child.emitClose(1, null)
    const record = await promise
    assert.equal(record.status, 'failed')
    // Without a capture cap the excerpt would be 500 'a's with no marker.
    assert.equal(record.output, `${'a'.repeat(16)}${'…[truncated]'}`)
    assert.equal(record.error, `${'b'.repeat(16)}${'…[truncated]'}`)
  })

  it('handles empty stdout with exit 1 as failed with an exit-code message', async () => {
    const child = new TestChild()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
    })
    child.emitClose(2, null)
    const record = await promise
    assert.equal(record.status, 'failed')
    assert.equal(record.exitCode, 2)
    assert.match(record.error ?? '', /Exited with code 2/)
  })

  it('classifies spawn errors as failed without rejecting', async () => {
    const child = new TestChild()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
    })
    child.emitError(new Error('spawn fake-pi ENOENT'))
    const record = await promise
    assert.equal(record.status, 'failed')
    assert.equal(record.exitCode, null)
    assert.match(record.error ?? '', /ENOENT/)
  })

  it('classifies a synchronous spawn throw as failed', async () => {
    const spawn: SpawnFn = () => {
      throw new Error('spawn exploded')
    }
    const record = await runLoopPrompt(baseLoop(), {
      spawn,
      env: fakeEnv,
      now: () => NOW,
    })
    assert.equal(record.status, 'failed')
    assert.match(record.error ?? '', /spawn exploded/)
  })

  it('kills with SIGTERM on timeout and escalates to SIGKILL, recording timeout', async () => {
    assert.equal(DEFAULT_RUN_TIMEOUT_MS, 15 * 60 * 1000)
    assert.equal(DEFAULT_KILL_GRACE_MS, 5_000)
    const child = new TestChild()
    const kills: Array<string | number | undefined> = []
    child.onKill = (signal) => {
      kills.push(signal)
      if (signal === 'SIGKILL') child.emitClose(null, 'SIGKILL')
    }
    const record = await runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
      timeoutMs: 25,
      killGraceMs: 10,
    })
    assert.equal(record.status, 'timeout')
    assert.equal(record.exitCode, null)
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL'])
    assert.match(record.error ?? '', /Timed out/)
  })

  it('honours PI_LOOP_RUN_TIMEOUT_MS from the environment', async () => {
    const child = new TestChild()
    child.onKill = (signal) => {
      if (signal === 'SIGKILL') child.emitClose(null, 'SIGKILL')
    }
    const record = await runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: { ...fakeEnv, PI_LOOP_RUN_TIMEOUT_MS: '25' },
      now: () => NOW,
      killGraceMs: 10,
    })
    assert.equal(record.status, 'timeout')
    assert.match(record.error ?? '', /Timed out/)
  })

  it('kills and records cancelled when the abort signal fires', async () => {
    const child = new TestChild()
    const kills: Array<string | number | undefined> = []
    child.onKill = (signal) => {
      kills.push(signal)
      if (signal === 'SIGTERM') child.emitClose(null, 'SIGTERM')
    }
    const controller = new AbortController()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
      signal: controller.signal,
    })
    controller.abort()
    const record = await promise
    assert.equal(record.status, 'cancelled')
    assert.equal(record.exitCode, null)
    assert.equal(record.error, 'Cancelled.')
    assert.deepEqual(kills, ['SIGTERM'])
  })

  it('does not spawn when the abort signal is already aborted', async () => {
    let spawnCalls = 0
    const controller = new AbortController()
    controller.abort()
    const record = await runLoopPrompt(baseLoop(), {
      spawn: () => {
        spawnCalls += 1
        return new TestChild() as unknown as RunnerChild
      },
      env: fakeEnv,
      now: () => NOW,
      signal: controller.signal,
    })
    assert.equal(spawnCalls, 0)
    assert.equal(record.status, 'cancelled')
  })

  it('passes a long prompt via an @temp-file and deletes it after the run', async () => {
    assert.equal(MAX_INLINE_PROMPT_CHARS, 16_000)
    const longPrompt = `start ${'x'.repeat(16_001)}`
    const child = new TestChild()
    let promptArg = ''
    let capturedPath = ''
    let fileExistedDuringRun = false
    let fileContent = ''
    const spawn: SpawnFn = (_command, args, _options) => {
      promptArg = args.at(-1) ?? ''
      capturedPath = promptArg.startsWith('@') ? promptArg.slice(1) : ''
      fileExistedDuringRun = capturedPath.length > 0 && existsSync(capturedPath)
      if (fileExistedDuringRun) fileContent = readFileSync(capturedPath, 'utf8')
      return child as unknown as RunnerChild
    }
    const promise = runLoopPrompt(baseLoop({ prompt: longPrompt }), {
      spawn,
      env: fakeEnv,
      now: () => NOW,
    })
    child.emitClose(0, null)
    const record = await promise
    assert.equal(record.status, 'ok')
    assert.ok(promptArg.startsWith('@'), `expected @path prompt arg, got ${promptArg.slice(0, 20)}`)
    assert.equal(fileExistedDuringRun, true)
    assert.equal(fileContent, longPrompt)
    assert.equal(existsSync(capturedPath), false)
  })

  it('keeps prompts at or below 16,000 chars inline', async () => {
    const prompt = 'y'.repeat(16_000)
    const child = new TestChild()
    const calls: SpawnCall[] = []
    const promise = runLoopPrompt(baseLoop({ prompt }), {
      spawn: fakeSpawnFactory(() => child, calls),
      env: fakeEnv,
      now: () => NOW,
    })
    child.emitClose(0, null)
    await promise
    assert.equal(calls[0]?.args.at(-1), prompt)
  })

  it('routes an @-leading prompt through a temp file instead of bare @file argv', async () => {
    const prompt = '@team check status'
    const child = new TestChild()
    let promptArg = ''
    let capturedPath = ''
    let fileContent = ''
    const spawn: SpawnFn = (_command, args, _options) => {
      promptArg = args.at(-1) ?? ''
      capturedPath = promptArg.startsWith('@') ? promptArg.slice(1) : ''
      if (capturedPath.length > 0 && existsSync(capturedPath)) {
        fileContent = readFileSync(capturedPath, 'utf8')
      }
      return child as unknown as RunnerChild
    }
    const promise = runLoopPrompt(baseLoop({ prompt }), {
      spawn,
      env: fakeEnv,
      now: () => NOW,
    })
    child.emitClose(0, null)
    const record = await promise
    assert.equal(record.status, 'ok')
    assert.equal(promptArg, `@${capturedPath}`)
    assert.notEqual(promptArg, prompt)
    assert.equal(fileContent, prompt)
    assert.equal(existsSync(capturedPath), false)
  })
})

describe('timeout limit validation', () => {
  it('rejects timeout values above the signed 32-bit timer limit and falls back', () => {
    assert.equal(MAX_TIMER_TIMEOUT_MS, 2_147_483_647)
    // Node would silently clamp this to 1 ms, timing out long runs immediately.
    assert.equal(resolveTimeoutMs({ PI_LOOP_RUN_TIMEOUT_MS: '2592000000' }), DEFAULT_RUN_TIMEOUT_MS)
    assert.equal(
      resolveTimeoutMs({ PI_LOOP_RUN_TIMEOUT_MS: String(MAX_TIMER_TIMEOUT_MS + 1) }),
      DEFAULT_RUN_TIMEOUT_MS,
    )
    assert.equal(resolveTimeoutMs({}, MAX_TIMER_TIMEOUT_MS + 1), DEFAULT_RUN_TIMEOUT_MS)
    // Valid values are kept (env, explicit override, exact boundary).
    assert.equal(resolveTimeoutMs({ PI_LOOP_RUN_TIMEOUT_MS: '30000' }), 30_000)
    assert.equal(resolveTimeoutMs({}, 25), 25)
    assert.equal(resolveTimeoutMs({}, MAX_TIMER_TIMEOUT_MS), MAX_TIMER_TIMEOUT_MS)
    assert.equal(resolveTimeoutMs({ PI_LOOP_RUN_TIMEOUT_MS: 'nope' }), DEFAULT_RUN_TIMEOUT_MS)
  })

  it('does not time out a child early when the configured timeout exceeds the timer limit', async () => {
    const child = new TestChild()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: { ...fakeEnv, PI_LOOP_RUN_TIMEOUT_MS: '2592000000' },
      now: () => NOW,
    })
    child.emitClose(0, null)
    const record = await promise
    assert.equal(record.status, 'ok')
  })
})

describe('terminal fallback after SIGKILL and temp prompt handling', () => {
  it('resolves as timeout when a child never emits close even after SIGKILL', async () => {
    const child = new TestChild()
    const kills: Array<string | number | undefined> = []
    child.onKill = (signal) => {
      kills.push(signal)
      // Simulate a stuck child that ignores both signals and never emits close.
    }
    const started = Date.now()
    const record = await runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
      timeoutMs: 15,
      killGraceMs: 10,
    })
    assert.equal(record.status, 'timeout')
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL'])
    assert.ok(Date.now() - started < 500, 'fallback must settle promptly')
  })

  it('resolves as cancelled when an aborted child never emits close', async () => {
    const child = new TestChild()
    const kills: Array<string | number | undefined> = []
    child.onKill = (signal) => {
      kills.push(signal)
    }
    const controller = new AbortController()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
      signal: controller.signal,
      killGraceMs: 10,
    })
    controller.abort()
    const record = await promise
    assert.equal(record.status, 'cancelled')
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL'])
  })

  it('creates temp prompt files with owner-only permissions on POSIX', async () => {
    if (process.platform === 'win32') return
    const longPrompt = `start ${'x'.repeat(16_001)}`
    const child = new TestChild()
    let mode = 0
    const spawn: SpawnFn = (_command, args) => {
      const arg = args.at(-1) ?? ''
      if (arg.startsWith('@')) mode = statSync(arg.slice(1)).mode & 0o777
      return child as unknown as RunnerChild
    }
    const promise = runLoopPrompt(baseLoop({ prompt: longPrompt }), {
      spawn,
      env: fakeEnv,
      now: () => NOW,
    })
    child.emitClose(0, null)
    const record = await promise
    assert.equal(record.status, 'ok')
    assert.equal(mode, 0o600)
  })

  it('cleans the temp prompt file when spawn throws synchronously', async () => {
    const longPrompt = `start ${'x'.repeat(16_001)}`
    let capturedPath = ''
    const spawn: SpawnFn = (_command, args) => {
      const arg = args.at(-1) ?? ''
      if (arg.startsWith('@')) capturedPath = arg.slice(1)
      throw new Error('spawn failed')
    }
    const record = await runLoopPrompt(baseLoop({ prompt: longPrompt }), {
      spawn,
      env: fakeEnv,
      now: () => NOW,
    })
    assert.equal(record.status, 'failed')
    assert.ok(capturedPath.length > 0)
    assert.equal(existsSync(capturedPath), false)
  })

  it('cleans the temp prompt file as soon as a run is aborted', async () => {
    const longPrompt = `start ${'x'.repeat(16_001)}`
    const child = new TestChild()
    let capturedPath = ''
    const spawn: SpawnFn = (_command, args) => {
      const arg = args.at(-1) ?? ''
      if (arg.startsWith('@')) capturedPath = arg.slice(1)
      return child as unknown as RunnerChild
    }
    const controller = new AbortController()
    const promise = runLoopPrompt(baseLoop({ prompt: longPrompt }), {
      spawn,
      env: fakeEnv,
      now: () => NOW,
      signal: controller.signal,
      killGraceMs: 10,
    })
    assert.equal(existsSync(capturedPath), true)
    controller.abort()
    // Cleanup happens on abort itself, before any close/fallback settle.
    assert.equal(existsSync(capturedPath), false)
    const record = await promise
    assert.equal(record.status, 'cancelled')
  })

  it('abort clears the timeout and never double-triggers kill escalation', async () => {
    const child = new TestChild()
    const kills: Array<string | number | undefined> = []
    child.onKill = (signal) => {
      kills.push(signal)
      // Ignore both signals and never emit close: settle only via fallback.
    }
    const controller = new AbortController()
    const promise = runLoopPrompt(baseLoop(), {
      spawn: fakeSpawnFactory(() => child),
      env: fakeEnv,
      now: () => NOW,
      signal: controller.signal,
      timeoutMs: 120,
      killGraceMs: 30,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const abortedAt = Date.now()
    controller.abort()
    const record = await promise
    const elapsed = Date.now() - abortedAt

    assert.equal(record.status, 'cancelled')
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL'], 'escalation must be idempotent')
    // With a cleared timeout the run settles within one SIGKILL grace + fallback,
    // comfortably inside the default shutdown bound; a restarted escalation would
    // have waited for the original timeout plus a second grace (~2x longer).
    assert.ok(elapsed < 110, `settlement took too long after abort: ${elapsed}ms`)
  })
})
