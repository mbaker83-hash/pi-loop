/**
 * Background run runner: Pi CLI resolution, child invocation construction,
 * and spawning/capturing/timeout/kill/classification for one loop prompt.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPackageDir } from '@earendil-works/pi-coding-agent'
import { replaceControlCharacters, stripTerminalSequences } from '@earendil-works/pi-tui'
import { type LoopRecord, makeRunId, type RunRecord, type RunStatus } from './state.ts'

export const DEFAULT_RUN_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_KILL_GRACE_MS = 5_000
export const DEFAULT_OUTPUT_CAP_BYTES = 64 * 1024
export const MAX_INLINE_PROMPT_CHARS = 16_000
export const OUTPUT_EXCERPT_CHARS = 500
export const ERROR_EXCERPT_CHARS = 500
export const TRUNCATED_MARKER = '…[truncated]'
/** Node's setTimeout clamps delays above the signed 32-bit timer limit to 1 ms. */
export const MAX_TIMER_TIMEOUT_MS = 2_147_483_647

/** How long a loop prompt may inline in argv before switching to `@temp-file`. */
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => RunnerChild

/**
 * Pi's CLI treats any positional argument after `--` that starts with `@` as a
 * file reference, so prompts must go through the temp-file route when they are
 * too long or start with `@`.
 */
export function shouldUsePromptFile(prompt: string): boolean {
  return prompt.length > MAX_INLINE_PROMPT_CHARS || prompt.startsWith('@')
}

export interface SpawnOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  stdio: ['ignore', 'pipe', 'pipe']
  windowsHide: boolean
  detached: boolean
}

export interface RunnerStream {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface RunnerChild {
  stdout: RunnerStream | null
  stderr: RunnerStream | null
  kill(signal?: NodeJS.Signals | number): boolean
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, args, options) as unknown as RunnerChild

export interface ResolvedPiCommand {
  command: string
  baseArgs: string[]
}

/**
 * Resolves how to launch the Pi CLI for a background child:
 * 1. `PI_LOOP_PI_BINARY` when set (path or command name);
 * 2. `node` + `<packageDir>/dist/bundle/cli.js` when that bundle exists;
 * 3. `process.execPath` directly (compiled-binary Pi host).
 */
export function resolvePiCommand(
  env: NodeJS.ProcessEnv = process.env,
  packageDir: string = getPackageDir(),
  isFile: (path: string) => boolean = existsSync,
): ResolvedPiCommand {
  const binary = env.PI_LOOP_PI_BINARY?.trim()
  if (binary) return { command: binary, baseArgs: [] }
  const bundle = join(packageDir, 'dist', 'bundle', 'cli.js')
  if (isFile(bundle)) return { command: process.execPath, baseArgs: [bundle] }
  return { command: process.execPath, baseArgs: [] }
}

/**
 * Builds the Pi CLI flag arguments for a run:
 * ambient: `--print --no-session --model <model> [--thinking <level>] -- <prompt>`
 * explicit extensions: adds `--no-extensions -e <entry>` per item before `--`.
 * Ambient mode never passes `--no-extensions` so provider extensions load.
 */
export function buildLoopArgs(loop: LoopRecord, prompt: string): string[] {
  const args: string[] = ['--print', '--no-session']
  if (loop.extensions && loop.extensions.length > 0) {
    args.push('--no-extensions')
    for (const entry of loop.extensions) args.push('-e', entry)
  }
  args.push('--model', loop.model)
  if (loop.thinking) args.push('--thinking', loop.thinking)
  args.push('--', prompt)
  return args
}

export interface BuildInvocationOptions {
  /** Prompt argument to pass (defaults to `loop.prompt`; may be `@temp-file`). */
  prompt?: string
  env?: NodeJS.ProcessEnv
  packageDir?: string
  isFile?: (path: string) => boolean
}

export interface ChildInvocation {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  cwd: string
}

export function buildChildInvocation(
  loop: LoopRecord,
  options: BuildInvocationOptions = {},
): ChildInvocation {
  const env = options.env ?? process.env
  const resolved = resolvePiCommand(
    env,
    options.packageDir ?? getPackageDir(),
    options.isFile ?? existsSync,
  )
  const prompt = options.prompt ?? loop.prompt
  return {
    command: resolved.command,
    args: [...resolved.baseArgs, ...buildLoopArgs(loop, prompt)],
    env: { ...env, PI_LOOP_CHILD: '1' },
    cwd: loop.cwd,
  }
}

/** Strips ANSI/control characters, collapses spaces, trims, and clips to `max` chars. */
export function cleanExcerpt(text: string, max: number): string {
  const clean = replaceControlCharacters(stripTerminalSequences(text)).replace(/ +/g, ' ').trim()
  if (!clean) return ''
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1))}…`
}

function cappedBuffer(limit: number) {
  const chunks: Buffer[] = []
  let total = 0
  let truncated = false
  return {
    push(chunk: Buffer | string): void {
      if (truncated) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      const remaining = limit - total
      if (buffer.length > remaining) {
        if (remaining > 0) chunks.push(buffer.subarray(0, remaining))
        total = limit
        truncated = true
        return
      }
      chunks.push(buffer)
      total += buffer.length
    },
    text(): string {
      return Buffer.concat(chunks).toString('utf8') + (truncated ? TRUNCATED_MARKER : '')
    },
  }
}

function boundedTimerMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), MAX_TIMER_TIMEOUT_MS)
}

/**
 * Resolves the run timeout: explicit `override`, then `PI_LOOP_RUN_TIMEOUT_MS`,
 * then the 15-minute default. Values above Node's signed 32-bit timer limit
 * (which setTimeout would silently clamp to 1 ms) are rejected.
 */
export function resolveTimeoutMs(env: NodeJS.ProcessEnv = process.env, override?: number): number {
  if (
    override !== undefined &&
    Number.isFinite(override) &&
    override > 0 &&
    override <= MAX_TIMER_TIMEOUT_MS
  ) {
    return Math.floor(override)
  }
  const raw = env.PI_LOOP_RUN_TIMEOUT_MS?.trim()
  if (raw && /^\d+$/.test(raw)) {
    const value = Number(raw)
    if (Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_TIMEOUT_MS) return value
  }
  return DEFAULT_RUN_TIMEOUT_MS
}

export interface RunLoopDeps {
  now?: () => number
  spawn?: SpawnFn
  timeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  killGraceMs?: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  packageDir?: string
  isFile?: (path: string) => boolean
}

function cancelledRecord(loop: LoopRecord, startedAt: number): RunRecord {
  return {
    runId: makeRunId(loop.id, startedAt),
    startedAt,
    endedAt: startedAt,
    durationMs: 0,
    status: 'cancelled',
    exitCode: null,
    error: 'Cancelled.',
    output: '(no output)',
  }
}

/**
 * Runs one loop prompt in a background headless Pi child and resolves with a
 * classified `RunRecord`. Never rejects: spawn errors and timeouts become
 * `failed` / `timeout` / `cancelled` records.
 */
export async function runLoopPrompt(loop: LoopRecord, deps: RunLoopDeps = {}): Promise<RunRecord> {
  const now = deps.now ?? Date.now
  const env = deps.env ?? process.env
  const spawn = deps.spawn ?? defaultSpawn
  const timeoutMs = resolveTimeoutMs(env, deps.timeoutMs)
  const maxStdoutBytes = deps.maxStdoutBytes ?? DEFAULT_OUTPUT_CAP_BYTES
  const maxStderrBytes = deps.maxStderrBytes ?? DEFAULT_OUTPUT_CAP_BYTES
  const killGraceMs = boundedTimerMs(deps.killGraceMs, DEFAULT_KILL_GRACE_MS)
  const startedAt = now()

  if (deps.signal?.aborted) return cancelledRecord(loop, startedAt)

  const stdout = cappedBuffer(maxStdoutBytes)
  const stderr = cappedBuffer(maxStderrBytes)
  let tempPromptPath: string | undefined
  let child: RunnerChild
  try {
    let promptArg = loop.prompt
    if (shouldUsePromptFile(loop.prompt)) {
      tempPromptPath = join(
        tmpdir(),
        `pi-loop-prompt-${process.pid}-${startedAt}-${randomUUID()}.txt`,
      )
      writeFileSync(tempPromptPath, loop.prompt, { encoding: 'utf8', mode: 0o600 })
      promptArg = `@${tempPromptPath}`
    }

    const invocation = buildChildInvocation(loop, {
      prompt: promptArg,
      env,
      ...(deps.packageDir !== undefined ? { packageDir: deps.packageDir } : {}),
      ...(deps.isFile !== undefined ? { isFile: deps.isFile } : {}),
    })

    child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: false,
    })
  } catch (error) {
    cleanupTempPrompt(tempPromptPath)
    const endedAt = now()
    const message = error instanceof Error ? error.message : String(error)
    return {
      runId: makeRunId(loop.id, startedAt),
      startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - startedAt),
      status: 'failed',
      exitCode: null,
      error: cleanExcerpt(message, ERROR_EXCERPT_CHARS) || 'Failed to spawn Pi child.',
      output: '(no output)',
    }
  }

  return new Promise<RunRecord>((resolve) => {
    let settled = false
    let timedOut = false
    let cancelled = false
    let spawnError: Error | undefined
    let timeoutTimer: NodeJS.Timeout | undefined
    let graceTimer: NodeJS.Timeout | undefined
    let settleTimer: NodeJS.Timeout | undefined
    let escalationStarted = false
    let code: number | null = null
    let signal: NodeJS.Signals | null = null

    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
      if (settleTimer) clearTimeout(settleTimer)
      timeoutTimer = undefined
      graceTimer = undefined
      settleTimer = undefined
    }

    // Idempotent: abort and timeout share one escalation; the timeout timer is
    // cleared here so it cannot restart SIGTERM/SIGKILL escalation later.
    const killWithEscalation = () => {
      if (escalationStarted) return
      escalationStarted = true
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // child already gone
      }
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        try {
          child.kill('SIGKILL')
        } catch {
          // child already gone
        }
        if (settled) return
        // Terminal fallback: a child that never emits `close` after SIGKILL
        // must not leave this promise pending forever.
        settleTimer = setTimeout(() => {
          settleTimer = undefined
          if (!settled) settle()
        }, killGraceMs)
      }, killGraceMs)
    }

    const onAbort = () => {
      if (settled || cancelled || timedOut) return
      cancelled = true
      // Remove the prompt file as soon as the run is aborted; the child is
      // being killed and must not depend on it surviving teardown.
      cleanupTempPrompt(tempPromptPath)
      killWithEscalation()
    }

    const settle = () => {
      if (settled) return
      settled = true
      clearTimers()
      if (deps.signal) deps.signal.removeEventListener('abort', onAbort)
      cleanupTempPrompt(tempPromptPath)

      const endedAt = now()
      const durationMs = Math.max(0, endedAt - startedAt)
      const stdoutText = stdout.text()
      const stderrText = stderr.text()
      const output = cleanExcerpt(stdoutText, OUTPUT_EXCERPT_CHARS) || '(no output)'
      const stderrExcerpt = cleanExcerpt(stderrText, ERROR_EXCERPT_CHARS)

      let status: RunStatus
      let error: string | null = null
      if (cancelled) {
        status = 'cancelled'
        error = 'Cancelled.'
      } else if (timedOut) {
        status = 'timeout'
        error = `Timed out after ${Math.max(0, Math.round(timeoutMs / 1000))}s.`
      } else if (spawnError) {
        status = 'failed'
        error = cleanExcerpt(spawnError.message, ERROR_EXCERPT_CHARS) || 'Failed to spawn Pi child.'
      } else if (code === 0 && signal === null) {
        status = 'ok'
      } else {
        status = 'failed'
        error =
          stderrExcerpt ||
          (code !== null
            ? `Exited with code ${code}.`
            : signal !== null
              ? `Terminated by signal ${signal}.`
              : 'Exited without a status code.')
      }

      resolve({
        runId: makeRunId(loop.id, startedAt),
        startedAt,
        endedAt,
        durationMs,
        status,
        exitCode: code,
        error,
        output,
      })
    }

    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.stdout?.on('data', (chunk: Buffer | string) => stdout.push(chunk))
    child.stderr?.on('data', (chunk: Buffer | string) => stderr.push(chunk))
    child.on('error', (error: Error) => {
      spawnError = error
      settle()
    })
    child.on('close', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
      code = exitCode
      signal = exitSignal
      settle()
    })

    timeoutTimer = setTimeout(() => {
      if (settled || timedOut) return
      timedOut = true
      killWithEscalation()
    }, timeoutMs)

    if (deps.signal) {
      if (deps.signal.aborted) onAbort()
      else deps.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function cleanupTempPrompt(path: string | undefined): void {
  if (!path) return
  try {
    rmSync(path, { force: true })
  } catch {
    // best-effort cleanup
  }
}
