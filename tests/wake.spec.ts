import { it, expect, vi, afterEach } from 'vitest'
import { host } from './host.js'
import fusion from '../src/index.js'
afterEach(() => vi.useRealTimers())
async function pair() {
  vi.useFakeTimers()
  const h = host()
  fusion(h.pi)
  await h.cmd('fusion', 'sidekick')
  await h.enter()
  h.emit('before_subagent_spawn', { agent: 'fusion-sidekick', parentToolCallId: 't', itemIndex: 0 })
  h.emit('tool_execution_end', {
    toolName: 'task',
    toolCallId: 't',
    result: { details: { async: { jobId: 'Worker' } } },
  })
  const worker = host()
  worker.ctx.agent = { kind: 'sub', id: 'Worker', parentId: 'Main', name: 'fusion-sidekick' }
  fusion(worker.pi)
  const send = (path = 'agent://Worker', isError = false) =>
    h.emit('tool_result', { toolName: 'write', input: { path }, content: [], isError })
  const wait = () => h.emit('tool_call', { toolName: 'wait', input: {} })
  return { ...h, send, wait, worker }
}
it('protects the registration gap independently of wait and then follows the snapshot', async () => {
  const h = await pair()
  const edit = () => h.emit('tool_call', { toolName: 'edit', input: { path: 'a.ts' } })
  const spawn = () => h.emit('before_subagent_spawn', { agent: 'fusion-sidekick' })
  h.send('agent://Worker', true)
  expect(edit()).toBeUndefined()
  h.send()
  expect(edit()?.block).toBe(true)
  const waiting = h.wait()
  await vi.advanceTimersByTimeAsync(999)
  expect(edit()?.block).toBe(true)
  expect(spawn()?.block).toBe(true)
  await h.cmd('fusion', 'restart')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[1]).toBe('warning')
  await vi.advanceTimersByTimeAsync(1)
  await waiting
  expect(edit()).toBeUndefined()
  h.running.push({ type: 'task', agentId: 'Worker' })
  expect(edit()?.block).toBe(true)
  expect(spawn()?.block).toBe(true)
  h.running.length = 0
  h.send()
  h.emit('session_switch')
  expect(spawn()?.model).toEqual(['magpie/worker'])
})

it('lets the revived worker start before native wait checks for its job', async () => {
  const h = await pair()
  h.send()
  let ready = false
  const waiting = Promise.resolve(h.wait()).then(() => (ready = true))
  await vi.advanceTimersByTimeAsync(5)
  expect(ready).toBe(false)
  h.worker.ctx.localProtocolOptions.getSessionId = () => 'unrelated'
  h.worker.emit('turn_start')
  await vi.advanceTimersByTimeAsync(5)
  expect(ready).toBe(false)
  h.worker.ctx.localProtocolOptions.getSessionId = () => 'test-root'
  h.running.push({ type: 'task', agentId: 'Worker' })
  h.worker.emit('turn_start')
  await vi.advanceTimersByTimeAsync(5)
  expect(ready).toBe(true)
  await waiting
  expect(vi.getTimerCount()).toBe(0)
})
it('never delays initial waits, failed sends, other agents or already running jobs', async () => {
  const h = await pair()
  expect(h.wait()).toBeUndefined()
  h.send('agent://Other')
  expect(h.wait()).toBeUndefined()
  h.send('agent://Worker', true)
  expect(h.wait()).toBeUndefined()
  h.running.push({ type: 'task', agentId: 'Worker' })
  h.send()
  expect(h.wait()).toBeUndefined()
})
it.each(['timeout', 'session_switch', 'session_shutdown', 'off'])(
  'releases a missing wake on %s',
  async (reason) => {
    const h = await pair()
    h.send()
    let ready = false
    Promise.resolve(h.wait()).then(() => (ready = true))
    await vi.advanceTimersByTimeAsync(5)
    expect(ready).toBe(false)
    if (reason === 'off') await h.cmd('fusion', 'off')
    else if (reason !== 'timeout') h.emit(reason)
    await vi.advanceTimersByTimeAsync(reason === 'timeout' ? 1000 : 5)
    expect(ready).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  },
)
it('distinguishes a still-running partner from an interrupt, another job or a completed delivery', async () => {
  const h = await pair()
  const waitResult = (text: string) =>
    h.emit('tool_result', { toolName: 'wait', input: {}, content: [{ type: 'text', text }] })
  const running =
    '## Still Running (1)\n\n- ' +
    String.fromCharCode(96) +
    'Worker' +
    String.fromCharCode(96) +
    ' [task] — Worker — 4m5s'
  h.running.push({ type: 'task', agentId: 'Worker' })
  expect(waitResult('Wait interrupted by message.')).toBeUndefined()
  expect(waitResult(running.replaceAll('Worker', 'Other'))).toBeUndefined()
  expect(waitResult('## Completed (1)\n' + running)).toBeUndefined()
  expect(waitResult(running)?.additionalContext).toContain('agent://Worker')
  h.running.length = 0
  expect(waitResult(running)).toBeUndefined()
})
it('preserves the warning and points only this partner to the published answer', async () => {
  const h = await pair()
  const warn = (id: string) =>
    h.emit('tool_result', {
      toolName: 'wait',
      input: {},
      content: [
        {
          type: 'text',
          text: '`' + id + '` finished its turn without replying. Ask again, or finish without the answer.',
        },
      ],
    })
  expect(warn('Other')).toBeUndefined()
  expect(warn('Worker')?.additionalContext).toContain('agent://Worker')
  await h.cmd('fusion', 'off')
  expect(warn('Worker')).toBeUndefined()
})
