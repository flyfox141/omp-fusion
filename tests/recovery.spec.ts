import { expect, it } from 'vitest'
import { host } from './host.js'
import fusion from '../src/index.js'
const bad = '中文 test � Δ שלום русский 한글 مرحبا ' + '混合文字 abc '.repeat(40) + '�'
async function pair() {
  const h = host()
  fusion(h.pi)
  await h.cmd('fusion', 'sidekick')
  await h.enter()
  const spawn = (id: string) =>
    h.emit('before_subagent_spawn', { agent: 'fusion-sidekick', parentToolCallId: id, itemIndex: 0 })
  function bind(id: string) {
    h.emit('tool_execution_end', {
      toolName: 'task',
      toolCallId: id,
      result: { details: { async: { jobId: id } } },
    })
    const s = host()
    s.ctx.agent = { kind: 'sub', name: 'fusion-sidekick', id, parentId: 'Main' }
    fusion(s.pi)
    return s
  }
  spawn('P')
  const s = bind('P')
  const send = (id: string) => h.emit('tool_call', { toolName: 'write', input: { path: 'agent://' + id } })
  return { h, s, spawn, bind, send }
}
function reply(s: ReturnType<typeof host>, text = bad, stopReason = 'stop') {
  return s.emit('assistant_message', {
    message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] },
  })
}
it('isolates a bad final answer and permits one fresh writer after the old one stops', async () => {
  const { h, s, spawn, bind, send } = await pair()
  h.running.push({ type: 'task', agentId: 'P' })
  const result = reply(s)
  expect(result.content[0].text).toContain('fresh')
  expect(JSON.stringify(result)).not.toContain(bad)
  expect(JSON.stringify(s.entries)).toContain(bad)
  expect(send('P')?.block).toBe(true)
  expect(send('Other')).toBeUndefined()
  expect(spawn('Next')?.block).toBe(true)
  h.running.length = 0
  expect(spawn('Next').model).toEqual(['magpie/worker'])
  expect(spawn('Extra').block).toBe(true)
  const next = bind('Next')
  expect(reply(next).content[0].text).toContain('take over')
  expect(spawn('More').block).toBe(true)
  h.emit('session_tree')
  expect(spawn('More').block).toBe(true)
  expect(send('P').block).toBe(true)
  await h.cmd('fusion', 'restart')
  expect(spawn('Manual').model).toEqual(['magpie/worker'])
})
it('leaves ordinary output, code, cancellation and unrelated agents alone', async () => {
  const { s, h, send } = await pair()
  for (const t of [
    '中文 English Δ русский שלום مرحبا'.repeat(25),
    'print("��")'.repeat(60),
    '~~~text\n' + bad + '\n~~~',
  ])
    expect(reply(s, t)).toBeUndefined()
  expect(reply(s, bad, 'aborted')).toBeUndefined()
  expect(reply(s, bad, 'toolUse')).toBeUndefined()
  s.ctx.agent.id = 'Other'
  expect(reply(s)).toBeUndefined()
  s.ctx.agent.id = 'P'
  await h.cmd('fusion', 'recovery off')
  expect(reply(s)).toBeUndefined()
  expect(send('P')).toBeUndefined()
})
it('isolates runaway sentences and resets the budget only on new user input', async () => {
  const { s, h, spawn, bind } = await pair()
  expect(reply(s, 'I will now try again. '.repeat(30)).content[0].text).toContain('fresh')
  spawn('Second')
  reply(bind('Second'))
  expect(spawn('TooMany').block).toBe(true)
  h.emit('agent_end')
  h.emit('message_start', { message: { role: 'custom', customType: 'async-result' } })
  const call = (agent: string) => h.emit('tool_call', { toolName: 'task', input: { tasks: [{ agent }] } })
  expect(call('fusion-sidekick')?.block).toBe(true)
  expect(call('reviewer')).toBeUndefined()
  h.emit('message_start', { message: { role: 'user' } })
  expect(spawn('Separate').model).toEqual(['magpie/worker'])
})
it('keeps the running partner on manual restart and retires it when idle', async () => {
  const { h, send } = await pair()
  h.running.push({ type: 'task', agentId: 'P' })
  await h.cmd('fusion', 'restart')
  expect(send('P')).toBeUndefined()
  h.running.length = 0
  await h.cmd('fusion', 'restart')
  h.emit('session_tree')
  expect(send('P').block).toBe(true)
  expect(h.emit('before_agent_start', { systemPrompt: [] }).systemPrompt.join(' ')).not.toContain(
    'Current partner: agent://P',
  )
})
it('charges only accepted replacements and preserves the budget across in-flight user input', async () => {
  const { h, s, spawn, bind } = await pair()
  reply(s)
  spawn('Failed')
  h.emit('tool_execution_end', { toolName: 'task', toolCallId: 'Failed', isError: true })
  expect(spawn('Replacement')?.model).toEqual(['magpie/worker'])
  h.emit('message_start', { message: { role: 'user' } })
  expect(spawn('Duplicate')?.block).toBe(true)
  const next = bind('Replacement')
  h.emit('tool_result', { toolName: 'write', input: { path: 'agent://Replacement' }, isError: false })
  h.emit('message_start', { message: { role: 'user' } })
  expect(reply(next).content[0].text).toContain('take over')
  expect(spawn('Again')?.block).toBe(true)
})
it('recognizes a successful replacement and restores ordinary follow-ups', async () => {
  const { s, h, spawn, bind, send } = await pair()
  reply(s)
  spawn('New')
  const fresh = bind('New')
  expect(reply(fresh, 'Tests passed.')).toBeUndefined()
  expect(send('New')).toBeUndefined()
  expect(send('P').block).toBe(true)
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('recovered')
})
