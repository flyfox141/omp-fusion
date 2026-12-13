import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { activityFromCall, activityFromResult, appendActivity, mergeActivity, readActivity, recordActivityEnd, recordActivityStart, renderActivity } from '../src/activity.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fusion-activity-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('Sidekick activity', () => {
  it('appends entries and reads back the last ones of a work order', () => {
    const dir = directory()
    appendActivity(dir, 'wo-1', { number: 1, at: '2026-01-01T12:00:01.000Z', id: 'c1', tool: 'bash', summary: 'pnpm typecheck' })
    appendActivity(dir, 'wo-1', { number: 2, at: '2026-01-01T12:00:02.000Z', id: 'c2', tool: 'read', summary: 'src/a.ts' })
    appendActivity(dir, 'wo-1', { number: 3, at: '2026-01-01T12:00:03.000Z', id: 'c3', tool: 'grep', summary: 'add' })
    appendActivity(dir, 'wo-1', { id: 'c3', at: '2026-01-01T12:00:04.000Z', ok: true, durationMs: 12, output: 'calc.py:1:def add', cut: false })
    expect(readActivity(dir, 'wo-1', 2).map(entry => entry.summary)).toEqual(['add', undefined])
    expect(readActivity(dir, 'wo-1', 1)).toEqual([{ id: 'c3', at: '2026-01-01T12:00:04.000Z', ok: true, durationMs: 12, output: 'calc.py:1:def add', cut: false }])
    expect(readActivity(dir, 'missing', 5)).toEqual([])
    expect(readActivity(dir, 'wo-1', 0)).toEqual([])
  })

  it('summarizes a call from its own input and a result from its text', () => {
    expect(activityFromCall('bash', { command: 'pnpm typecheck' })).toEqual({ summary: 'pnpm typecheck', cut: false })
    expect(activityFromCall('read', { path: 'src/a.ts' })).toEqual({ summary: 'src/a.ts', cut: false })
    expect(activityFromCall('grep', { pattern: 'add' })).toEqual({ summary: 'add', cut: false })
    expect(activityFromCall('todo', { items: [] })).toEqual({ summary: '{"items":[]}', cut: false })
    const long = activityFromCall('bash', { command: `echo ${'x'.repeat(300)}` })
    expect(long.cut).toBe(true)
    expect(long.summary).toHaveLength(200)

    expect(activityFromResult('bash', false, [{ type: 'text', text: 'line one\nline two' }])).toEqual({ ok: true, output: 'line one line two', cut: false })
    const failed = activityFromResult('bash', true, 'y'.repeat(300))
    expect(failed).toMatchObject({ ok: false, cut: true })
    expect(failed.output).toHaveLength(240)
  })

  it('merges a check call with its result and renders it', () => {
    const calls = mergeActivity([
      { number: 1, at: '2026-01-01T12:00:00.000Z', id: 'k1', tool: 'check', summary: 'npx vitest run' },
      { id: 'k1', ok: false, durationMs: 900 },
      { number: 2, at: '2026-01-01T12:00:01.000Z', id: 'k2', tool: 'bash', summary: 'ls' },
    ])
    expect(calls.map(call => ({ tool: call.tool, state: call.state, durationMs: call.durationMs }))).toEqual([
      { tool: 'check', state: 'error', durationMs: 900 },
      { tool: 'bash', state: 'running', durationMs: undefined },
    ])
    expect(renderActivity([
      { number: 3, at: '2026-01-01T12:00:05.000Z', id: 'k3', tool: 'check', summary: 'npx vitest run' },
      { id: 'k3', ok: false, durationMs: 900, output: 'FAIL' },
    ])).toBe('3. 12:00:05 check  npx vitest run · error 900ms\n    FAIL')
  })

  it('pairs a failed check and a host-aborted yield with their own calls on disk', () => {
    const dir = directory()
    const at = '2026-01-01T12:00:05.000Z'
    recordActivityStart(dir, 'order', { id: 'k', at, number: 1, tool: 'check' }, 'bash', { command: 'pnpm test' })
    recordActivityStart(dir, 'order', { id: 'y', at, number: 2, tool: 'yield' }, 'yield', { error: 'failed' })
    recordActivityEnd(dir, 'order', { id: 'y', at, durationMs: 2 }, 'yield', false, 'aborted', false)
    recordActivityEnd(dir, 'order', { id: 'k', at, durationMs: 900 }, 'bash', true, 'x'.repeat(300))
    const entries = readActivity(dir, 'order', 10)
    expect(mergeActivity(entries)).toEqual([
      { number: 1, at, tool: 'check', summary: 'pnpm test', state: 'error', durationMs: 900 },
      { number: 2, at, tool: 'yield', summary: '{"error":"failed"}', state: 'error', durationMs: 2 },
    ])
    expect(entries.at(-1)).toMatchObject({ cut: true, output: 'x'.repeat(240) })
    expect(renderActivity(entries)).toContain('yield  {"error":"failed"} · error 2ms')
  })

  it('renders each call with its result, duration and indented output head', () => {
    const text = renderActivity([
      { number: 1, at: '2026-01-01T12:00:05.000Z', id: 'c1', tool: 'bash', summary: 'pnpm typecheck' },
      { id: 'c1', ok: true, durationMs: 1200, output: 'tsc -p .' },
      { number: 2, at: '2026-01-01T12:00:09.000Z', id: 'c2', tool: 'read', summary: 'src/a.ts' },
      { id: 'c2', ok: false, durationMs: 30, output: 'ENOENT' },
    ])
    expect(text.split('\n')).toEqual([
      '1. 12:00:05 bash  pnpm typecheck · ok 1200ms',
      '    tsc -p .',
      '2. 12:00:09 read  src/a.ts · error 30ms',
      '    ENOENT',
    ])
    expect(renderActivity([])).toBe('')
  })
})
