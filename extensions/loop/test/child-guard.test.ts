import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import loopExtension from '../index.ts'

describe('PI_LOOP_CHILD recursion guard', () => {
  it('returns immediately without registering anything when PI_LOOP_CHILD=1', () => {
    const previous = process.env.PI_LOOP_CHILD
    process.env.PI_LOOP_CHILD = '1'
    try {
      let calls = 0
      const fakePi = new Proxy(
        {},
        {
          get() {
            return () => {
              calls += 1
              throw new Error('factory must not touch the host API in a child process')
            }
          },
        },
      ) as unknown as ExtensionAPI
      loopExtension(fakePi)
      assert.equal(calls, 0)
    } finally {
      if (previous === undefined) delete process.env.PI_LOOP_CHILD
      else process.env.PI_LOOP_CHILD = previous
    }
  })

  it('registers normally when PI_LOOP_CHILD is unset or not "1"', () => {
    const previous = process.env.PI_LOOP_CHILD
    try {
      for (const value of [undefined, '', '0', 'true']) {
        if (value === undefined) delete process.env.PI_LOOP_CHILD
        else process.env.PI_LOOP_CHILD = value
        const registered: string[] = []
        const fakePi = {
          on: (event: string) => {
            registered.push(event)
            return () => {}
          },
          registerCommand: (name: string) => registered.push(`cmd:${name}`),
          registerTool: (definition: { name: string }) =>
            registered.push(`tool:${definition.name}`),
        } as unknown as ExtensionAPI
        loopExtension(fakePi)
        assert.deepEqual(registered, [
          'cmd:loop',
          'tool:loop_create',
          'tool:loop_list',
          'tool:loop_cancel',
          'tool:loop_history',
          'session_start',
          'session_shutdown',
        ])
      }
    } finally {
      if (previous === undefined) delete process.env.PI_LOOP_CHILD
      else process.env.PI_LOOP_CHILD = previous
    }
  })

  it('the runner sets PI_LOOP_CHILD=1 for spawned children', async () => {
    const { buildChildInvocation } = await import('../runner.ts')
    const loop = {
      id: 'x',
      prompt: 'hi',
      intervalMs: 60_000,
      model: 'provider-a/model-b',
      cwd: '/tmp',
      createdAt: 0,
      nextFireAt: 60_000,
      iterationsRun: 0,
      history: [],
    }
    const invocation = buildChildInvocation(loop, { env: { PI_LOOP_PI_BINARY: 'fake-pi' } })
    assert.equal(invocation.env.PI_LOOP_CHILD, '1')
  })
})
