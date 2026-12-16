import { it, expect, vi, afterEach } from 'vitest'
import { stripVTControlCharacters as plain } from 'node:util'
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { host, motion } from './host.js'
import { renderStatus } from '../src/status.js'
import fusion from '../src/index.js'
afterEach(() => vi.useRealTimers())
it('renders two distinct running clocks and short model names', () => {
  const text = renderStatus({
    models: { lead: 'a/b/lead', sidekick: 'x/child' },
    spinner: '⠋',
    now: 72000,
    roles: { lead: { running: true, since: 68000 }, sidekick: { running: true, since: 0 } },
  })
  expect(plain(text)).toBe('⠋ lead · 4s · ⠋ child · 1m12s')
  expect(text).toContain('\x1b[32m')
})
it('shows the paired child’s last six calls in the main session, including errors and durations', async () => {
  const main = await fallbackWait()
  const sub = host()
  sub.ctx.agent = { kind: 'sub', name: 'fusion-sidekick', id: 'P', parentId: 'Main' }
  fusion(sub.pi)
  function start(n: number) {
    sub.emit('tool_execution_start', {
      toolName: 'read',
      toolCallId: String(n),
      args: { path: 'src/文件' + n + '.ts' },
    })
  }
  const rows = () => main.ctx.ui.setWidget.mock.calls.at(-1)?.[1]?.().render(80).map(plain) ?? []
  for (let n = 1; n <= 7; n++) {
    start(n)
    vi.advanceTimersByTime(200)
    if (n < 7) sub.emit('tool_execution_end', { toolName: 'read', toolCallId: String(n), isError: n === 5 })
  }
  expect(rows()).toHaveLength(7)
  expect(rows()[0]).toContain('Sidekick · actual')
  expect(rows()[1]).toMatch(/.*read.*文件2.ts.*0.2s/)
  expect(rows()[4]).toMatch(/.*文件5.ts/)
  expect(rows()[6]).toMatch(/.*文件7.ts/)
  expect(sub.ctx.ui.setWidget).not.toHaveBeenCalled()
  main.running.length = 0
  vi.advanceTimersByTime(200)
  expect(rows()).toEqual([])
  main.running.push({ type: 'task', agentId: 'P', startTime: Date.now() })
  main.emit('turn_start')
  start(8)
  vi.advanceTimersByTime(200)
  expect(rows().join(' ')).toContain('文件8.ts')
  expect(rows().join(' ')).not.toContain('文件7.ts')
  await main.cmd('fusion', 'off')
  expect(rows()).toEqual([])
})
it('isolates other agents and sessions and omits command bodies', async () => {
  const main = await fallbackWait(),
    sub = host()
  fusion(sub.pi)
  const call = (intent: string) =>
    sub.emit('tool_execution_start', {
      toolName: 'bash',
      toolCallId: intent,
      intent,
      args: { command: 'echo private' },
    })
  sub.ctx.agent = { kind: 'sub', name: 'fusion-sidekick', id: 'Other', parentId: 'Main' }
  call('Other agent')
  sub.ctx.agent.id = 'P'
  sub.ctx.localProtocolOptions.getSessionId = () => 'other-root'
  call('Other session')
  sub.ctx.localProtocolOptions.getSessionId = () => 'test-root'
  call('Run tests')
  vi.advanceTimersByTime(200)
  const widget = main.ctx.ui.setWidget.mock.calls.at(-1)?.[1]
  const text = widget?.().render(80).join(' ') ?? ''
  expect(text).toContain('Run tests')
  expect(text).not.toMatch(/private|Other/)
  main.emit('session_shutdown')
  expect(main.ctx.ui.setWidget.mock.calls.at(-1)?.[1]).toBeUndefined()
})
it('captures the first tool after wake while the parent is already waiting', async () => {
  const h = await setup()
  const sub = host()
  sub.ctx.agent = { kind: 'sub', name: 'fusion-sidekick', id: 'P', parentId: 'Main' }
  fusion(sub.pi)
  h.running.length = 0
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'w' })
  expect(vi.getTimerCount()).toBe(0)
  h.running.push({ type: 'task', agentId: 'P', startTime: Date.now() })
  sub.emit('tool_execution_start', { toolName: 'read', toolCallId: 'r', args: { path: 'awake.ts' } })
  sub.emit('tool_execution_end', { toolName: 'read', toolCallId: 'r', isError: false })
  vi.advanceTimersByTime(200)
  const block = h.present({ type: 'toolCall', toolName: 'wait', id: 'w', isPartial: true })
  expect(JSON.stringify(block?.compact.rows)).toContain('awake.ts')
  h.emit('session_shutdown')
})
it('matches a cold-revived child by shared artifacts root despite distinct session IDs', async () => {
  const h = await setup()
  h.ctx.localProtocolOptions.getArtifactsDir = () => '/shared/parent'
  h.emit('session_start')
  h.emit('turn_start')
  h.ctx.ui.refreshTranscript.mockImplementation(() => [])
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'cold' })
  const sub = host()
  sub.ctx.agent = { kind: 'sub', name: 'fusion-sidekick', id: 'P', parentId: 'Main' }
  sub.ctx.localProtocolOptions = {
    getSessionId: () => 'revived-child',
    getArtifactsDir: () => '/shared/parent',
  }
  fusion(sub.pi)
  sub.emit('tool_execution_start', { toolCallId: 'r', toolName: 'read', args: { path: 'cold.txt' } })
  vi.advanceTimersByTime(200)
  expect(h.ctx.ui.setWidget.mock.calls.at(-1)?.[1]?.().render(80).join(' ') ?? '').toContain('cold.txt')
  h.emit('session_shutdown')
})
async function fallbackWait() {
  const h = await setup()
  h.ctx.ui.refreshTranscript.mockImplementation(() => [])
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'fallback' })
  return h
}
function worker() {
  const h = host()
  h.ctx.agent = { kind: 'sub', name: 'fusion-sidekick', id: 'P', parentId: 'Main' }
  fusion(h.pi)
  return h
}
function panelText(h: ReturnType<typeof host>) {
  return plain(h.ctx.ui.setWidget.mock.calls.at(-1)?.[1]?.().render(100).join(' ') ?? '')
}
it.each(['cancel', 'legacy'])(
  'reconnects the previously bound worker after %s and restores its activity',
  async (kind) => {
    const h = await setup(),
      sub = worker()
    h.emit('tool_execution_end', {
      ...h.tool,
      result: { details: { async: { jobId: 'P' }, progress: [h.row] } },
    })
    h.running.length = 0
    h.emit('tool_execution_update', {
      ...h.tool,
      partialResult: { details: { progress: [{ ...h.row, status: 'aborted' }] } },
    })
    if (kind === 'legacy') h.entries.push({ type: 'custom', customType: 'omp-fusion-lite.child', data: null })
    h.emit('session_start')
    const send = (path: string, isError = false) =>
      h.emit('tool_result', { toolName: 'write', input: { path }, content: [], isError })
    send('agent://Other')
    send('agent://P', true)
    if (kind === 'legacy') {
      await h.cmd('fusion', 'status')
      expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('ID —')
      expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Recoverable ID P')
      expect(h.emit('before_agent_start', { systemPrompt: [] }).systemPrompt.join(' ')).toContain('agent://P')
    }
    send('agent://P')
    h.running.push({ type: 'task', agentId: 'P', startTime: Date.now() })
    h.ctx.ui.refreshTranscript.mockImplementation(() => [])
    h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'resume' })
    sub.emit('turn_start')
    sub.emit('tool_execution_start', { toolName: 'read', toolCallId: 'z', args: { path: 'resume.ts' } })
    vi.advanceTimersByTime(400)
    expect(panelText(h)).toContain('resume.ts')
    await h.cmd('fusion', 'status')
    expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('ID P')
    h.emit('session_shutdown')
  },
)
it('distinguishes silent periods from long tools and clears the hint on activity', async () => {
  const h = await fallbackWait(),
    sub = worker()
  vi.advanceTimersByTime(59800)
  expect(panelText(h)).not.toContain('No new tool activity')
  vi.advanceTimersByTime(200)
  expect(panelText(h)).toContain('No new tool activity')
  expect(panelText(h)).toContain('1m00s')
  sub.emit('tool_execution_start', { toolName: 'bash', toolCallId: 'long', args: {} })
  vi.advanceTimersByTime(62000)
  expect(panelText(h)).not.toContain('No new tool activity')
  expect(panelText(h)).toContain('running')
  sub.emit('tool_execution_end', { toolName: 'bash', toolCallId: 'long' })
  vi.advanceTimersByTime(1200)
  expect(panelText(h)).toContain('Since last tool activity: 1s')
  expect(panelText(h)).not.toContain('No new tool activity')
  h.emit('session_shutdown')
})
it('moves steps to the current wait row, then collapses only completed Sidekick deliveries', async () => {
  const h = await setup(),
    sub = worker()
  const block = {
    type: 'toolCall',
    toolName: 'wait',
    id: 'w',
    args: { i: 'Review work: technical detail' },
    isPartial: true,
  }
  expect(h.present(block)).toBeUndefined()
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'w' })
  sub.emit('tool_execution_start', { toolName: 'read', toolCallId: 'r', args: { path: 'src/界面.ts' } })
  sub.emit('tool_execution_end', { toolName: 'read', toolCallId: 'r', isError: true })
  vi.advanceTimersByTime(400)
  const card = h.present(block)?.compact
  expect(card?.label).toBe('wait Review work')
  expect(JSON.stringify(card?.rows)).toContain('src/界面.ts')
  expect(card.rows[1][0].s).toBe('error')
  expect(h.present({ ...block, id: 'other' })).toBeUndefined()
  expect(h.present({ ...block, toolName: 'read' })).toBeUndefined()
  expect(panelText(h)).toBe('')
  expect(h.ctx.ui.refreshTranscript).toHaveBeenCalledWith(['w'])
  h.running.length = 0
  vi.advanceTimersByTime(200)
  const completed =
    '## Completed (1)\n\n### P [task] — completed\nLabel: Sidekick\n<task-result id="P" agent="fusion-sidekick" status="completed">'
  const result = { content: [{ type: 'text', text: completed }] }
  h.emit('tool_execution_end', { toolName: 'wait', toolCallId: 'w', result })
  expect(JSON.stringify(h.present({ ...block, isPartial: false, result }))).toContain('delivered')
  for (const text of [
    completed.replace('(1)', '(2)') + '\n### Other [task] — completed',
    completed.replace('status="completed"', 'status="failed"'),
    'Note: agent://P, history://P',
  ]) {
    expect(
      h.present({ ...block, isPartial: false, result: { content: [{ type: 'text', text }] } }),
    ).toBeUndefined()
  }
  expect(h.present({ ...block, isPartial: false, result, isError: true })).toBeUndefined()
  expect(
    h.present({ ...block, isPartial: false, result: { content: [{ type: 'text', text: 'other job' }] } }),
  ).toBeUndefined()
  expect(panelText(h)).toBe('')
  h.emit('session_shutdown')
})
it('keeps the original tool visible on interrupted or unrelated waits', async () => {
  const h = await setup()
  const block = { type: 'toolCall', toolName: 'wait', id: 'w', args: {}, isPartial: true }
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'w' })
  h.present(block)
  h.emit('tool_execution_end', {
    toolName: 'wait',
    toolCallId: 'w',
    result: { content: [{ type: 'text', text: 'Wait interrupted by message.' }] },
  })
  expect(h.present({ ...block, isPartial: false })).toBeUndefined()
  vi.advanceTimersByTime(400)
  expect(panelText(h)).toBe('')
  expect(h.line()).toContain('actual')
  h.emit('session_shutdown')
})
it('nudges only the working Sidekick after ten successful calls without advancing its checklist', async () => {
  const sub = worker()
  const tool = vi.mocked(sub.pi.registerTool).mock.calls.find(([t]) => t.name === 'sidekick_todo')![0]
  const report = (done: number) =>
    tool.execute(
      't',
      { items: ['draft', 'check'], done },
      undefined,
      undefined,
      sub.ctx as unknown as ExtensionContext,
    )
  const read = () => sub.emit('tool_result', { toolName: 'read', input: {}, isError: false })
  for (let i = 0; i < 10; i++) expect(read()).toBeUndefined()
  await report(0)
  for (let i = 0; i < 9; i++) expect(read()).toBeUndefined()
  for (const toolName of ['wait', 'sidekick_todo', 'write'])
    expect(sub.emit('tool_result', { toolName, input: { path: 'agent://Main' } })).toBeUndefined()
  expect(sub.emit('tool_result', { toolName: 'edit', input: {}, isError: true })).toBeUndefined()
  expect(read()?.additionalContext).toContain('0/2')
  for (let i = 0; i < 9; i++) expect(read()).toBeUndefined()
  await report(1)
  for (let i = 0; i < 9; i++) expect(read()).toBeUndefined()
  expect(read()?.additionalContext).toContain('1/2')
  await report(2)
  for (let i = 0; i < 12; i++) expect(read()).toBeUndefined()
  await report(0)
  for (let i = 0; i < 9; i++) expect(read()).toBeUndefined()
  expect(read()?.additionalContext).toContain('0/2')
  sub.emit('agent_end')
  for (let i = 0; i < 10; i++) expect(read()).toBeUndefined()
})

it('nudges on the first edit-to-command transition only once per reported stage', async () => {
  const sub = worker()
  const tool = vi.mocked(sub.pi.registerTool).mock.calls.find(([t]) => t.name === 'sidekick_todo')![0]
  await tool.execute(
    't',
    { items: ['draft', 'check'], done: 1 },
    undefined,
    undefined,
    sub.ctx as unknown as ExtensionContext,
  )
  const call = (toolName: string) => sub.emit('tool_result', { toolName, input: { path: 'a.ts' } })
  expect(call('bash')).toBeUndefined()
  call('write')
  call('read')
  expect(call('bash')?.additionalContext).toContain('sidekick_todo')
  call('edit')
  expect(call('bash')).toBeUndefined()
  sub.ctx.agent.name = 'reviewer'
  for (let i = 0; i < 12; i++) expect(call('read')).toBeUndefined()
})

it('keeps Sidekick milestones across interrupted waits without updating Lead tasks or docking', async () => {
  const h = await setup(),
    sub = worker()
  const tool = vi.mocked(sub.pi.registerTool).mock.calls.find(([t]) => t.name === 'sidekick_todo')![0]
  const update = (done: number) =>
    tool.execute(
      't',
      { items: ['设计', '实现', '验证'], done },
      undefined,
      undefined,
      sub.ctx as unknown as ExtensionContext,
    )
  const show = (id: string) => {
    h.emit('tool_execution_start', { toolName: 'wait', toolCallId: id })
    return JSON.stringify(
      h.present({ type: 'toolCall', toolName: 'wait', id, isPartial: true })?.compact.rows,
    )
  }
  const before = h.entries.length
  await update(1)
  expect(show('first')).toMatch(/1\/3.*实现/)
  const rows = h.present({ type: 'toolCall', toolName: 'wait', id: 'first', isPartial: true }).compact.rows
  expect(rows.slice(1, 7).map((row: { t: string }[]) => row.map((p) => p.t).join(''))).toEqual([
    'TODO',
    ' ├─ Tasks · 1/3',
    ' │  ├─  设计',
    ' │  ├─  实现',
    ' │  └─  验证',
    ' └─────',
  ])
  expect(rows[1][0].s).toBe('syntaxNumber strong')
  expect(rows[2][0].s).toBe('syntaxNumber')
  expect(rows[3].at(-1).s).toBe('success strike')
  expect(rows[4].at(-1).s).toBe('syntaxNumber')
  expect(rows[5].at(-1).s).toBe('dim')
  const original = h.ctx.ui.theme
  h.ctx.ui.theme = { ...original, hex: (key) => (key === 'accent' ? '#ffaa00' : original.hex(key)) }
  vi.advanceTimersByTime(400)
  const changed = h.present({ type: 'toolCall', toolName: 'wait', id: 'first', isPartial: true }).compact.rows
  expect(changed[1][0].s).toBe('customMessageLabel strong')
  expect(changed[4].at(-1).s).toBe('customMessageLabel')
  h.emit('tool_execution_end', { toolName: 'wait', toolCallId: 'first' })
  await update(2)
  vi.advanceTimersByTime(400)
  expect(h.ctx.ui.setWidget).not.toHaveBeenCalled()
  expect(show('second')).toMatch(/2\/3.*验证/)
  await expect(update(4)).rejects.toThrow()
  const long = { items: ['修订\n' + '图'.repeat(120)], done: 0 }
  const execute = (ctx: unknown) => tool.execute('t', long, undefined, undefined, ctx as ExtensionContext)
  await expect(execute(h.ctx)).rejects.toThrow('Sidekick only')
  const progress = await execute(sub.ctx)
  expect(progress.details).toEqual({ items: ['修订 ' + '图'.repeat(47)], done: 0 })
  expect(h.entries).toHaveLength(before)
  await update(3)
  vi.advanceTimersByTime(200)
  expect(show('last')).toContain('3/3')
  h.emit('session_shutdown')
})

it('fits a themed ASCII checklist into the fallback panel without splitting wide labels', async () => {
  const h = await fallbackWait(),
    sub = worker()
  const old = h.ctx.ui.theme.symbols.symbol
  h.ctx.ui.theme.symbols.symbol = (key) =>
    ({
      'tree.branch': '|-',
      'tree.last': "'-",
      'tree.vertical': '|',
      'tree.hook': '`-',
      'tree.horizontal': '-',
      'checkbox.unchecked': '[ ]',
    })[key] ?? old(key)
  const tool = vi.mocked(sub.pi.registerTool).mock.calls.find(([t]) => t.name === 'sidekick_todo')![0]
  await tool.execute(
    't',
    { items: ['核对演示版和讲义的间距'], done: 0 },
    undefined,
    undefined,
    sub.ctx as unknown as ExtensionContext,
  )
  vi.advanceTimersByTime(400)
  const lines = h.ctx.ui.setWidget.mock.calls.at(-1)?.[1]().render(20)
  expect(lines[3]).toContain('\x1b[33m')
  expect(plain(lines[3])).toBe(" |  '- [ ] 核对演示")
  expect(plain(lines[4])).toBe(' `-----')
  h.emit('session_shutdown')
})
it('uses width-aware fallback when presenters are disabled and preserves duration', async () => {
  const h = await setup(),
    sub = worker()
  h.ctx.ui.refreshTranscript.mockImplementation(() => [])
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'w' })
  sub.emit('tool_execution_start', {
    toolName: 'read',
    toolCallId: 'r',
    args: { path: '超长路径'.repeat(30) },
  })
  vi.advanceTimersByTime(400)
  sub.emit('tool_execution_end', { toolName: 'read', toolCallId: 'r' })
  vi.advanceTimersByTime(200)
  const lines = h.ctx.ui.setWidget.mock.calls.at(-1)?.[1]().render(30).map(plain)
  expect(lines[1]).toMatch(/超长路径.*0.4s$/)
  expect(lines[1].replace(/[\p{Script=Han}]/gu, 'xx').length).toBeLessThanOrEqual(30)
  h.emit('session_shutdown')
})
it.each([
  [undefined, 80],
  [125, 125],
  [0, 0],
] as const)('animates only the footer dots at cadence %s', async (interval, ms) => {
  motion.spinnerInterval = interval
  const h = await setup(),
    sub = worker()
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'w' })
  const card = () => h.present({ type: 'toolCall', toolName: 'wait', id: 'w', isPartial: true }).compact.rows
  const glyph = () =>
    Array.from(
      h
        .line()
        .split(' · ')
        .find((s: string) => s.includes('actual')) as string,
    )[0]
  const first = glyph()
  const { activityFrames } = h.ctx.ui.theme.symbols
  expect(activityFrames).toContain(first)
  expect(card()[0][0].t).toMatch(/^ Sidekick/)
  vi.advanceTimersByTime(ms ? ms - 1 : 400)
  expect(glyph()).toBe(first)
  sub.emit('tool_execution_start', { toolName: 'read', toolCallId: 'r', args: { path: 'abc' } })
  vi.advanceTimersByTime(ms ? 1 : 400)
  if (ms) expect(glyph()).not.toBe(first)
  else expect(glyph()).toBe(first)
  expect(activityFrames).toContain(glyph())
  expect(card()[0][0].t).toMatch(/^ Sidekick/)
  expect(card()[1][0].t).toBe('')
  h.emit('session_shutdown')
})
it('keeps whole tool markers and styles when switching themes during a wait', async () => {
  const h = await setup(),
    sub = worker()
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'w' })
  for (const id of ['ok', 'failed', 'active']) {
    sub.emit('tool_execution_start', { toolName: 'read', toolCallId: id, args: { path: id } })
    if (id !== 'active')
      sub.emit('tool_execution_end', { toolName: 'read', toolCallId: id, isError: id === 'failed' })
  }
  for (const [running, success, error] of [
    ['⟳', '✔', '✘'],
    ['[~]', '[+]', '[-]'],
  ]) {
    h.ctx.ui.theme.symbols.symbol = (key: string) =>
      ({ 'status.running': running, 'status.success': success, 'status.error': error })[key]!
    vi.advanceTimersByTime(400)
    const rows = h.present({ type: 'toolCall', toolName: 'wait', id: 'w', isPartial: true }).compact.rows
    expect(rows[0][0].t.startsWith(running + ' Sidekick')).toBe(true)
    expect(rows[1][0]).toEqual({ t: success, s: 'success' })
    expect(rows[2][0]).toEqual({ t: error, s: 'error' })
    expect(rows[3][0].t).toBe(running)
  }
  h.emit('session_shutdown')
})
async function setup() {
  vi.useFakeTimers()
  const h = host()
  fusion(h.pi)
  await h.cmd('fusion', 'sidekick')
  await h.enter()
  const line = () => plain(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1] ?? '')
  const tool = { toolName: 'task', toolCallId: 't' }
  h.emit('turn_start')
  h.emit('before_subagent_spawn', { parentToolCallId: 't', agent: 'fusion-sidekick', itemIndex: 0 })
  h.running.push({ type: 'task', agentId: 'P', startTime: Date.now() })
  const row = { agent: 'fusion-sidekick', id: 'P', index: 0, resolvedModel: 'magpie/actual', cost: 0.2 }
  const progress = () =>
    h.emit('tool_execution_update', { ...tool, partialResult: { details: { progress: [row] } } })
  progress()
  return { ...h, row, progress, line, tool }
}
it('accepts terminal progress after an async acknowledgement only once', async () => {
  const h = await setup()
  h.emit('tool_execution_end', {
    ...h.tool,
    result: { details: { async: { jobId: 'P' }, progress: [h.row] } },
  })
  h.running.length = 0
  vi.advanceTimersByTime(250)
  const terminal = { ...h.row, status: 'completed', cost: 0.42, resolvedModel: 'magpie/resolved' }
  for (let i = 0; i < 2; i++)
    h.emit('tool_execution_update', { ...h.tool, partialResult: { details: { progress: [terminal] } } })
  expect(h.line()).toContain('resolved')
  expect(h.line()).not.toMatch(/\$|cost unknown/)
})
it('does not relight Lead until the last wait ends', async () => {
  const h = await setup()
  for (const id of ['w1', 'w2']) h.emit('tool_execution_start', { toolName: 'wait', toolCallId: id })
  h.emit('tool_execution_end', { toolName: 'wait', toolCallId: 'w1' })
  vi.advanceTimersByTime(1000)
  expect(h.line()).not.toContain('lead · 1s')
  h.emit('tool_execution_end', { toolName: 'wait', toolCallId: 'w2' })
  expect(h.line()).toContain('lead · 1s')
})
it('dims waiting lead and stops the clock when cancelled', async () => {
  const h = await setup()
  vi.advanceTimersByTime(1040)
  expect(h.line()).toContain('actual · 1s')
  h.emit('tool_execution_start', { toolName: 'wait', toolCallId: 'w' })
  expect(h.line()).not.toContain('lead · 1s')
  h.running.length = 0
  vi.advanceTimersByTime(200)
  expect(h.line()).not.toMatch(/\$|cost unknown/)
  expect(vi.getTimerCount()).toBe(0)
  await h.cmd('fusion', 'off')
  expect(h.line()).toBe('')
})
it('never shows costs in the footer and clears timers on off', async () => {
  const h = await setup()
  h.progress()
  h.running.length = 0
  h.emit('message_end', { message: { role: 'assistant', usage: { cost: { total: 0.1 } } } })
  h.emit('tool_execution_end', {
    ...h.tool,
    result: { details: { results: [{ ...h.row, usage: { cost: { total: 0.25 } } }] } },
  })
  expect(h.line()).not.toMatch(/\$|cost unknown/)
  h.emit('tool_execution_start', { toolName: 'write', args: { path: 'agent://P' } })
  expect(h.line()).not.toMatch(/\$|cost unknown/)
  await h.cmd('fusion', 'off')
  expect(vi.getTimerCount()).toBe(0)
})
