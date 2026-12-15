import { it, expect } from 'vitest'
import { host, profile } from './host.js'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import fusion from '../src/index.js'
function setup() {
  const h = host()
  fusion(h.pi)
  return h
}
it('shows current state and usage hints in the native palette', async () => {
  const h = setup()
  await h.cmd('fusion')
  expect(h.ctx.ui.select).not.toHaveBeenCalled()
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('setup')
  const list = h.complete.get('fusion')!
  expect(list('se')?.[0]).toMatchObject({ label: 'setup', hint: 'tup' })
  expect(list('setup ')).toBeNull()
  expect(list('keep')?.[0].state).toBe('off')
  await h.cmd('fusion', 'sidekick')
  expect(list('status')?.[0].state).toBe('off')
  await h.enter()
  expect(list('status')?.[0].state).toBe('on')
})
it('cancels pair selection without switching lead or activating Fusion', async () => {
  const h = setup()
  h.ctx.ui.select.mockResolvedValueOnce('magpie/worker').mockResolvedValueOnce(undefined)
  await h.cmd('fusion', 'setup')
  expect(h.ctx.ui.select).toHaveBeenCalledTimes(2)
  expect(h.setModel).not.toHaveBeenCalled()
  expect(h.entries).toHaveLength(0)
})
it('only activates on fusion/auto, and leaves normal models untouched', async () => {
  const h = setup()
  h.models.push({ provider: 'orchestrator', id: 'auto' })
  h.ctx.ui.select.mockResolvedValueOnce('magpie/lead')
  await h.cmd('fusion', 'setup')
  expect(h.setModel).not.toHaveBeenCalled()
  expect(JSON.stringify(h.ctx.ui.select.mock.calls)).not.toContain('fusion/auto')
  expect(JSON.stringify(h.ctx.ui.select.mock.calls)).not.toContain('orchestrator/auto')
  const prompt = () => h.emit('before_agent_start', { systemPrompt: ['host'] })
  expect(prompt()).toBeUndefined()
  await h.enter()
  expect(prompt().systemPrompt.length).toBeGreaterThan(1)
  await h.setModel(h.model)
  expect(prompt()).toBeUndefined()
  expect(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
  await h.enter()
  await h.cmd('fusion', 'off')
  expect(h.ctx.models.current()).toEqual(h.model)
})
it('shows cache and recorded Sidekick history and log', async () => {
  const h = setup()
  h.entries.push(
    { type: 'message', message: { role: 'assistant', usage: { cacheRead: 91, cacheWrite: 17 } } },
    {
      type: 'custom',
      customType: 'omp-fusion-lite.child',
      data: { id: 'Worker42', sidekick: 'magpie/worker' },
    },
  )
  await h.cmd('fusion', 'cache')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toMatch(/91.*17/)
  await h.cmd('fusion', 'history')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Worker42')
  await h.cmd('fusion', 'log 0')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('/fusion log [N]')
})
it('does not let offline fallback silently run the Lead as the worker', async () => {
  const h = setup()
  await h.cmd('fusion', 'sidekick')
  await h.enter()
  process.argv.push('--offline')
  try {
    expect(h.emit('before_subagent_spawn', { agent: 'fusion-sidekick' })).toMatchObject({ block: true })
    expect(h.emit('before_subagent_spawn', { agent: 'other' })).toBeUndefined()
  } finally {
    process.argv.pop()
  }
})
it('shows only the last N calls and excludes time spent generating a tool call', async () => {
  const h = setup()
  h.entries.push({
    type: 'custom',
    customType: 'omp-fusion-lite.child',
    data: { id: 'P', sidekick: 'magpie/worker' },
  })
  Object.assign(h.ctx.sessionManager, { getArtifactsDir: () => profile })
  const messages = [
    { role: 'toolResult', toolCallId: 'a', toolName: 'bash', timestamp: 1000 },
    {
      role: 'assistant',
      timestamp: 1000,
      content: [{ type: 'toolCall', id: 'b', arguments: { path: 'count.txt' } }],
    },
    { role: 'toolResult', toolCallId: 'b', toolName: 'read', timestamp: 23200 },
  ]
  writeFileSync(
    join(profile, 'P.jsonl'),
    messages
      .map((message) =>
        JSON.stringify({ type: 'message', timestamp: new Date(23000).toISOString(), message }),
      )
      .join('\n'),
  )
  await h.cmd('fusion', 'log 1')
  const text = h.ctx.ui.notify.mock.calls.at(-1)?.[0]
  expect(text).toContain('count.txt')
  expect(text).toContain('0.2s')
  expect(text).not.toContain('bash')
})
it('keeps native effort by default and scopes fast mode to this session and GLM partner', async () => {
  const h = setup(),
    s = setup()
  s.ctx.agent = { kind: 'sub', name: 'fusion-sidekick', id: 'P', parentId: 'Main' }
  s.model.id = 'group/glm-5.4'
  h.models[1].id = s.model.id
  h.ctx.ui.select.mockResolvedValueOnce('magpie/group/glm-5.4')
  await h.cmd('fusion', 'sidekick')
  await h.enter()
  const payload = { model: s.model.id, tools: [{}], reasoning_effort: 'low' }
  const send = () => s.emit('before_provider_request', { payload })
  expect(send()).toBeUndefined()
  await h.cmd('fusion', 'thinking fast')
  expect(send()).toEqual({ ...payload, reasoning_effort: 'none' })
  expect(payload.reasoning_effort).toBe('low')
  expect(h.emit('before_provider_request', { payload })).toBeUndefined()
  s.ctx.agent.name = 'other'
  expect(send()).toBeUndefined()
  s.ctx.agent.name = 'fusion-sidekick'
  s.ctx.localProtocolOptions.getSessionId = () => 'other'
  expect(send()).toBeUndefined()
  s.ctx.localProtocolOptions.getSessionId = () => 'test-root'
  await h.cmd('fusion', 'thinking native')
  expect(send()).toBeUndefined()
  await h.cmd('fusion', 'thinking fast')
  await h.cmd('fusion', 'off')
  expect(send()).toBeUndefined()
})
it('restores visibility preferences for this branch', async () => {
  const h = setup()
  await h.cmd('fusion', 'sidekick')
  h.ctx.ui.select.mockResolvedValueOnce('off').mockResolvedValueOnce('on')
  await h.cmd('fusion', 'ui')
  h.emit('session_start')
  expect(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
  expect(h.complete.get('fusion')!('ui')?.[0].state).toContain('hidden')
})
it('keeps paid request approval when invoked through the palette', async () => {
  const h = setup()
  h.ctx.ui.select.mockResolvedValueOnce('on')
  h.ctx.ui.confirm.mockResolvedValueOnce(false)
  await h.cmd('fusion', 'keepalive')
  expect(h.ctx.ui.confirm).toHaveBeenCalledOnce()
  expect(h.complete.get('fusion')!('keep')?.[0].state).toBe('off')
})
