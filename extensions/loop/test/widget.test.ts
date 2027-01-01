import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { visibleWidth } from '@earendil-works/pi-tui'
import type { LoopRecord } from '../state.ts'
import {
  DEFAULT_WIDGET_WIDTH,
  fitLine,
  formatCountdown,
  formatElapsed,
  MAX_WIDGET_LOOP_LINES,
  WIDGET_MAX_WIDTH,
  widgetLines,
  widgetWidth,
} from '../widget.ts'

const NOW = new Date(2027, 0, 2, 14, 0, 0, 0).getTime()

function loop(overrides: Partial<LoopRecord> = {}): LoopRecord {
  return {
    id: 'pr-check',
    prompt: 'check PRs',
    intervalMs: 1_800_000,
    model: 'provider-a/model-b',
    cwd: '/tmp/project',
    createdAt: NOW,
    nextFireAt: NOW + 28 * 60_000 + 14_000,
    iterationsRun: 0,
    history: [],
    ...overrides,
  }
}

describe('formatElapsed and formatCountdown', () => {
  it('formats M:SS below an hour and H:MM from an hour up', () => {
    assert.equal(formatElapsed(0), '0:00')
    assert.equal(formatElapsed(42_000), '0:42')
    assert.equal(formatElapsed(28 * 60_000 + 14_000), '28:14')
    assert.equal(formatElapsed(60 * 60_000 + 5 * 60_000), '1:05')
    assert.equal(formatElapsed(24 * 60 * 60_000), '24:00')
    assert.equal(formatElapsed(-5_000), '0:00')
    assert.equal(formatCountdown(102_000), '1:42')
  })
})

describe('widgetWidth and fitLine', () => {
  it('clamps width to 1..80 with a default of 80', () => {
    assert.equal(DEFAULT_WIDGET_WIDTH, 80)
    assert.equal(WIDGET_MAX_WIDTH, 80)
    assert.equal(widgetWidth(), 80)
    assert.equal(widgetWidth(Number.NaN), 80)
    assert.equal(widgetWidth(0), 1)
    assert.equal(widgetWidth(-10), 1)
    assert.equal(widgetWidth(200), 80)
    assert.equal(widgetWidth(50.9), 50)
  })

  it('fits lines to exact display width and sanitizes ANSI/control chars', () => {
    const fitted = fitLine('\u001b[31mhello\u001b[0m\u0007 world', 10)
    assert.equal(visibleWidth(fitted), 10)
    assert.ok(!fitted.includes('\u001b'))
    assert.ok(!fitted.includes('\u0007'))
    assert.equal(fitLine('hello', 0), '')
    const clipped = fitLine('abcdefghijklmnop', 8)
    assert.equal(visibleWidth(clipped), 8)
    assert.match(clipped, /…$/)
  })
})

describe('widgetLines', () => {
  it('returns [] when there are no loops', () => {
    assert.deepEqual(widgetLines({ loops: [], now: NOW }), [])
  })

  it('renders a boxed loops widget with summary and loop lines at exact width', () => {
    const lines = widgetLines(
      {
        loops: [
          loop(),
          loop({
            id: 'nightly',
            intervalMs: 86_400_000,
            nextFireAt: NOW + 86_400_000,
            history: [
              {
                runId: 'r1',
                startedAt: NOW - 60_000,
                endedAt: NOW - 20_000,
                durationMs: 40_000,
                status: 'failed',
                exitCode: 1,
                error: 'boom',
                output: '(no output)',
              },
            ],
          }),
        ],
        activeRuns: new Map([['nightly', { startedAt: NOW - 102_000 }]]),
        now: NOW,
      },
      80,
    )
    assert.equal(lines.length, 2 + 2 + 1)
    assert.match(lines[0] ?? '', /^┌─ loops /)
    assert.match(lines[lines.length - 1] ?? '', /^└─+┘$/)
    for (const line of lines) assert.equal(visibleWidth(line), 80)

    const content = lines.join('\n')
    assert.match(content, /2 loops · 1 running/)
    assert.match(content, /#pr-check every 30m · next 28:14 · last —/)
    assert.match(content, /#nightly every 1d · running 1:42 · last failed/)
  })

  it('shows singular summary and last outcome from newest history', () => {
    const lines = widgetLines({
      loops: [
        loop({
          history: [
            {
              runId: 'r2',
              startedAt: NOW,
              endedAt: NOW + 1000,
              durationMs: 1000,
              status: 'ok',
              exitCode: 0,
              error: null,
              output: 'fine',
            },
          ],
        }),
      ],
      now: NOW,
    })
    assert.match(lines.join('\n'), /1 loop · 0 running/)
    assert.match(lines.join('\n'), /last ok/)
  })

  it('bounds height at 3 loop lines plus a +N more hint', () => {
    assert.equal(MAX_WIDGET_LOOP_LINES, 3)
    const loops = Array.from({ length: 5 }, (_, index) => loop({ id: `loop-${index + 1}` }))
    const lines = widgetLines({ loops, now: NOW }, 80)
    const content = lines.join('\n')
    assert.match(content, /5 loops · 0 running/)
    assert.match(content, /#loop-1 /)
    assert.match(content, /#loop-2 /)
    assert.match(content, /#loop-3 /)
    assert.ok(!content.includes('#loop-4'))
    assert.match(content, /\+2 more/)
    for (const line of lines) assert.equal(visibleWidth(line), 80)
  })

  it('sanitizes and truncates long/control-heavy loop ids', () => {
    const evil = loop({ id: `evil\u001b[31m\u0007-${'x'.repeat(80)}` })
    const lines = widgetLines({ loops: [evil], now: NOW }, 40)
    for (const line of lines) {
      assert.equal(visibleWidth(line), 40)
      assert.ok(!line.includes('\u001b'))
      assert.ok(!line.includes('\u0007'))
      assert.ok(!line.includes('\n'))
    }
    assert.match(lines.join('\n'), /…/)
  })

  it('handles narrow widths with a labelled border only when the label fits', () => {
    const state = { loops: [loop()], now: NOW }
    const ten = widgetLines(state, 10)
    assert.match(ten[0] ?? '', /^┌─ loops ┐$/)
    for (const line of ten) assert.equal(visibleWidth(line), 10)

    const nine = widgetLines(state, 9)
    assert.match(nine[0] ?? '', /^┌─+┐$/)
    assert.ok(!nine[0]?.includes('loops'))
    for (const line of nine) assert.equal(visibleWidth(line), 9)
  })

  it('falls back to plain fitted lines below 4 columns', () => {
    const state = { loops: [loop()], now: NOW }
    for (const width of [1, 2, 3]) {
      const lines = widgetLines(state, width)
      assert.ok(lines.length > 0)
      for (const line of lines) assert.equal(visibleWidth(line), width)
    }
    const one = widgetLines(state, 200)
    for (const line of one) assert.equal(visibleWidth(line), 80)
  })
})
