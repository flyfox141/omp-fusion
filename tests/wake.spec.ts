import { it, expect, vi, afterEach } from 'vitest'
import { host, roles } from './host.js'
import fusion from '../src/index.js'
afterEach(() => vi.useRealTimers())
async function pair(partnerId = 'Worker') {
  vi.useFakeTimers()
  const h = host()
  fusion(h.pi)
  await h.cmd('fusion', 'sidekick')
  await h.enter()
  h.emit('before_subagent_spawn', { agent: 'fusion-sidekick', parentToolCallId: 't', itemIndex: 0 })
  h.emit('tool_execution_end', {
    toolName: 'task',
    toolCallId: 't',
    result: { details: { async: { jobId: partnerId } } },
  })
  const worker = host()
  worker.ctx.agent = { kind: 'sub', id: partnerId, parentId: 'Main', name: 'fusion-sidekick' }
  fusion(worker.pi)
  const send = (path = 'agent://' + partnerId, isError = false) =>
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

it('keeps an active wait wake window when a Lead refresh arrives while busy', async () => {
  const h = await pair()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  h.running.push({ type: 'task', agentId: 'Worker' })
  h.send()
  h.running.length = 0
  let ready = false
  const waiting = Promise.resolve(h.wait()).then(() => (ready = true))
  await vi.advanceTimersByTimeAsync(5)
  expect(ready).toBe(false)
  roles.lead = 'magpie/lead2'
  h.emit('context', { messages: [] })
  await vi.advanceTimersByTimeAsync(5)
  expect(ready).toBe(false)
  h.worker.emit('turn_start')
  await vi.advanceTimersByTimeAsync(5)
  expect(ready).toBe(true)
  await waiting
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

it('suppresses repeated still-running notes for one active job regardless of elapsed time or requests', async () => {
  const h = await pair()
  const result = (text: string) =>
    h.emit('tool_result', { toolName: 'wait', input: {}, content: [{ type: 'text', text }] })
  const running = (job: string, elapsed = '4m5s', req = '91 req') =>
    '## Still Running (1)\n\n- `' + job + '` [task] — Worker — ' + elapsed + ' · ' + req
  h.running.push({ type: 'task', agentId: 'Worker', id: 'Worker-2-2', startTime: 1 })
  expect(result(running('Worker-2-2'))?.additionalContext).toContain('agent://Worker')
  expect(result(running('Worker-2-2', '9m8s', '180 req'))).toBeUndefined()
  expect(result('Wait interrupted by message.')).toBeUndefined()
  expect(result(running('Worker-2-2', '9m9s', '181 req'))).toBeUndefined()

  // A real user message or successful partner steering re-enables one note.
  h.emit('message_start', { message: { role: 'custom', customType: 'async-result' } })
  expect(result(running('Worker-2-2', '9m10s', '182 req'))).toBeUndefined()
  h.emit('message_start', { message: { role: 'user' } })
  expect(result(running('Worker-2-2', '9m11s', '183 req'))?.additionalContext).toContain('agent://Worker')
  expect(result(running('Worker-2-2', '9m12s', '184 req'))).toBeUndefined()
  h.send()
  expect(result(running('Worker-2-2', '9m13s', '185 req'))?.additionalContext).toContain('agent://Worker')
  expect(result(running('Worker-2-2', '9m14s', '186 req'))).toBeUndefined()
  h.send('agent://Worker', true)
  expect(result(running('Worker-2-2', '9m15s', '187 req'))).toBeUndefined()

  // A different job does not consume the partner's note state.
  h.running.push({ type: 'task', agentId: 'Other', id: 'Other', startTime: 2 })
  expect(result('## Still Running (2)\n\n- `Other` [task] — Other — 1s')).toBeUndefined()
  h.running.pop()

  // A new task or run identity gets one fresh note.
  h.running.push({ type: 'task', agentId: 'Worker', id: 'Worker-2-3', startTime: 3 })
  expect(result(running('Worker-2-3'))?.additionalContext).toContain('agent://Worker')
  expect(result(running('Worker-2-3', '1m', '4 req'))).toBeUndefined()

  // Missing-reply advice is independent of the still-running suppression.
  expect(
    h.emit('tool_result', {
      toolName: 'wait',
      input: {},
      content: [{ type: 'text', text: '`Worker` finished its turn without replying. Ask again.' }],
    })?.additionalContext,
  ).toContain('agent://Worker')
})

it('clears the still-running note on delivery, reset and session changes', async () => {
  const h = await pair()
  const result = (text: string, details?: object) =>
    h.emit('tool_result', {
      toolName: 'wait',
      input: {},
      content: [{ type: 'text', text }],
      details,
    })
  const running = '## Still Running (1)\n\n- `Worker-2-2` [task] — Worker — 4m5s'
  const completed =
    '## Completed (1)\n\n### Worker-2-2 [task] — completed\nLabel: Worker\nDelivery: delivered by this wait — it finished while you were waiting.'
  const delivered = {
    op: 'wait',
    jobs: [{ id: 'Worker-2-2', type: 'task', status: 'completed', label: 'Worker', agentUrlId: 'Worker' }],
  }
  h.running.push({ type: 'task', agentId: 'Worker', id: 'Worker-2-2', startTime: 1 })
  expect(result(running)?.additionalContext).toContain('agent://Worker')
  expect(result(running)).toBeUndefined()
  expect(result(completed, delivered)).toBeUndefined()
  expect(result(running)?.additionalContext).toContain('agent://Worker')
  h.emit('session_clear')
  expect(result(running)?.additionalContext).toContain('agent://Worker')
  expect(result(running)).toBeUndefined()
  h.emit('session_switch')
  expect(result(running)?.additionalContext).toContain('agent://Worker')
  await h.cmd('fusion', 'off')
  expect(result(running)).toBeUndefined()
})

it('explains genuine current-partner soft request budget cancellation receipts', async () => {
  const h = await pair('Sidekick-3')
  const error =
    'Wake turn was cancelled: Soft request budget exceeded (91 requests; budget 60). No answer was produced. See history://Sidekick-3 for details.'
  const receipt = [
    '## Completed (1)',
    '',
    '### Sidekick-3 [task] — failed',
    'Label: Sidekick-3',
    'Delivery: delivered by this wait — it finished while you were waiting.',
    'Error: ' + error,
  ].join('\n')
  const result = (text: string, details?: object) =>
    h.emit('tool_result', {
      toolName: 'wait',
      input: {},
      content: [{ type: 'text', text }],
      details,
    })
  const cancelled = {
    op: 'wait',
    jobs: [
      {
        id: 'Sidekick-3',
        type: 'task',
        status: 'failed',
        label: 'Sidekick-3',
        agentUrlId: 'Sidekick-3',
        errorText: error,
      },
    ],
  }
  const advice = result(receipt, cancelled)?.additionalContext
  expect(advice).toContain('history://Sidekick-3')
  expect(advice).toContain('soft request budget')
  expect(advice).toContain('partial report')
  expect(advice).not.toContain('No answer was produced')
  // Rendered text alone must not trigger; only structured current-partner receipts do.
  expect(result(receipt)).toBeUndefined()

  const other = await pair('Worker')
  const otherResult = (text: string, details?: object) =>
    other.emit('tool_result', {
      toolName: 'wait',
      input: {},
      content: [{ type: 'text', text }],
      details,
    })
  expect(otherResult(receipt, cancelled)).toBeUndefined()
  const variedError = error
    .replaceAll('Sidekick-3', 'Worker')
    .replace('91 requests; budget 60', '240 requests; budget 120')
  const varied = {
    op: 'wait',
    jobs: [
      {
        id: 'Worker-2',
        type: 'task',
        status: 'cancelled',
        label: 'Worker',
        agentUrlId: 'Worker',
        errorText: variedError,
      },
    ],
  }
  expect(otherResult(receipt.replaceAll('Sidekick-3', 'Worker'), varied)?.additionalContext).toContain(
    'narrower next step',
  )
  const similar = {
    op: 'wait',
    jobs: [
      {
        id: 'Worker-2',
        type: 'task',
        status: 'failed',
        label: 'Worker-2',
        errorText: variedError,
      },
    ],
  }
  expect(otherResult(receipt, similar)).toBeUndefined()
  const nested = [
    '## Completed (2)',
    '',
    '### Other [task] — completed',
    'Label: Other',
    '```json',
    '{"Note":"Error: Soft request budget exceeded (1 requests; budget 1)"}',
    '```',
    '',
    '### Worker-2 [task] — failed',
    'Label: Worker',
    'Error: ' + variedError,
  ].join('\n')
  const nestedDetails = {
    op: 'wait',
    jobs: [
      { id: 'Other', type: 'task', status: 'completed', label: 'Other', agentUrlId: 'Other' },
      {
        id: 'Worker-2',
        type: 'task',
        status: 'failed',
        label: 'Worker',
        agentUrlId: 'Worker',
        errorText: variedError,
      },
    ],
  }
  expect(otherResult(nested, nestedDetails)?.additionalContext).toContain('history://Worker')
})
