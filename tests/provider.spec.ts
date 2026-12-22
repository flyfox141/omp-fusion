/// <reference lib="es2024.promise" />
import { afterEach, expect, it, vi } from 'vitest'
import { host, roles } from './host.js'
import { createAssistantMessageEventStream, streamSimple } from '@oh-my-pi/pi-ai'
import fusion from '../src/index.js'

type Host = ReturnType<typeof host>
const sessions: Host[] = []
afterEach(() => {
  for (const h of sessions.splice(0)) h.emit('session_shutdown')
  vi.clearAllMocks()
})

async function start(lead = 'lead') {
  const h = host()
  sessions.push(h)
  h.ctx.localProtocolOptions.getSessionId = () => h.sessionId
  Object.assign(roles, { lead: 'magpie/' + lead, sidekick: 'magpie/worker' })
  fusion(h.pi)
  await h.enter()
  return h
}

function request(h: Host, sessionId = h.sessionId, signal?: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  vi.mocked(createAssistantMessageEventStream).mockReturnValueOnce({
    end: resolve,
    fail: reject,
  } as unknown as ReturnType<typeof createAssistantMessageEventStream>)
  vi.mocked(streamSimple).mockReturnValue([] as unknown as ReturnType<typeof streamSimple>)
  h.providers.get('fusion').streamSimple(h.auto, { messages: [] }, { sessionId, signal })
  return promise
}

it('refreshes Lead capabilities at equal limits and clears stale image settings', async () => {
  const h = await start()
  const selected = () => ({ ...h.auto, ...h.providers.get('fusion').models[0] })
  h.ctx.models.list = () => [...h.models, selected()]
  await h.setModel(selected())
  const vision = {
    imageCountBudget: 24, tokenizer: 'o200k', input: ['text', 'image'],
    snapcompactShape: { variant: '8on22-bw' }, supportsTools: true,
  }
  Object.assign(h.models[1], { ...selected(), id: 'worker', provider: 'magpie' }, vision)
  roles.lead = 'magpie/worker'
  await h.emit('before_agent_start', { systemPrompt: [] })
  expect(h.ctx.models.current()).toMatchObject(vision)
  roles.lead = 'magpie/lead'
  await h.emit('before_agent_start', { systemPrompt: [] })
  expect(h.ctx.models.current()).toMatchObject({ input: ['text'] })
  expect(selected().imageCountBudget).toBeUndefined()
})

it('keeps credentials and Lead selection local to each main session', async () => {
  const a = await start()
  const b = await start('worker')
  await request(a)
  expect(streamSimple).toHaveBeenCalledWith(
    a.model,
    expect.anything(),
    expect.objectContaining({ apiKey: 'key/magpie/lead' }),
  )
  await expect(request(a, b.sessionId)).rejects.toThrow('session')
  expect(b.ctx.modelRegistry.getApiKey).not.toHaveBeenCalled()
  a.emit('session_shutdown')
  await request(b)
  expect(streamSimple).toHaveBeenLastCalledWith(b.models[1], expect.anything(), expect.anything())
})

it('follows the parent through Plan approval and refuses retired IDs after a Scout exits', async () => {
  const h = await start()
  const scout = host()
  Object.assign(scout.ctx.agent, { kind: 'sub', name: 'scout' })
  scout.ctx.localProtocolOptions.getSessionId = () => h.sessionId
  scout.pi.registerProvider = h.pi.registerProvider
  scout.pi.unregisterProvider = h.pi.unregisterProvider
  fusion(scout.pi)
  await scout.emit('session_start')
  scout.emit('session_shutdown')
  h.ctx.sessionManager.getSessionId = () => 'approved'
  h.ctx.localProtocolOptions.getSessionId = () => 'approved'
  h.emit('session_switch')
  await request(h, 'approved')
  expect(h.ctx.modelRegistry.getApiKey).toHaveBeenCalledWith(h.model, 'approved', expect.anything())
  await expect(request(h)).rejects.toThrow('session')
  h.emit('session_shutdown')
  await expect(request(h, 'approved')).rejects.toThrow('Fusion')
  expect(streamSimple).toHaveBeenCalledTimes(1)
})

it('recovers after a cancelled request and an authentication failure', async () => {
  const h = await start()
  const controller = new AbortController()
  const first = request(h, h.sessionId, controller.signal)
  controller.abort()
  await expect(first).rejects.toThrow('Fusion')
  h.ctx.modelRegistry.getApiKey.mockResolvedValueOnce(undefined)
  await expect(request(h)).rejects.toThrow('authentication')
  await request(h, 'custom-cache-key')
  expect(streamSimple).toHaveBeenCalledTimes(1)
})

it('keeps the replacement provider live when the old instance shuts down late', async () => {
  const old = await start()
  const next = host()
  sessions.push(next)
  next.ctx.localProtocolOptions.getSessionId = () => old.sessionId
  fusion(next.pi)
  await next.enter()
  old.emit('session_shutdown')
  const scout = host()
  Object.assign(scout.ctx.agent, { kind: 'sub', name: 'scout' })
  scout.ctx.localProtocolOptions.getSessionId = () => old.sessionId
  fusion(scout.pi)
  await scout.emit('session_start')
  scout.emit('session_shutdown')
  await request(scout, next.sessionId)
  expect(next.ctx.modelRegistry.getApiKey).toHaveBeenCalledWith(next.model, next.sessionId, expect.anything())
  expect(old.ctx.modelRegistry.getApiKey).not.toHaveBeenCalled()
})

it('routes context-only Lead, effort and alias updates to the next provider request while busy', async () => {
  const h = await start()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  h.emit('before_subagent_spawn', { agent: 'fusion-sidekick', parentToolCallId: 'c', itemIndex: 0 })
  h.emit('tool_execution_end', {
    toolCallId: 'c',
    toolName: 'task',
    result: { details: { async: { jobId: 'Worker' } } },
  })
  h.running.push({ type: 'task', agentId: 'Worker' })
  roles.lead = 'magpie/lead2:high'
  h.emit('context', { messages: [] })
  await request(h)
  expect(streamSimple).toHaveBeenLastCalledWith(
    h.models[2],
    expect.anything(),
    expect.objectContaining({ model: h.models[2], reasoning: 'high', apiKey: 'key/magpie/lead2' }),
  )

  roles.lead = 'magpie/lead2:low'
  h.emit('message_start', { message: { role: 'user' } })
  await h.emit('before_agent_start', { systemPrompt: [] })
  await request(h)
  expect(streamSimple).toHaveBeenLastCalledWith(
    h.models[2],
    expect.anything(),
    expect.objectContaining({ model: h.models[2], reasoning: 'low' }),
  )

  roles.lead = '@primary'
  roles.primary = 'magpie/lead'
  await h.emit('before_agent_start', { systemPrompt: [] })
  roles.primary = 'magpie/lead2'
  h.emit('context', { messages: [] })
  await request(h)
  expect(streamSimple).toHaveBeenLastCalledWith(
    h.models[2],
    expect.anything(),
    expect.objectContaining({ model: h.models[2] }),
  )
})

it('keeps unchanged context syncs from replacing the route and still rejects superseded auth', async () => {
  const h = await start()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  const auth = Promise.withResolvers<string>()
  h.ctx.modelRegistry.getApiKey.mockReturnValueOnce(auth.promise)
  const pending = request(h)
  h.emit('context', { messages: [] })
  h.emit('turn_start')
  h.emit('context', { messages: [] })
  auth.resolve('key/magpie/lead')
  await pending
  expect(streamSimple).toHaveBeenCalledTimes(1)

  const staleAuth = Promise.withResolvers<string>()
  h.ctx.modelRegistry.getApiKey.mockReturnValueOnce(staleAuth.promise)
  const stale = request(h)
  roles.lead = 'magpie/lead2:low'
  h.emit('context', { messages: [] })
  staleAuth.resolve('old-key')
  await expect(stale).rejects.toThrow('Fusion')
  expect(streamSimple).toHaveBeenCalledTimes(1)

  await request(h)
  expect(streamSimple).toHaveBeenLastCalledWith(
    h.models[2],
    expect.anything(),
    expect.objectContaining({ model: h.models[2], reasoning: 'low' }),
  )
})

it('lets an already issued Lead stream finish after the Lead changes', async () => {
  const h = await start()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  const gate = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const pushed: unknown[] = []
  vi.mocked(createAssistantMessageEventStream).mockReturnValueOnce({
    push: (event: unknown) => pushed.push(event),
    end: done.resolve,
    fail: done.reject,
  } as unknown as ReturnType<typeof createAssistantMessageEventStream>)
  vi.mocked(streamSimple).mockReturnValueOnce(
    (async function* () {
      await gate.promise
      yield { type: 'start', partial: {} }
    })() as unknown as ReturnType<typeof streamSimple>,
  )
  const issued = h.providers.get('fusion').streamSimple(h.auto, { messages: [] }, { sessionId: h.sessionId })
  await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(1))
  roles.lead = 'magpie/lead2:low'
  h.emit('context', { messages: [] })
  gate.resolve()
  await done.promise
  expect(pushed).toHaveLength(1)
  expect(issued).toBeDefined()
})

it('stops routing to the old Lead when the Lead becomes unavailable', async () => {
  const h = await start()
  roles.lead = 'missing/model'
  h.emit('context', { messages: [] })
  await expect(request(h)).rejects.toThrow('Fusion')
  expect(streamSimple).not.toHaveBeenCalled()
})

it.each(['switch', 'shutdown', 'clear', 'model'])('rejects a pending request after %s', async (event) => {
  const h = await start()
  const auth = Promise.withResolvers<string>()
  h.ctx.modelRegistry.getApiKey.mockReturnValueOnce(auth.promise)
  const pending = request(h)
  if (event === 'model') await h.setModel({ provider: 'orchestrator', id: 'auto' })
  else if (event === 'shutdown') h.emit('session_shutdown')
  else if (event === 'clear') h.emit('session_clear')
  else {
    h.ctx.sessionManager.getSessionId = () => 'next'
    h.emit('session_switch')
  }
  auth.resolve('old-key')
  await expect(pending).rejects.toThrow('Fusion')
  expect(streamSimple).not.toHaveBeenCalled()
})
