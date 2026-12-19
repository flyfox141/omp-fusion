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
