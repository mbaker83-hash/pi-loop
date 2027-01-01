import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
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
import { after, before, describe, it } from 'node:test'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import loopExtension, { type LoopExtensionDeps } from '../index.ts'
import { leaseFilePath, readLease } from '../lease.ts'
import type { RunnerChild, SpawnFn } from '../runner.ts'
import type { LoopRecord, RunRecord } from '../state.ts'
import { loopsFilePath, writeLoops } from '../store.ts'
import { isProjectAuthorized, TRUST_FILENAME } from '../trust.ts'

const tempDirs: string[] = []
let agentDir = ''
let previousAgentDir: string | undefined

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-loop-reg-'))
  tempDirs.push(dir)
  return dir
}

before(() => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR
  agentDir = tempDir()
  process.env.PI_CODING_AGENT_DIR = agentDir
})

after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  delete process.env.PI_LOOP_PI_BINARY
})

type CompletionItem = { value: string; label: string }

interface FakeCommand {
  name: string
  description?: string
  getArgumentCompletions?: (prefix: string) => CompletionItem[] | null
  handler: (args: string, ctx: ExtensionContext) => Promise<void>
}

interface FakeTool {
  name: string
  label?: string
  description: string
  promptGuidelines?: string[]
  parameters?: unknown
  defaultActive?: boolean
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) => Promise<{
    content: Array<{ type: string; text: string }>
    details?: unknown
    isError?: boolean
  }>
}

interface Entry {
  type: string
  data: unknown
}

interface SentMessage {
  message: { customType: string; content: string; display: boolean; details: unknown }
  options: { deliverAs?: string; triggerTurn?: boolean }
}

interface WidgetRecord {
  key: string
  content: unknown
}

function setup(deps: LoopExtensionDeps = {}) {
  const commands: FakeCommand[] = []
  const tools: FakeTool[] = []
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>()
  const entries: Entry[] = []
  const messages: SentMessage[] = []

  const fakePi = {
    on: (event: string, handler: (eventData: unknown, ctx: ExtensionContext) => unknown) => {
      handlers.set(event, handler)
      return () => {}
    },
    registerCommand: (name: string, options: Record<string, unknown>) => {
      commands.push({ name, ...options } as unknown as FakeCommand)
    },
    registerTool: (definition: FakeTool) => {
      tools.push(definition)
    },
    appendEntry: (type: string, data: unknown) => {
      entries.push({ type, data })
    },
    sendMessage: (message: SentMessage['message'], options: SentMessage['options']) => {
      messages.push({ message, options })
    },
  } as unknown as ExtensionAPI

  loopExtension(fakePi, deps)
  return { commands, tools, handlers, entries, messages }
}

/** Fake runner child used for deterministic driver tests (no real process). */
class FakeChild {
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

  emitStdout(text: string): void {
    this.stdout.emit('data', text)
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null): void {
    this.emitter.emit('close', code, signal)
  }
}

function fakeChildSpawn(spawned: FakeChild[]): SpawnFn {
  return (_command, _args, _options) => {
    const child = new FakeChild()
    spawned.push(child)
    return child as unknown as RunnerChild
  }
}

function createClock(start = 1_800_000_000_000) {
  let current = start
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    },
    set: (value: number) => {
      current = value
    },
  }
}

interface CtxOptions {
  trusted?: boolean
  hasUI?: boolean
  mode?: 'tui' | 'rpc' | 'json' | 'print'
  model?: { provider: string; id: string } | null
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  confirm?: boolean
}

function makeCtx(dir: string, options: CtxOptions = {}) {
  const notifications: Array<{ message: string; level?: string }> = []
  const widgets: WidgetRecord[] = []
  const ctx = {
    cwd: dir,
    mode: options.mode ?? 'tui',
    hasUI: options.hasUI ?? true,
    isProjectTrusted: () => options.trusted ?? true,
    model:
      options.model === null
        ? undefined
        : (options.model ?? { provider: 'provider-a', id: 'model-b' }),
    thinkingLevel: options.thinkingLevel,
    ui: {
      notify: (message: string, level?: string) => {
        notifications.push({ message, level })
      },
      setWidget: (key: string, content: unknown) => {
        widgets.push({ key, content })
      },
      confirm: async () => options.confirm ?? true,
    },
  }
  return { ctx: ctx as unknown as ExtensionContext, notifications, widgets }
}

function renderWidget(widgets: WidgetRecord[], width = 80): string[] | undefined {
  for (let index = widgets.length - 1; index >= 0; index--) {
    const record = widgets[index]
    if (record?.key !== 'loop') continue
    if (record.content === undefined) return undefined
    if (typeof record.content === 'function') {
      const component = (record.content as () => { render: (w: number) => string[] })()
      return component.render(width)
    }
    return record.content as string[]
  }
  return undefined
}

function lastNotification(notifications: Array<{ message: string; level?: string }>) {
  return notifications[notifications.length - 1]
}

async function startSession(
  handlers: Map<string, (event: unknown, ctx: ExtensionContext) => unknown>,
  ctx: ExtensionContext,
): Promise<void> {
  await handlers.get('session_start')?.({ type: 'session_start' }, ctx)
}

async function shutdown(
  handlers: Map<string, (event: unknown, ctx: ExtensionContext) => unknown>,
  ctx: ExtensionContext,
): Promise<void> {
  await handlers.get('session_shutdown')?.({ type: 'session_shutdown' }, ctx)
}

function firstCommand(commands: FakeCommand[]): FakeCommand {
  const command = commands[0]
  assert.ok(command, 'expected the /loop command to be registered')
  return command
}

function findTool(tools: FakeTool[], name: string): FakeTool {
  const tool = tools.find((candidate) => candidate.name === name)
  assert.ok(tool, `expected tool ${name} to be registered`)
  return tool
}

function readStore(dir: string): { version: number; loops: LoopRecord[] } {
  return JSON.parse(readFileSync(loopsFilePath(dir), 'utf8'))
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('extension registration', () => {
  it('registers /loop, four active tools, and session handlers', () => {
    const { commands, tools, handlers } = setup()
    assert.equal(commands.length, 1)
    assert.equal(commands[0]?.name, 'loop')
    assert.ok((commands[0]?.description ?? '').length > 10)
    assert.equal(typeof commands[0]?.getArgumentCompletions, 'function')

    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['loop_create', 'loop_list', 'loop_cancel', 'loop_history'],
    )
    for (const tool of tools) {
      assert.ok(tool.description.length > 30, `${tool.name} needs a good description`)
      assert.ok(tool.description !== 'undefined')
      assert.ok((tool.promptGuidelines?.length ?? 0) > 0, `${tool.name} needs promptGuidelines`)
      assert.notEqual(tool.defaultActive, false, `${tool.name} must be registered active`)
      assert.ok(tool.parameters !== undefined)
    }
    const create = tools.find((tool) => tool.name === 'loop_create')
    assert.ok(create?.promptGuidelines?.join(' ').includes('loop_create'))
    assert.ok(create?.description.includes('recurring loop'))
    assert.equal(create?.label, 'Loop Create')

    assert.ok(handlers.has('session_start'))
    assert.ok(handlers.has('session_shutdown'))
  })

  it('registers nothing when PI_LOOP_CHILD=1', () => {
    const previous = process.env.PI_LOOP_CHILD
    process.env.PI_LOOP_CHILD = '1'
    try {
      const calls: string[] = []
      const fakePi = {
        on: () => {
          calls.push('on')
        },
        registerCommand: () => {
          calls.push('registerCommand')
        },
        registerTool: () => {
          calls.push('registerTool')
        },
        appendEntry: () => calls.push('appendEntry'),
        sendMessage: () => calls.push('sendMessage'),
      } as unknown as ExtensionAPI
      loopExtension(fakePi)
      assert.deepEqual(calls, [])
    } finally {
      if (previous === undefined) delete process.env.PI_LOOP_CHILD
      else process.env.PI_LOOP_CHILD = previous
    }
  })
})

describe('/loop add and persistence', () => {
  it('creates a persisted loop with captured defaults, bounds and extensions, and shows the widget', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup()
    const { ctx, notifications, widgets } = makeCtx(dir, { thinkingLevel: 'high' })
    await startSession(handlers, ctx)
    await firstCommand(commands).handler(
      'add 30m --name pr-check --iterations 2 --extensions npm:ext-a Check open PRs',
      ctx,
    )

    const notice = lastNotification(notifications)
    assert.equal(notice?.level, 'info')
    assert.match(notice?.message ?? '', /Loop "pr-check" created — every 30m/)
    assert.match(notice?.message ?? '', /model provider-a\/model-b/)
    assert.match(notice?.message ?? '', /stops after 2 run\(s\)/)
    assert.match(notice?.message ?? '', /--extensions/)

    const store = readStore(dir)
    assert.equal(store.version, 1)
    assert.equal(store.loops.length, 1)
    const loop = store.loops[0]
    assert.ok(loop)
    assert.equal(loop.id, 'pr-check')
    assert.equal(loop.prompt, 'Check open PRs')
    assert.equal(loop.intervalMs, 1_800_000)
    assert.equal(loop.model, 'provider-a/model-b')
    assert.equal(loop.thinking, 'high')
    assert.deepEqual(loop.extensions, ['npm:ext-a'])
    assert.equal(loop.maxIterations, 2)
    assert.equal(loop.cwd, dir)
    assert.equal(loop.nextFireAt, loop.createdAt + 1_800_000)

    const rendered = renderWidget(widgets)
    assert.ok(rendered && rendered.length > 0)
    assert.match(rendered.join('\n'), /┌─ loops /)
    assert.match(rendered.join('\n'), /#pr-check every 30m · next/)

    await shutdown(handlers, ctx)
  })

  it('rejects invalid and duplicate creations without touching the store', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup()
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)

    await firstCommand(commands).handler('add 59s --name too-fast do work', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /Invalid interval "59s"/)
    assert.equal(lastNotification(notifications)?.level, 'warning')
    assert.equal(existsSync(loopsFilePath(dir)), false)

    await firstCommand(commands).handler('add 30m --name pr-check first', ctx)
    await firstCommand(commands).handler('add 30m --name pr-check second', ctx)
    assert.match(
      lastNotification(notifications)?.message ?? '',
      /Loop not created: Loop "pr-check" already exists/,
    )
    assert.equal(readStore(dir).loops.length, 1)

    await shutdown(handlers, ctx)
  })

  it('works in-memory without persistence in an untrusted project', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup()
    const { ctx, notifications, widgets } = makeCtx(dir, { trusted: false })
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m do work', ctx)

    assert.equal(existsSync(loopsFilePath(dir)), false)
    assert.ok(
      notifications.some((item) => item.level === 'warning' && /not trusted/i.test(item.message)),
    )
    await firstCommand(commands).handler('list', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /#loop-1 — every 30m/)
    assert.ok(renderWidget(widgets))
    await shutdown(handlers, ctx)
  })
})

describe('tools reuse the creation path and manage loops', () => {
  it('loop_create creates a loop visible to loop_list, loop_history and loop_cancel', async () => {
    const dir = tempDir()
    const { tools, handlers } = setup()
    const { ctx, widgets } = makeCtx(dir)
    await startSession(handlers, ctx)
    const byName = (name: string) => findTool(tools, name)

    const create = await byName('loop_create').execute(
      'call-1',
      {
        interval: '1h',
        prompt: 'nightly task',
        name: 'Nightly Task',
        model: 'provider-x/model-y',
        thinking: 'low',
        maxIterations: 2,
        stopAt: '+24h',
      },
      undefined,
      undefined,
      ctx,
    )
    assert.ok(!create.isError)
    const details = create.details as Record<string, unknown>
    assert.equal(details.id, 'nightly-task')
    assert.equal(details.intervalMs, 3_600_000)
    assert.equal(details.model, 'provider-x/model-y')
    assert.equal(details.thinking, 'low')
    assert.deepEqual(details.extensions, [])
    assert.equal(details.maxIterations, 2)
    assert.equal(typeof details.nextFireAt, 'number')
    assert.equal(typeof details.stopAt, 'number')
    assert.match(create.content[0]?.text ?? '', /Loop "nightly-task" created/)

    const store = readStore(dir)
    assert.equal(store.loops.length, 1)
    assert.equal(store.loops[0]?.model, 'provider-x/model-y')
    assert.equal(store.loops[0]?.stopAt, details.stopAt)
    assert.ok(renderWidget(widgets))

    const list = await byName('loop_list').execute('call-2', {}, undefined, undefined, ctx)
    assert.match(list.content[0]?.text ?? '', /#nightly-task — every 1h/)
    assert.match(list.content[0]?.text ?? '', /model provider-x\/model-y/)
    const listDetails = list.details as Array<Record<string, unknown>>
    assert.equal(listDetails.length, 1)
    assert.equal(listDetails[0]?.id, 'nightly-task')
    assert.equal(listDetails[0]?.running, false)

    const invalid = await byName('loop_create').execute(
      'call-3',
      { interval: '5s', prompt: 'bad' },
      undefined,
      undefined,
      ctx,
    )
    assert.equal(invalid.isError, true)
    assert.match(invalid.content[0]?.text ?? '', /Loop not created/)
    assert.equal(readStore(dir).loops.length, 1)

    const history = await byName('loop_history').execute(
      'call-4',
      { id: 'nightly-task', limit: 3 },
      undefined,
      undefined,
      ctx,
    )
    assert.ok(!history.isError)
    const historyPayload = JSON.parse(history.content[0]?.text ?? '{}')
    assert.deepEqual(historyPayload, {
      loops: [{ id: 'nightly-task', intervalMs: 3_600_000, runs: [] }],
    })

    const unknownHistory = await byName('loop_history').execute(
      'call-5',
      { id: 'missing' },
      undefined,
      undefined,
      ctx,
    )
    assert.equal(unknownHistory.isError, true)
    assert.match(unknownHistory.content[0]?.text ?? '', /Unknown loop "missing"/)

    const unknownCancel = await byName('loop_cancel').execute(
      'call-6',
      { id: 'missing' },
      undefined,
      undefined,
      ctx,
    )
    assert.equal(unknownCancel.isError, true)
    assert.equal(
      unknownCancel.details && (unknownCancel.details as Record<string, unknown>).removed,
      false,
    )

    const cancel = await byName('loop_cancel').execute(
      'call-7',
      { id: 'nightly-task' },
      undefined,
      undefined,
      ctx,
    )
    assert.ok(!cancel.isError)
    assert.equal(readStore(dir).loops.length, 0)
    assert.equal(renderWidget(widgets), undefined)

    await shutdown(handlers, ctx)
  })

  it('loop_create returns an error when there is no session model and no explicit model', async () => {
    const dir = tempDir()
    const { tools, handlers } = setup()
    const { ctx } = makeCtx(dir, { model: null })
    await startSession(handlers, ctx)
    const create = findTool(tools, 'loop_create')
    const result = await create.execute(
      'call-1',
      { interval: '30m', prompt: 'x' },
      undefined,
      undefined,
      ctx,
    )
    assert.equal(result.isError, true)
    assert.match(result.content[0]?.text ?? '', /No model/)
    await shutdown(handlers, ctx)
  })
})

describe('/loop command handlers', () => {
  it('handles list, help, history, stop aliases and unknown ids/subcommands', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup()
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)

    await firstCommand(commands).handler('list', ctx)
    assert.equal(lastNotification(notifications)?.message, 'No loops.')

    await firstCommand(commands).handler('help', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /\/loop add/)
    assert.ok(lastNotification(notifications)?.message.includes('--extensions'))

    await firstCommand(commands).handler('history', ctx)
    assert.equal(lastNotification(notifications)?.message, 'No loops.')

    await firstCommand(commands).handler('bogus', ctx)
    assert.equal(lastNotification(notifications)?.level, 'warning')
    assert.match(lastNotification(notifications)?.message ?? '', /Unknown \/loop subcommand/)

    await firstCommand(commands).handler('stop missing', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /No loop "missing"/)

    await firstCommand(commands).handler('run missing', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /No loop "missing"/)

    await firstCommand(commands).handler('history missing', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /No loop "missing"/)

    await firstCommand(commands).handler('add 30m --name a first', ctx)
    await firstCommand(commands).handler('add 1h --name b second', ctx)
    await firstCommand(commands).handler('list', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /#a — every 30m/)
    assert.match(lastNotification(notifications)?.message ?? '', /#b — every 1h/)

    await firstCommand(commands).handler('cancel a', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /Loop "a" stopped/)
    await firstCommand(commands).handler('remove b', ctx)
    assert.equal(lastNotification(notifications)?.message, 'Loop "b" stopped.')
    assert.equal(readStore(dir).loops.length, 0)

    await shutdown(handlers, ctx)
  })

  it('clear asks for confirmation in the UI and removes loops when confirmed', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup()
    const declined = makeCtx(dir, { confirm: false })
    await startSession(handlers, declined.ctx)
    await firstCommand(commands).handler('add 30m --name keep me', declined.ctx)

    await firstCommand(commands).handler('clear', declined.ctx)
    assert.equal(lastNotification(declined.notifications)?.message, 'Clear cancelled.')
    assert.equal(readStore(dir).loops.length, 1)

    // A fresh context with confirmation accepted updates the latest ctx.
    const confirmed = makeCtx(dir, { confirm: true })
    confirmed.widgets.push(...declined.widgets)
    await firstCommand(commands).handler('clear', confirmed.ctx)
    assert.equal(lastNotification(confirmed.notifications)?.message, 'Removed 1 loop(s).')
    assert.equal(readStore(dir).loops.length, 0)
    assert.equal(renderWidget(confirmed.widgets), undefined)

    await firstCommand(commands).handler('clear', confirmed.ctx)
    assert.equal(lastNotification(confirmed.notifications)?.message, 'No loops.')

    await shutdown(handlers, confirmed.ctx)
  })

  it('completes subcommands and current loop ids', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup()
    const { ctx } = makeCtx(dir)
    await startSession(handlers, ctx)
    const completions = firstCommand(commands).getArgumentCompletions
    assert.ok(completions)
    assert.ok(completions('')?.some((item) => item.value === 'add'))
    assert.equal(completions('stop '), null)
    await firstCommand(commands).handler('add 30m --name pr-check check', ctx)
    assert.deepEqual(completions('stop p'), [{ value: 'stop pr-check', label: 'pr-check' }])
    assert.deepEqual(completions('run '), [{ value: 'run pr-check', label: 'pr-check' }])
    await shutdown(handlers, ctx)
  })
})

describe('session restore and shutdown', () => {
  it('restores trusted loops, rolls overdue nextFireAt forward, and repaints the widget', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const now = Date.now()
    const overdue: LoopRecord = {
      id: 'restored',
      prompt: 'resume work',
      intervalMs: 60_000,
      model: 'provider-a/model-b',
      cwd: dir,
      createdAt: now - 600_000,
      nextFireAt: now - 120_000,
      iterationsRun: 1,
      history: [],
    }
    writeFileSync(path, JSON.stringify({ version: 1, loops: [overdue] }))

    const { handlers } = setup()
    const { ctx, widgets, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)

    const restored = readStore(dir).loops[0]
    assert.ok(restored)
    assert.ok(restored.nextFireAt > now, 'overdue nextFireAt must roll to the future')
    assert.equal(restored.nextFireAt, overdue.nextFireAt + 3 * 60_000)
    assert.equal(restored.iterationsRun, 1)
    assert.equal(notifications.length, 0)
    const rendered = renderWidget(widgets)
    assert.match(rendered?.join('\n') ?? '', /#restored every 1m/)
    await shutdown(handlers, ctx)
  })

  it('backs up and resets a corrupt store on session_start with a warning', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '{{{ bad json')
    const { handlers } = setup()
    const { ctx, notifications, widgets } = makeCtx(dir)
    await startSession(handlers, ctx)

    assert.ok(
      notifications.some(
        (item) => item.level === 'warning' && /corrupt or invalid/i.test(item.message),
      ),
    )
    const backups = readdirSync(dirname(path)).filter((name) => name.startsWith('loops.json.bak-'))
    assert.equal(backups.length, 1)
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).loops.length, 0)
    assert.equal(renderWidget(widgets), undefined)
    await shutdown(handlers, ctx)
  })

  it('does not read or rewrite a store in an untrusted project', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const raw = JSON.stringify({
      version: 1,
      loops: [
        {
          id: 'stored',
          prompt: 'x',
          intervalMs: 60_000,
          model: 'provider-a/model-b',
          cwd: dir,
          createdAt: Date.now() - 600_000,
          nextFireAt: Date.now() - 120_000,
          iterationsRun: 0,
          history: [],
        },
      ],
    })
    writeFileSync(path, raw)
    const { commands, handlers } = setup()
    const { ctx, notifications, widgets } = makeCtx(dir, { trusted: false })
    await startSession(handlers, ctx)
    assert.equal(readFileSync(path, 'utf8'), raw)
    await firstCommand(commands).handler('list', ctx)
    assert.equal(lastNotification(notifications)?.message, 'No loops.')
    assert.equal(renderWidget(widgets), undefined)
    await shutdown(handlers, ctx)
  })

  it('refuses to restore persisted loops in a non-UI session until the project is authorized', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const now = Date.now()
    const raw = JSON.stringify({
      version: 1,
      loops: [
        {
          id: 'stored',
          prompt: 'x',
          intervalMs: 60_000,
          model: 'provider-a/model-b',
          cwd: dir,
          createdAt: now,
          nextFireAt: now + 600_000,
          iterationsRun: 0,
          history: [],
        },
      ],
    })
    writeFileSync(path, raw)

    const { commands, handlers } = setup()
    const { ctx } = makeCtx(dir, { hasUI: false, mode: 'print' })
    const logged: string[] = []
    const originalInfo = console.info
    console.info = (message?: unknown) => {
      logged.push(String(message))
    }
    try {
      await startSession(handlers, ctx)
    } finally {
      console.info = originalInfo
    }
    assert.ok(logged.some((line) => /not authorized for pi-loop/.test(line)))
    assert.ok(logged.some((line) => /refusing to restore/.test(line)))
    assert.equal(isProjectAuthorized(dir, { agentDir }), false)
    assert.equal(readFileSync(path, 'utf8'), raw, 'refused restore must not rewrite the store')
    await firstCommand(commands).handler('list', ctx)
    await shutdown(handlers, ctx)

    // A UI session that declines authorization also refuses and leaves the file alone.
    const declined = makeCtx(dir, { confirm: false })
    const declinedSetup = setup()
    await startSession(declinedSetup.handlers, declined.ctx)
    assert.ok(
      declined.notifications.some(
        (item) =>
          item.level === 'warning' &&
          /not restored because this project is not authorized/.test(item.message),
      ),
    )
    assert.equal(isProjectAuthorized(dir, { agentDir }), false)
    assert.equal(readFileSync(path, 'utf8'), raw)
    await shutdown(declinedSetup.handlers, declined.ctx)

    // Confirming authorization restores the loops and records the decision.
    const accepted = makeCtx(dir, { confirm: true })
    const acceptedSetup = setup()
    await startSession(acceptedSetup.handlers, accepted.ctx)
    assert.equal(isProjectAuthorized(dir, { agentDir }), true)
    assert.ok(renderWidget(accepted.widgets))
    await shutdown(acceptedSetup.handlers, accepted.ctx)
  })

  it('sanitizes a restored loop cwd to the current project cwd', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const now = Date.now()
    const stored: LoopRecord = {
      id: 'moved',
      prompt: 'work',
      intervalMs: 60_000,
      model: 'provider-a/model-b',
      cwd: '/some/other/project',
      createdAt: now,
      nextFireAt: now + 600_000,
      iterationsRun: 0,
      history: [],
    }
    writeFileSync(path, JSON.stringify({ version: 1, loops: [stored] }))
    const { handlers } = setup()
    const { ctx } = makeCtx(dir, { confirm: true })
    await startSession(handlers, ctx)
    const restored = readStore(dir).loops[0]
    assert.ok(restored)
    assert.equal(restored.cwd, dir, 'stored loop cwd must be replaced with the project cwd')
    await shutdown(handlers, ctx)
  })

  it('refuses restoration and scheduling when recording authorization fails', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const clock = createClock()
    const raw = JSON.stringify({
      version: 1,
      loops: [
        {
          id: 'saved',
          prompt: 'work',
          intervalMs: 60_000,
          model: 'provider-a/model-b',
          cwd: dir,
          createdAt: clock.now(),
          nextFireAt: clock.now() + 60_000,
          iterationsRun: 0,
          history: [],
        },
      ],
    })
    writeFileSync(path, raw)

    // Isolate the agent directory and occupy the trust file path with a
    // directory so authorizeProject's rename cannot succeed.
    const isolatedAgentDir = tempDir()
    const previousAgentEnv = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = isolatedAgentDir
    mkdirSync(join(isolatedAgentDir, TRUST_FILENAME), { recursive: true })
    const children: FakeChild[] = []
    try {
      const { commands, handlers } = setup({
        now: clock.now,
        spawn: fakeChildSpawn(children),
        tickIntervalMs: 5,
        killGraceMs: 10,
      })
      const { ctx, notifications, widgets } = makeCtx(dir, { confirm: true })
      await startSession(handlers, ctx)
      assert.ok(
        notifications.some(
          (item) =>
            item.level === 'warning' && /could not record project authorization/.test(item.message),
        ),
      )
      assert.equal(renderWidget(widgets), undefined, 'must not restore or render saved loops')
      assert.equal(readFileSync(path, 'utf8'), raw, 'must not rewrite the saved store')
      await firstCommand(commands).handler('list', ctx)
      assert.equal(lastNotification(notifications)?.message, 'No loops.')

      // Advance onto the saved loop's due slot: no child may be scheduled.
      clock.advance(60_000)
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(children.length, 0, 'unauthorized saved loop must not fire')
      await shutdown(handlers, ctx)
    } finally {
      if (previousAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentEnv
    }
  })

  it('records authorization when loops are created by /loop add and by loop_create', async () => {
    const commandDir = tempDir()
    const commandSetup = setup()
    const commandCtx = makeCtx(commandDir)
    await startSession(commandSetup.handlers, commandCtx.ctx)
    assert.equal(isProjectAuthorized(commandDir, { agentDir }), false)
    await firstCommand(commandSetup.commands).handler('add 30m work', commandCtx.ctx)
    assert.equal(isProjectAuthorized(commandDir, { agentDir }), true)
    await shutdown(commandSetup.handlers, commandCtx.ctx)

    const toolDir = tempDir()
    const toolSetup = setup()
    const toolCtx = makeCtx(toolDir)
    await startSession(toolSetup.handlers, toolCtx.ctx)
    assert.equal(isProjectAuthorized(toolDir, { agentDir }), false)
    const created = await findTool(toolSetup.tools, 'loop_create').execute(
      'call-1',
      { interval: '30m', prompt: 'work' },
      undefined,
      undefined,
      toolCtx.ctx,
    )
    assert.ok(!created.isError)
    assert.equal(isProjectAuthorized(toolDir, { agentDir }), true)
    await shutdown(toolSetup.handlers, toolCtx.ctx)
  })

  it('session_shutdown clears the widget and aborts in-flight reporting', async () => {
    const dir = tempDir()
    const { commands, handlers, entries, messages } = setup()
    const { ctx, widgets } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m --name a work', ctx)
    await shutdown(handlers, ctx)
    assert.equal(renderWidget(widgets), undefined)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(entries.length, 0)
    assert.equal(messages.length, 0)
  })

  it('ignores a delayed cancelled completion that no longer owns the recreated loop id', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    const { commands, handlers, entries } = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 5,
      killGraceMs: 10,
    })
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)

    await firstCommand(commands).handler('add 1m --name loop-1 original', ctx)
    await firstCommand(commands).handler('run loop-1', ctx)
    await waitFor(() => children.length === 1)
    const original = children[0]
    assert.ok(original)

    // Stop the loop (aborts original child), then recreate the same id and run it.
    await firstCommand(commands).handler('stop loop-1', ctx)
    assert.ok(original.kills.includes('SIGTERM'))
    await firstCommand(commands).handler('add 1m --name loop-1 replacement', ctx)
    await firstCommand(commands).handler('run loop-1', ctx)
    await waitFor(() => children.length === 2)
    const replacement = children[1]
    assert.ok(replacement)

    // The original child's delayed close must not corrupt the replacement run.
    original.emitClose(null, 'SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(entries.length, 0, 'stale completion must not report a run')
    await firstCommand(commands).handler('list', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /#loop-1 .* running /)

    replacement.emitStdout('replacement done\n')
    replacement.emitClose(0, null)
    await waitFor(() => entries.some((entry) => entry.type === 'loop.run'))
    const runEntry = entries.find((entry) => entry.type === 'loop.run')
    const record = runEntry?.data as RunRecord
    assert.equal(record.status, 'ok')
    assert.equal(record.output, 'replacement done')

    const stored = readStore(dir).loops[0]
    assert.ok(stored)
    assert.equal(stored.id, 'loop-1')
    assert.equal(stored.prompt, 'replacement')
    assert.equal(stored.history.length, 1)
    assert.equal(stored.history[0]?.status, 'ok')
    await shutdown(handlers, ctx)
  })

  it('drops a clear confirmation that resolves after shutdown', async () => {
    const dir = tempDir()
    let resolveConfirm: (value: boolean) => void = () => {}
    const deferred = new Promise<boolean>((resolve) => {
      resolveConfirm = resolve
    })
    const { commands, handlers } = setup()
    const { ctx, notifications } = makeCtx(dir)
    ;(ctx as unknown as { ui: { confirm: () => Promise<boolean> } }).ui.confirm = () => deferred
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m --name keep me', ctx)

    const clearPromise = firstCommand(commands).handler('clear', ctx)
    await shutdown(handlers, ctx)
    resolveConfirm(true)
    await clearPromise

    assert.equal(readStore(dir).loops.length, 1)
    assert.equal(
      notifications.some((item) => /Removed/.test(item.message)),
      false,
      'must not notify through disposed context',
    )
  })

  it('ignores a clear confirmation from a previous session generation', async () => {
    const dir = tempDir()
    let calls = 0
    let resolveConfirm: (value: boolean) => void = () => {}
    const deferred = new Promise<boolean>((resolve) => {
      resolveConfirm = resolve
    })
    const { commands, handlers } = setup()
    const { ctx, notifications } = makeCtx(dir)
    ;(ctx as unknown as { ui: { confirm: () => Promise<boolean> } }).ui.confirm = () => {
      calls += 1
      return calls === 1 ? deferred : Promise.resolve(true)
    }
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m --name keep me', ctx)

    const clearPromise = firstCommand(commands).handler('clear', ctx)
    await startSession(handlers, ctx)
    resolveConfirm(true)
    await clearPromise

    assert.equal(readStore(dir).loops.length, 1)
    assert.equal(
      notifications.some((item) => /Removed/.test(item.message)),
      false,
      'stale-confirm clear must not notify the new session',
    )
    await shutdown(handlers, ctx)
  })
})

describe('persistence failure recovery', () => {
  it('surfaces a failed write once, keeps state dirty, and retries on later ticks', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup({ tickIntervalMs: 5 })
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m --name keep work', ctx)
    assert.equal(readStore(dir).loops.length, 1)

    // Fault: replace loops.json with a directory so the atomic rename fails.
    const path = loopsFilePath(dir)
    rmSync(path, { force: true })
    mkdirSync(path)

    await firstCommand(commands).handler('stop keep', ctx)
    const writeWarnings = notifications.filter((item) => /could not write/.test(item.message))
    assert.equal(writeWarnings.length, 1)
    assert.equal(writeWarnings[0]?.level, 'warning')
    assert.match(writeWarnings[0]?.message ?? '', /kept in memory and will be retried/)

    // A second failing mutation must not spam the same warning.
    await firstCommand(commands).handler('add 30m --name second work', ctx)
    assert.equal(notifications.filter((item) => /could not write/.test(item.message)).length, 1)

    // Repair the path: a later tick retries the dirty write and persists current state.
    rmSync(path, { recursive: true, force: true })
    await waitFor(() => {
      try {
        return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).loops.length === 1
      } catch {
        return false
      }
    })
    assert.deepEqual(
      readStore(dir).loops.map((loop) => loop.id),
      ['second'],
    )
    await shutdown(handlers, ctx)
  })

  it('retries a dirty store write during shutdown', async () => {
    const dir = tempDir()
    const { commands, handlers } = setup({ tickIntervalMs: 60_000 })
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m --name a work', ctx)

    const path = loopsFilePath(dir)
    rmSync(path, { force: true })
    mkdirSync(path)
    await firstCommand(commands).handler('stop a', ctx)
    assert.equal(notifications.filter((item) => /could not write/.test(item.message)).length, 1)

    rmSync(path, { recursive: true, force: true })
    await shutdown(handlers, ctx)
    assert.equal(readStore(dir).loops.length, 0, 'shutdown must flush the dirty store')
  })
})

describe('shutdown cleanup', () => {
  it('awaits SIGKILL escalation and cleans temp prompt files for a child ignoring SIGTERM', async () => {
    const dir = tempDir()
    const children: FakeChild[] = []
    let promptPath = ''
    const spawn: SpawnFn = (_command, args) => {
      const arg = args.at(-1) ?? ''
      if (arg.startsWith('@')) promptPath = arg.slice(1)
      const child = new FakeChild()
      children.push(child)
      return child as unknown as RunnerChild
    }
    const { commands, handlers, entries, messages } = setup({
      spawn,
      tickIntervalMs: 5,
      killGraceMs: 20,
    })
    const { ctx, widgets } = makeCtx(dir)
    await startSession(handlers, ctx)
    const longPrompt = `work ${'x'.repeat(16_001)}`
    await firstCommand(commands).handler(`add 1m --name worker ${longPrompt}`, ctx)
    await firstCommand(commands).handler('run worker', ctx)
    await waitFor(() => children.length === 1)
    assert.ok(promptPath.length > 0 && existsSync(promptPath))
    const child = children[0]
    assert.ok(child)

    const started = Date.now()
    await shutdown(handlers, ctx)
    assert.ok(child.kills.includes('SIGTERM'))
    assert.ok(child.kills.includes('SIGKILL'), 'shutdown must escalate to SIGKILL before exiting')
    assert.equal(existsSync(promptPath), false, 'temp prompt file must be cleaned during shutdown')
    assert.equal(entries.length, 0, 'disposed shutdown must suppress reporting')
    assert.equal(messages.length, 0)
    assert.equal(renderWidget(widgets), undefined)
    assert.ok(Date.now() - started >= 20, 'shutdown must await the SIGKILL escalation grace')
  })

  it('aborts the current replacement child after an id reuse', async () => {
    const dir = tempDir()
    const children: FakeChild[] = []
    const { commands, handlers, entries } = setup({
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 5,
      killGraceMs: 15,
    })
    const { ctx } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 1m --name loop-1 first', ctx)
    await firstCommand(commands).handler('run loop-1', ctx)
    await waitFor(() => children.length === 1)
    await firstCommand(commands).handler('stop loop-1', ctx)
    await firstCommand(commands).handler('add 1m --name loop-1 second', ctx)
    await firstCommand(commands).handler('run loop-1', ctx)
    await waitFor(() => children.length === 2)

    await shutdown(handlers, ctx)
    assert.ok(children[0]?.kills.includes('SIGKILL'))
    assert.ok(children[1]?.kills.includes('SIGTERM'), 'replacement child must be aborted')
    assert.ok(children[1]?.kills.includes('SIGKILL'), 'replacement child must be killed')
    assert.equal(entries.length, 0)
  })
})

describe('scheduler driver with a controlled clock', () => {
  it('records an overlap skip while a child is active and never launches a second child', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    const { commands, handlers, entries } = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 5,
      killGraceMs: 10,
      leaseStaleMs: 3_600_000,
    })
    const { ctx } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 1m --name overlap work', ctx)

    clock.advance(60_000)
    await waitFor(() => children.length === 1)

    // Next slot arrives while the first child is still running -> skipped.
    clock.advance(60_000)
    await waitFor(() => {
      try {
        return readStore(dir).loops[0]?.history[0]?.status === 'skipped'
      } catch {
        return false
      }
    })
    assert.equal(children.length, 1, 'overlap must not launch a second child')
    const stored = readStore(dir).loops[0]
    assert.ok(stored)
    assert.equal(stored.iterationsRun, 1)
    assert.equal(stored.history[0]?.status, 'skipped')
    assert.equal(stored.history[0]?.skippedReason, 'previous-run-active')
    assert.equal(stored.nextFireAt, 1_800_000_000_000 + 180_000)

    children[0]?.emitStdout('done\n')
    children[0]?.emitClose(0, null)
    await waitFor(() => entries.some((entry) => entry.type === 'loop.run'))
    const after = readStore(dir).loops[0]
    assert.equal(after?.history.length, 2)
    assert.equal(after?.history[0]?.status, 'ok')
    assert.equal(after?.history[1]?.status, 'skipped')
    await shutdown(handlers, ctx)
  })

  it('fires once then auto-stops at an inclusive stop/first-fire boundary (exact and slightly late)', async () => {
    for (const lateness of [0, 5]) {
      const dir = tempDir()
      const clock = createClock()
      const children: FakeChild[] = []
      const { commands, handlers, entries } = setup({
        now: clock.now,
        spawn: fakeChildSpawn(children),
        tickIntervalMs: 5,
        killGraceMs: 10,
        leaseStaleMs: 3_600_000,
      })
      const { ctx, notifications } = makeCtx(dir)
      await startSession(handlers, ctx)
      await firstCommand(commands).handler('add 1m --stop-after 1m --name boundary work', ctx)
      const created = readStore(dir).loops[0]
      assert.ok(created)
      assert.equal(created.stopAt, created.nextFireAt, 'stopAfter 1m equals the first fire slot')

      clock.advance(60_000 + lateness)
      await waitFor(() => children.length === 1)
      // Several ticks pass while the first run is still in flight: stop defers but no new fire.
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(children.length, 1, 'must fire exactly once at the inclusive boundary')

      const child = children[0]
      assert.ok(child)
      child.emitStdout('final\n')
      child.emitClose(0, null)
      await waitFor(() => entries.some((entry) => entry.type === 'loop.stopped'))
      const stop = entries.find((entry) => entry.type === 'loop.stopped')?.data as Record<
        string,
        unknown
      >
      assert.equal(stop.reason, 'stop-at')
      assert.equal(stop.iterationsRun, 1)
      assert.equal(entries.filter((entry) => entry.type === 'loop.run').length, 1)
      assert.equal(readStore(dir).loops.length, 0)
      assert.ok(notifications.some((item) => /stop time .* reached/.test(item.message)))
      await shutdown(handlers, ctx)
    }
  })

  it('stops without launching when a 1m --stop-after 1m loop is suspended for 24h', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    const { commands, handlers, entries } = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 5,
      killGraceMs: 10,
    })
    const { ctx } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 1m --stop-after 1m --name suspended work', ctx)

    clock.advance(24 * 3_600_000)
    await waitFor(() => entries.some((entry) => entry.type === 'loop.stopped'))
    assert.equal(children.length, 0, 'expired schedule must not launch after a clock jump')
    const stop = entries.find((entry) => entry.type === 'loop.stopped')?.data as Record<
      string,
      unknown
    >
    assert.equal(stop.reason, 'stop-at')
    assert.equal(readStore(dir).loops.length, 0)
    await shutdown(handlers, ctx)
  })

  it('refuses a manual run once stopAt has truly expired', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    const { commands, handlers } = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 60_000,
      killGraceMs: 10,
    })
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 1m --stop-after 1m --name expired work', ctx)

    clock.advance(60_000 + 5 * 60_000)
    await firstCommand(commands).handler('run expired', ctx)
    assert.equal(children.length, 0, 'manual run must refuse an expired stopAt')
    assert.match(
      lastNotification(notifications)?.message ?? '',
      /reached its bound and is no longer active/,
    )
    assert.equal(readStore(dir).loops.length, 0)
    await shutdown(handlers, ctx)
  })
})

describe('project ownership lease', () => {
  it('keeps a second session read-only and prevents duplicate scheduled fires', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    const owner = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 5,
      killGraceMs: 10,
      leaseStaleMs: 3_600_000,
    })
    const ownerCtx = makeCtx(dir)
    await startSession(owner.handlers, ownerCtx.ctx)
    await firstCommand(owner.commands).handler(
      'add 1m --name shared --iterations 1 work',
      ownerCtx.ctx,
    )

    const guest = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 5,
      killGraceMs: 10,
      leaseStaleMs: 3_600_000,
    })
    const guestCtx = makeCtx(dir)
    await startSession(guest.handlers, guestCtx.ctx)
    assert.ok(
      guestCtx.notifications.some((item) => /read-only/.test(item.message)),
      'non-owner session must warn that it is read-only',
    )

    // Read-only operations work for the guest.
    await firstCommand(guest.commands).handler('list', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /#shared — every 1m/)
    await firstCommand(guest.commands).handler('history', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /#shared/)
    const guestList = await findTool(guest.tools, 'loop_list').execute(
      'g-list',
      {},
      undefined,
      undefined,
      guestCtx.ctx,
    )
    assert.ok(!guestList.isError)
    const guestHistory = await findTool(guest.tools, 'loop_history').execute(
      'g-history',
      {},
      undefined,
      undefined,
      guestCtx.ctx,
    )
    assert.ok(!guestHistory.isError)

    // Mutating commands and tools are refused with a clear warning.
    await firstCommand(guest.commands).handler('add 30m extra', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /read-only for loops/)
    await firstCommand(guest.commands).handler('stop shared', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /read-only for loops/)
    await firstCommand(guest.commands).handler('run shared', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /read-only for loops/)
    await firstCommand(guest.commands).handler('clear', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /read-only for loops/)
    const guestCreate = await findTool(guest.tools, 'loop_create').execute(
      'g-create',
      { interval: '30m', prompt: 'x' },
      undefined,
      undefined,
      guestCtx.ctx,
    )
    assert.equal(guestCreate.isError, true)
    assert.match(guestCreate.content[0]?.text ?? '', /read-only for loops/)
    const guestCancel = await findTool(guest.tools, 'loop_cancel').execute(
      'g-cancel',
      { id: 'shared' },
      undefined,
      undefined,
      guestCtx.ctx,
    )
    assert.equal(guestCancel.isError, true)
    assert.match(guestCancel.content[0]?.text ?? '', /read-only for loops/)
    assert.equal(readStore(dir).loops.length, 1, 'guest mutations must not change the store')

    // Advance to the due slot: only the owner fires, exactly once.
    clock.advance(60_000)
    await waitFor(() => children.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(children.length, 1, 'non-owner session must not schedule the same loop')
    children[0]?.emitStdout('done\n')
    children[0]?.emitClose(0, null)
    await waitFor(() => owner.entries.some((entry) => entry.type === 'loop.stopped'))
    assert.equal(readStore(dir).loops.length, 0)
    assert.equal(guest.entries.length, 0)

    await shutdown(owner.handlers, ownerCtx.ctx)
    await shutdown(guest.handlers, guestCtx.ctx)
  })

  it('takes over a stale lease and demotes the previous owner to read-only', async () => {
    const dir = tempDir()
    const children: FakeChild[] = []
    const first = setup({ spawn: fakeChildSpawn(children), tickIntervalMs: 5, killGraceMs: 10 })
    const firstCtx = makeCtx(dir)
    await startSession(first.handlers, firstCtx.ctx)
    await firstCommand(first.commands).handler('add 1m --name first-loop work', firstCtx.ctx)

    const leasePath = leaseFilePath(dir, agentDir)
    const lease = JSON.parse(readFileSync(leasePath, 'utf8'))
    // Pause the first session's heartbeat beyond the ~15s stale window.
    lease.heartbeatAt = Date.now() - 20_000
    writeFileSync(leasePath, JSON.stringify(lease))

    const second = setup({ spawn: fakeChildSpawn(children), tickIntervalMs: 5, killGraceMs: 10 })
    const secondCtx = makeCtx(dir)
    await startSession(second.handlers, secondCtx.ctx)
    assert.equal(
      secondCtx.notifications.some((item) => /read-only/.test(item.message)),
      false,
      'a stale lease must be takeable by the new session',
    )
    await firstCommand(second.commands).handler('add 1m --name second-loop work', secondCtx.ctx)
    assert.equal(readStore(dir).loops.length, 2)

    // The old owner's next heartbeat finds a live other owner and demotes it.
    await waitFor(() =>
      firstCtx.notifications.some((item) => /took over the loop lease/.test(item.message)),
    )
    await firstCommand(first.commands).handler('stop first-loop', firstCtx.ctx)
    assert.match(lastNotification(firstCtx.notifications)?.message ?? '', /read-only for loops/)
    assert.equal(readStore(dir).loops.length, 2, 'demoted session must not mutate the store')

    await shutdown(first.handlers, firstCtx.ctx)
    await shutdown(second.handlers, secondCtx.ctx)
  })

  it('releases the lease on shutdown so a new session can own the project', async () => {
    const dir = tempDir()
    const first = setup()
    const firstCtx = makeCtx(dir)
    await startSession(first.handlers, firstCtx.ctx)
    await firstCommand(first.commands).handler('add 30m --name persisted work', firstCtx.ctx)
    assert.ok(readLease(dir, { agentDir }) !== undefined)

    await shutdown(first.handlers, firstCtx.ctx)
    assert.equal(readLease(dir, { agentDir }), undefined)

    const second = setup()
    const secondCtx = makeCtx(dir)
    await startSession(second.handlers, secondCtx.ctx)
    assert.equal(
      secondCtx.notifications.some((item) => /read-only/.test(item.message)),
      false,
    )
    await firstCommand(second.commands).handler('stop persisted', secondCtx.ctx)
    assert.match(
      lastNotification(secondCtx.notifications)?.message ?? '',
      /Loop "persisted" stopped/,
    )
    assert.equal(readStore(dir).loops.length, 0)
    await shutdown(second.handlers, secondCtx.ctx)
  })
})

describe('store safety and authorization refusal', () => {
  function savedLoopRaw(dir: string): string {
    return JSON.stringify({
      version: 1,
      loops: [
        {
          id: 'saved',
          prompt: 'saved work',
          intervalMs: 60_000,
          model: 'provider-a/model-b',
          cwd: dir,
          createdAt: Date.now(),
          nextFireAt: Date.now() + 600_000,
          iterationsRun: 0,
          history: [],
        },
      ],
    })
  }

  it('blocks creation and authorization when the store is unreadable (permission failure)', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    // Replace loops.json with a directory so reading it fails (not ENOENT).
    mkdirSync(path)
    const { commands, handlers } = setup()
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)
    assert.ok(notifications.some((item) => /could not be read/.test(item.message)))

    await firstCommand(commands).handler('add 30m --name new work', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /refusing to overwrite/i)
    assert.equal(isProjectAuthorized(dir, { agentDir }), false, 'must not auto-authorize')
    assert.ok(readdirSync(path).length === 0, 'store path must stay untouched as a directory')
    await shutdown(handlers, ctx)
  })

  it('blocks creation and preserves the original when corrupt backup fails', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const original = '{ corrupt original that must survive'
    writeFileSync(path, original)

    const clock = createClock()
    // Occupy the exact backup path with a directory so the backup copy fails.
    mkdirSync(`${path}.bak-${clock.now()}`)
    const { commands, handlers } = setup({ now: clock.now, tickIntervalMs: 60_000 })
    const { ctx, notifications } = makeCtx(dir)
    await startSession(handlers, ctx)
    assert.ok(notifications.some((item) => /backing it up .* failed/.test(item.message)))

    await firstCommand(commands).handler('add 30m --name new work', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /refusing to overwrite/i)
    assert.equal(readFileSync(path, 'utf8'), original, 'corrupt original must stay untouched')
    assert.equal(isProjectAuthorized(dir, { agentDir }), false)
    await shutdown(handlers, ctx)
  })

  it('blocks creation when UI authorization is declined and never auto-authorizes', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const raw = savedLoopRaw(dir)
    writeFileSync(path, raw)
    const { commands, handlers } = setup({ tickIntervalMs: 60_000 })
    const { ctx, notifications } = makeCtx(dir, { confirm: false })
    await startSession(handlers, ctx)
    assert.ok(
      notifications.some((item) =>
        /not restored because this project is not authorized/.test(item.message),
      ),
    )

    await firstCommand(commands).handler('add 30m --name new work', ctx)
    assert.match(lastNotification(notifications)?.message ?? '', /refusing to overwrite/i)
    assert.equal(readFileSync(path, 'utf8'), raw)
    assert.equal(
      isProjectAuthorized(dir, { agentDir }),
      false,
      'creation must not authorize a declined project',
    )
    await shutdown(handlers, ctx)
  })

  it('blocks creation after non-interactive authorization refusal and hides no lists', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    mkdirSync(dirname(path), { recursive: true })
    const raw = savedLoopRaw(dir)
    writeFileSync(path, raw)
    const { tools, handlers } = setup({ tickIntervalMs: 60_000 })
    const { ctx, widgets } = makeCtx(dir, { hasUI: false, mode: 'print' })
    await startSession(handlers, ctx)

    const created = await findTool(tools, 'loop_create').execute(
      'refused-create',
      { interval: '30m', prompt: 'new work' },
      undefined,
      undefined,
      ctx,
    )
    assert.equal(created.isError, true)
    assert.match(created.content[0]?.text ?? '', /refusing to overwrite/i)
    assert.equal(readFileSync(path, 'utf8'), raw)
    assert.equal(isProjectAuthorized(dir, { agentDir }), false)
    assert.equal(renderWidget(widgets), undefined)
    await shutdown(handlers, ctx)
  })
})

describe('ownership edge cases', () => {
  it('reloads authoritative loops before writing when an idle owner reacquires a lapsed lease', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    const first = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 60_000,
      killGraceMs: 10,
    })
    const firstCtx = makeCtx(dir)
    await startSession(first.handlers, firstCtx.ctx)

    // First session goes idle (zero loops, no ticks) and its lease goes stale.
    clock.advance(20_000)
    const second = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 60_000,
      killGraceMs: 10,
    })
    const secondCtx = makeCtx(dir)
    await startSession(second.handlers, secondCtx.ctx)
    assert.equal(
      secondCtx.notifications.some((item) => /read-only/.test(item.message)),
      false,
    )
    await firstCommand(second.commands).handler('add 30m --name b-loop second work', secondCtx.ctx)
    assert.deepEqual(
      readStore(dir).loops.map((loop) => loop.id),
      ['b-loop'],
    )
    await shutdown(second.handlers, secondCtx.ctx) // releases lease; store has b-loop

    // First session reacquires the free lease on mutation; it must reload b-loop
    // from disk before persisting, not overwrite with its empty snapshot.
    await firstCommand(first.commands).handler('add 30m --name a-loop first work', firstCtx.ctx)
    assert.deepEqual(
      readStore(dir)
        .loops.map((loop) => loop.id)
        .sort(),
      ['a-loop', 'b-loop'],
      'reacquire must reload authoritative state before writing',
    )
    await shutdown(first.handlers, firstCtx.ctx)
  })

  it('ignores a late completion from a former owner instead of overwriting the new owner store', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    const first = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 60_000,
      killGraceMs: 10,
    })
    const firstCtx = makeCtx(dir)
    await startSession(first.handlers, firstCtx.ctx)
    await firstCommand(first.commands).handler(
      'add 1m --name loop-1 --iterations 1 original',
      firstCtx.ctx,
    )
    await firstCommand(first.commands).handler('run loop-1', firstCtx.ctx)
    await waitFor(() => children.length === 1)

    // Lease goes stale; second session takes over, stops the loop and creates a replacement.
    clock.advance(20_000)
    const second = setup({
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 60_000,
      killGraceMs: 10,
    })
    const secondCtx = makeCtx(dir)
    await startSession(second.handlers, secondCtx.ctx)
    await firstCommand(second.commands).handler('stop loop-1', secondCtx.ctx)
    await firstCommand(second.commands).handler('add 1m --name loop-1 replacement', secondCtx.ctx)
    assert.equal(readStore(dir).loops[0]?.prompt, 'replacement')

    // The original child finishes now, before the former owner heartbeats again.
    children[0]?.emitStdout('old result\n')
    children[0]?.emitClose(0, null)
    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.equal(first.entries.length, 0, 'late completion must not report through lost ownership')
    const stored = readStore(dir).loops
    assert.equal(stored.length, 1)
    assert.equal(
      stored[0]?.prompt,
      'replacement',
      'former owner must not overwrite new owner store',
    )
    assert.equal(stored[0]?.history.length, 0)
    assert.ok(firstCtx.notifications.some((item) => /took over the loop lease/.test(item.message)))
    await shutdown(first.handlers, firstCtx.ctx)
    await shutdown(second.handlers, secondCtx.ctx)
  })

  it('never lets a read-only guest recover or reset a corrupt store', async () => {
    const dir = tempDir()
    const path = loopsFilePath(dir)
    const owner = setup({ tickIntervalMs: 60_000, killGraceMs: 10 })
    const ownerCtx = makeCtx(dir)
    await startSession(owner.handlers, ownerCtx.ctx)

    mkdirSync(dirname(path), { recursive: true })
    const corrupt = '{ corrupt owned by another session'
    writeFileSync(path, corrupt)

    const guest = setup({ tickIntervalMs: 60_000, killGraceMs: 10 })
    const guestCtx = makeCtx(dir)
    await startSession(guest.handlers, guestCtx.ctx)
    assert.ok(guestCtx.notifications.some((item) => /read-only/.test(item.message)))
    assert.equal(readFileSync(path, 'utf8'), corrupt, 'guest must not reset the corrupt store')
    assert.deepEqual(
      readdirSync(dirname(path)).filter((name) => name.startsWith('loops.json.bak-')),
      [],
      'guest must not create a backup',
    )

    // Listing in read-only mode also must not recover/mutate it.
    await firstCommand(guest.commands).handler('list', guestCtx.ctx)
    assert.equal(lastNotification(guestCtx.notifications)?.message, 'No loops.')
    assert.equal(readFileSync(path, 'utf8'), corrupt)
    assert.deepEqual(
      readdirSync(dirname(path)).filter((name) => name.startsWith('loops.json.bak-')),
      [],
    )
    await shutdown(guest.handlers, guestCtx.ctx)
    await shutdown(owner.handlers, ownerCtx.ctx)
  })
})

describe('durable persistence before launch', () => {
  it('blocks a bounded loop from launching while the store is unavailable so restart cannot run it twice', async () => {
    const dir = tempDir()
    const clock = createClock()
    const children: FakeChild[] = []
    let available = true
    const writeStore = (path: string, trusted: boolean, loops: readonly LoopRecord[]) => {
      if (!available) return false
      return writeLoops(path, trusted, loops)
    }
    const deps = {
      now: clock.now,
      spawn: fakeChildSpawn(children),
      tickIntervalMs: 5,
      killGraceMs: 10,
      leaseStaleMs: 3_600_000,
      writeStore,
    }
    const first = setup(deps)
    const firstCtx = makeCtx(dir)
    await startSession(first.handlers, firstCtx.ctx)
    await firstCommand(first.commands).handler(
      'add 1m --iterations 1 --name bounded work',
      firstCtx.ctx,
    )
    assert.equal(readStore(dir).loops[0]?.iterationsRun, 0)

    // Store becomes unavailable; the due slot cannot be durably advanced/counted.
    available = false
    clock.advance(60_000)
    await new Promise((resolve) => setTimeout(resolve, 70))
    assert.equal(children.length, 0, 'must not launch while durable state cannot be secured')
    assert.ok(firstCtx.notifications.some((item) => /could not write/.test(item.message)))
    await shutdown(first.handlers, firstCtx.ctx) // shutdown flush also fails
    assert.equal(readStore(dir).loops[0]?.iterationsRun, 0, 'persisted counter must remain 0')

    // Restore write access and restart: the overdue loop rolls forward then fires once.
    available = true
    const second = setup(deps)
    const secondCtx = makeCtx(dir)
    await startSession(second.handlers, secondCtx.ctx)
    assert.equal(children.length, 0, 'restore must not catch up overdue work')
    clock.advance(60_000)
    await waitFor(() => children.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(children.length, 1, 'bounded work must run at most once across the outage')
    children[0]?.emitStdout('done\n')
    children[0]?.emitClose(0, null)
    await waitFor(() => second.entries.some((entry) => entry.type === 'loop.stopped'))
    assert.equal(children.length, 1, 'iteration bound prevents a second launch after restart')
    assert.equal(readStore(dir).loops.length, 0)
    await shutdown(second.handlers, secondCtx.ctx)
  })
})

describe('read-only refresh and lifecycle reset', () => {
  it('refreshes read-only listings and lets the guest reacquire a free lease on mutation', async () => {
    const dir = tempDir()
    const owner = setup({ tickIntervalMs: 5_000, killGraceMs: 10 })
    const ownerCtx = makeCtx(dir)
    await startSession(owner.handlers, ownerCtx.ctx)
    await firstCommand(owner.commands).handler('add 30m --name shared work', ownerCtx.ctx)

    const guest = setup({ tickIntervalMs: 5_000, killGraceMs: 10 })
    const guestCtx = makeCtx(dir)
    await startSession(guest.handlers, guestCtx.ctx)
    assert.ok(guestCtx.notifications.some((item) => /read-only/.test(item.message)))
    await firstCommand(guest.commands).handler('list', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /#shared/)

    // Owner removes the loop; guest listing must not stay stale.
    await firstCommand(owner.commands).handler('stop shared', ownerCtx.ctx)
    await firstCommand(guest.commands).handler('list', guestCtx.ctx)
    assert.equal(lastNotification(guestCtx.notifications)?.message, 'No loops.')

    // Owner still owns the lease: guest mutation is refused.
    await firstCommand(guest.commands).handler('add 30m --name guest work', guestCtx.ctx)
    assert.match(lastNotification(guestCtx.notifications)?.message ?? '', /read-only for loops/)

    // Owner creates a loop, then shuts down releasing the lease.
    await firstCommand(owner.commands).handler('add 30m --name owner-loop work', ownerCtx.ctx)
    await shutdown(owner.handlers, ownerCtx.ctx)

    // Guest reacquires the free lease, reloads the authoritative store, and creates.
    await firstCommand(guest.commands).handler('add 30m --name guest-loop work', guestCtx.ctx)
    assert.match(
      lastNotification(guestCtx.notifications)?.message ?? '',
      /Loop "guest-loop" created/,
    )
    assert.deepEqual(
      readStore(dir)
        .loops.map((loop) => loop.id)
        .sort(),
      ['guest-loop', 'owner-loop'],
    )
    await shutdown(guest.handlers, guestCtx.ctx)
  })

  it('resets dirty state at session_start so shutdown cannot overwrite the next project store', async () => {
    const projectA = tempDir()
    const projectB = tempDir()
    let failA = false
    const writeStore = (path: string, trusted: boolean, loops: readonly LoopRecord[]) => {
      if (failA && path === loopsFilePath(projectA)) return false
      return writeLoops(path, trusted, loops)
    }
    const shared = setup({ writeStore, tickIntervalMs: 60_000, killGraceMs: 10 })
    const ctxA = makeCtx(projectA)
    await startSession(shared.handlers, ctxA.ctx)
    failA = true
    await firstCommand(shared.commands).handler('add 30m --name a-loop work', ctxA.ctx)
    assert.ok(ctxA.notifications.some((item) => /could not write/.test(item.message)))

    const pathB = loopsFilePath(projectB)
    mkdirSync(dirname(pathB), { recursive: true })
    const rawB = JSON.stringify({
      version: 1,
      loops: [
        {
          id: 'b-saved',
          prompt: 'saved work',
          intervalMs: 60_000,
          model: 'provider-a/model-b',
          cwd: projectB,
          createdAt: Date.now(),
          nextFireAt: Date.now() + 600_000,
          iterationsRun: 0,
          history: [],
        },
      ],
    })
    writeFileSync(pathB, rawB)

    const ctxB = makeCtx(projectB, { confirm: false })
    await startSession(shared.handlers, ctxB.ctx)
    assert.ok(
      ctxB.notifications.some((item) =>
        /not restored because this project is not authorized/.test(item.message),
      ),
    )
    await shutdown(shared.handlers, ctxB.ctx)

    assert.equal(
      readFileSync(pathB, 'utf8'),
      rawB,
      'stale dirty state must not overwrite the next project',
    )
    assert.equal(isProjectAuthorized(projectB, { agentDir }), false)
  })
})

describe('run reporting and auto-stop', () => {
  it('reports a failed run, persists history, and auto-stops at the iteration limit', async () => {
    const dir = tempDir()
    const { commands, handlers, entries, messages } = setup()
    const { ctx, notifications, widgets } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m --name once --iterations 1 run this', ctx)

    process.env.PI_LOOP_PI_BINARY = 'pi-loop-definitely-missing-binary-for-test'
    try {
      await firstCommand(commands).handler('run once', ctx)
      await waitFor(() => entries.some((entry) => entry.type === 'loop.stopped'))
    } finally {
      delete process.env.PI_LOOP_PI_BINARY
    }

    const runEntry = entries.find((entry) => entry.type === 'loop.run')
    assert.ok(runEntry)
    const runRecord = runEntry.data as RunRecord
    assert.equal(runRecord.status, 'failed')
    assert.equal(runRecord.exitCode, null)
    assert.ok(runRecord.error && runRecord.error.length > 0)
    assert.equal(runRecord.runId.startsWith('loop-once-'), true)

    const resultMessage = messages.find((item) => item.message.customType === 'loop.result')
    assert.ok(resultMessage)
    assert.equal(resultMessage.message.display, true)
    assert.equal(resultMessage.options.deliverAs, 'followUp')
    assert.equal(resultMessage.options.triggerTurn, false)
    assert.equal((resultMessage.message.details as RunRecord).status, 'failed')
    assert.match(resultMessage.message.content, /Loop "once" finished \(failed, /)

    const stopEntry = entries.find((entry) => entry.type === 'loop.stopped')
    assert.deepEqual(
      { ...(stopEntry?.data as Record<string, unknown>), stoppedAt: 'number' },
      { id: 'once', reason: 'iterations', iterationsRun: 1, stoppedAt: 'number' },
    )
    const stopMessage = messages.find((item) => item.message.customType === 'loop.stopped')
    assert.ok(stopMessage)
    assert.match(
      stopMessage.message.content,
      /Loop "once" stopped after 1 run\(s\) — iteration limit reached/,
    )
    assert.equal(stopMessage.options.deliverAs, 'followUp')
    assert.equal(stopMessage.options.triggerTurn, false)

    assert.ok(
      notifications.some(
        (item) => item.level === 'warning' && /Loop "once" failed/.test(item.message),
      ),
    )
    assert.ok(
      notifications.some(
        (item) => item.level === 'info' && /iteration limit reached/.test(item.message),
      ),
    )

    const store = readStore(dir)
    assert.equal(store.loops.length, 0)
    assert.equal(renderWidget(widgets), undefined)
    await shutdown(handlers, ctx)
  })

  it('persists run history and keeps the loop when it has no bounds', async () => {
    const dir = tempDir()
    const { commands, handlers, entries, messages } = setup()
    const { ctx, widgets } = makeCtx(dir)
    await startSession(handlers, ctx)
    await firstCommand(commands).handler('add 30m --name ongoing do it', ctx)

    process.env.PI_LOOP_PI_BINARY = 'pi-loop-definitely-missing-binary-for-test'
    try {
      await firstCommand(commands).handler('run ongoing', ctx)
      await waitFor(() => entries.some((entry) => entry.type === 'loop.run'))
      // Allow the completion handler to finish persisting after the entry appears.
      await waitFor(() => {
        const stored = existsSync(loopsFilePath(dir)) ? readStore(dir) : { loops: [] }
        return (stored.loops[0]?.history.length ?? 0) === 1
      })
    } finally {
      delete process.env.PI_LOOP_PI_BINARY
    }

    const store = readStore(dir)
    assert.equal(store.loops.length, 1)
    const loop = store.loops[0]
    assert.ok(loop)
    assert.equal(loop.id, 'ongoing')
    assert.equal(loop.iterationsRun, 1)
    assert.equal(loop.history.length, 1)
    assert.equal(loop.history[0]?.status, 'failed')
    assert.ok(entries.some((entry) => entry.type === 'loop.run'))
    assert.ok(!entries.some((entry) => entry.type === 'loop.stopped'))
    assert.match(
      messages.map((item) => item.message.content).join('\n'),
      /Loop "ongoing" finished \(failed, /,
    )
    const rendered = renderWidget(widgets)
    assert.match(rendered?.join('\n') ?? '', /last failed/)
    await shutdown(handlers, ctx)
  })
})
