import { it, expect } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { host, profile, roles } from './host.js'
import fusion from '../src/index.js'
it('keeps the footer clean and translates existing keepalive state when switching languages', async () => {
  const a = fresh()
  await a.cmd('fusion', 'sidekick')
  await a.enter()
  const line = () => a.ctx.ui.setStatus.mock.calls.at(-1)?.[1]
  expect(line()).toContain('worker')
  expect(line()).not.toContain('(configured)')
  await a.cmd('fusion', 'language zh')
  expect(line()).not.toContain('(配置)')
  await a.cmd('fusion', 'status')
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('未开启')
  await a.cmd('keepalive', 'off')
  await a.cmd('fusion', 'language en')
  await a.cmd('fusion', 'status')
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toMatch(/\p{Script=Han}/u)
})
it('imports missing roles once and keeps explicit role effort ahead of legacy settings', async () => {
  roles.sidekick = 'magpie/worker:high'
  writeFileSync(path(), JSON.stringify({ lead: 'magpie/lead', sidekick: 'magpie/lead', language: 'en' }))
  const a = fresh()
  await a.emit('session_start')
  await a.enter()
  expect(roles.lead).toBe('magpie/lead')
  expect(a.spawn().model).toEqual(['magpie/worker:high'])
  expect(JSON.parse(readFileSync(path(), 'utf8'))).toEqual({ language: 'en' })
  roles.sidekick = 'magpie/lead:low'
  roles.lead = 'magpie/worker:medium'
  await a.cmd('fusion', 'status')
  expect(a.spawn().model).toEqual(['magpie/lead:low'])
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('magpie/worker:medium')
  expect(a.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toMatch(/worker.*lead/)
})
it('falls back to task and smol only for unset roles and rejects recursion', async () => {
  Object.assign(roles, { task: 'magpie/lead:auto', smol: 'magpie/worker:low' })
  const h = fresh()
  await h.enter()
  expect(h.spawn().model).toEqual(['magpie/worker:low'])
  roles.sidekick = 'fusion/auto'
  expect(h.spawn().block).toBe(true)
  roles.sidekick = 'missing/model'
  expect(h.spawn().block).toBe(true)
  delete roles.sidekick
  roles.lead = 'fusion/auto'
  expect(h.spawn().block).toBe(true)
})
it('finishes an active job before adopting a new Sidekick role and releases the old ID', async () => {
  Object.assign(roles, { lead: 'magpie/lead:high', sidekick: 'magpie/worker:low' })
  const h = fresh()
  await h.enter()
  h.emit('before_subagent_spawn', { agent: 'fusion-sidekick', parentToolCallId: 'job', itemIndex: 0 })
  h.emit('tool_execution_end', {
    toolName: 'task',
    toolCallId: 'job',
    result: { details: { async: { jobId: 'Old' } } },
  })
  h.running.push({ type: 'task', agentId: 'Old' })
  roles.sidekick = 'magpie/lead:medium'
  await h.cmd('fusion', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('ID Old')
  h.running.length = 0
  expect(h.emit('before_agent_start', { systemPrompt: [] }).systemPrompt.join(' ')).not.toContain(
    'agent://Old',
  )
  expect(h.spawn().model).toEqual(['magpie/lead:medium'])
})
it('writes only the chosen partner and keeps the lead and its effort', async () => {
  Object.assign(roles, { lead: 'magpie/worker:high', sidekick: 'magpie/worker:low' })
  const h = fresh()
  h.ctx.ui.select.mockResolvedValueOnce('magpie/lead')
  await h.cmd('fusion', 'sidekick')
  expect(roles).toEqual({ lead: 'magpie/worker:high', sidekick: 'magpie/lead' })
  await h.enter()
  expect(h.spawn().model).toEqual(['magpie/lead'])
})
function fresh() {
  const h = host()
  fusion(h.pi)
  return { ...h, spawn: () => h.emit('before_subagent_spawn', { agent: 'fusion-sidekick' }) }
}
const path = () => join(profile, 'fusion.json')
it('restores the two full IDs in a fresh session without inheriting a child or consent', async () => {
  const a = fresh()
  a.ctx.ui.select.mockResolvedValueOnce('magpie/worker').mockResolvedValueOnce('magpie/lead')
  await a.cmd('fusion', 'setup')
  await a.cmd('keepalive', 'on')
  await a.cmd('fusion', 'off')
  const b = fresh()
  await b.emit('session_start')
  expect(b.setModel).not.toHaveBeenCalled()
  expect(b.spawn().block).toBe(true)
  await b.enter()
  expect(b.spawn().model).toEqual(['magpie/lead'])
  await b.cmd('fusion', 'status')
  expect(b.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Keepalive off')
  expect(b.entries).not.toContainEqual(expect.objectContaining({ customType: 'omp-fusion-lite.child' }))
  await a.emit('session_start')
  expect(a.spawn().block).toBe(true)
  await b.cmd('fusion', 'forget')
  const c = fresh()
  await c.emit('session_start')
  expect(c.spawn().block).toBe(true)
})
it('uses English by default and changes language immediately and on restart', async () => {
  const a = fresh()
  await a.cmd('fusion')
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).not.toMatch(/[\p{Script=Han}]/u)
  await a.cmd('fusion', 'language zh')
  await a.cmd('fusion')
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('子命令')
  const b = fresh()
  await b.cmd('fusion', 'status')
  expect(b.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('保活关闭')
  await b.cmd('fusion', 'language en')
  await b.cmd('fusion', 'status')
  expect(b.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Keepalive off')
})
it('keeps legacy fields and rejects an unavailable saved model', async () => {
  writeFileSync(path(), JSON.stringify({ lead: 'magpie/lead', sidekick: 'missing/id', workflow: 'direct' }))
  const a = fresh()
  await a.emit('session_start')
  expect(a.spawn().block).toBe(true)
  await a.cmd('fusion', 'sidekick')
  expect(JSON.parse(readFileSync(path(), 'utf8'))).toEqual({ workflow: 'direct' })
  expect(roles).toMatchObject({
    lead: 'magpie/lead',
    sidekick: 'magpie/worker',
  })
  const b = fresh()
  await b.emit('session_switch', { reason: 'new' })
  await b.enter()
  expect(b.spawn().model).toEqual(['magpie/worker'])
})
it('does not overwrite damaged settings or persist cancelled picks', async () => {
  writeFileSync(path(), '{')
  const a = fresh()
  await a.cmd('fusion', 'sidekick')
  expect(readFileSync(path(), 'utf8')).toBe('{')
  expect(a.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('fusion.json')
})
it('does not change a saved pair if the second selection is cancelled', async () => {
  const a = fresh()
  await a.cmd('fusion', 'sidekick')
  const saved = { ...roles }
  a.ctx.ui.select.mockResolvedValueOnce('magpie/worker').mockResolvedValueOnce(undefined)
  await a.cmd('fusion', 'setup')
  expect(roles).toEqual(saved)
})
