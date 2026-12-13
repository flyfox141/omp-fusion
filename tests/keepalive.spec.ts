import { describe, expect, it } from 'vitest'
import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@oh-my-pi/pi-ai'
import { createForwarder } from '../src/forwarder.js'
import { CacheKeepalive, KEEPALIVE_ATTEMPTS, KEEPALIVE_INTERVAL_MS, KEEPALIVE_PROMPT } from '../src/host/keepalive.js'
import type { KeepaliveClock, KeepaliveContext, KeepaliveSample } from '../src/host/keepalive.js'
import type { CacheMode } from '../src/host/cache-defaults.js'
import type { LeadUsage } from '../src/provider.js'

const lead = { id: 'workhorse', provider: 'magpie', cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 }, contextWindow: 200_000 } as Model<Api>
const otherLead = { id: 'other', provider: 'magpie' } as Model<Api>
const pseudo = { id: 'auto', provider: 'fusion' } as Model<Api>

class FakeClock implements KeepaliveClock {
  time = 0
  readonly timers: { at: number; callback: () => void; cancelled: boolean }[] = []

  now(): number { return this.time }

  schedule(callback: () => void, delayMs: number): () => void {
    const timer = { at: this.time + delayMs, callback, cancelled: false }
    this.timers.push(timer)
    return () => { timer.cancelled = true }
  }

  async advance(ms: number): Promise<void> {
    const end = this.time + ms
    for (;;) {
      const next = this.timers.filter(timer => !timer.cancelled && timer.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      this.timers.splice(this.timers.indexOf(next), 1)
      this.time = next.at
      next.callback()
      for (let turn = 0; turn < 12; turn++) await Promise.resolve()
    }
    this.time = end
  }
}

class FakeOuter {
  readonly events: AssistantMessageEvent[] = []
  readonly finished: Promise<void>
  #resolve!: () => void
  #reject!: (error: unknown) => void

  constructor() {
    // The ES2023 lib has no Promise.withResolvers, so the executor assigns the stored resolvers.
    this.finished = new Promise<void>((resolve, reject) => {
      this.#resolve = resolve
      this.#reject = reject
    })
  }

  push(event: AssistantMessageEvent): void { this.events.push(event) }
  end(): void { this.#resolve() }
  fail(error: unknown): void { this.#reject(error) }
  result(): Promise<void> { return this.finished }
}

interface StreamCall { model: Model<Api>; context: Context; options?: SimpleStreamOptions }

const asStream = (stream: FakeOuter): AssistantMessageEventStream => stream as unknown as AssistantMessageEventStream

const done = (usage: unknown): AssistantMessageEvent => ({
  type: 'done', reason: 'stop', message: { provider: 'magpie', model: 'workhorse', usage },
} as unknown as AssistantMessageEvent)

const failed = (usage?: unknown): AssistantMessageEvent => ({
  type: 'error', reason: 'error', error: { provider: 'magpie', model: 'workhorse', ...(usage ? { usage } : {}) },
} as unknown as AssistantMessageEvent)

const usage = (cacheRead: number, input = 1_000) => ({ input, output: 5, cacheRead, cost: { total: 0.01 } })

const harness = () => {
  const clock = new FakeClock()
  const calls: StreamCall[] = []
  const recorded: LeadUsage[] = []
  const samples: { provider: string; sample: KeepaliveSample }[] = []
  let reply: (call: StreamCall) => AssistantMessageEvent[] = () => []
  let context: KeepaliveContext = { main: true, waiting: true, taskId: 'task-1' }
  let mode: CacheMode = 'auto'
  let intervalSeconds = 1
  let current: Model<Api> | undefined = lead
  const stream = (model: Model<Api>, streamContext: Context, options?: SimpleStreamOptions): AssistantMessageEventStream => {
    const call = { model, context: streamContext, options }
    calls.push(call)
    const events = reply(call)
    let index = 0
    return {
      [Symbol.asyncIterator]: () => ({
        next: async () => (index < events.length ? { value: events[index++]!, done: false } : { value: undefined as never, done: true }),
      }),
    } as unknown as AssistantMessageEventStream
  }
  const keepalive = new CacheKeepalive({
    getLead: () => current,
    stream,
    policy: () => ({ mode, intervalSeconds }),
    context: () => context,
    onUsage: value => { recorded.push(value) },
    observe: (model, sample) => { samples.push({ provider: model.provider, sample }) },
  }, clock)
  const forward = createForwarder({
    getLead: () => current,
    createStream: () => asStream(new FakeOuter()),
    stream,
    keepalive,
  })
  const request = async (requestUsage: unknown, signal?: AbortSignal): Promise<void> => {
    reply = () => [done(requestUsage)]
    const outer = forward(pseudo, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, { maxTokens: 1024, temperature: 0.2, reasoning: 'high', signal } as SimpleStreamOptions)
    await (outer as unknown as FakeOuter).result()
  }
  const pingReply = (pingUsage: unknown) => { reply = () => [done(pingUsage)] }
  return {
    clock, calls, recorded, samples, keepalive, request, pingReply,
    setContext(next: KeepaliveContext) { context = next },
    setMode(next: CacheMode) { mode = next },
    setLead(next: Model<Api> | undefined) { current = next },
    setPingReply(next: (call: StreamCall) => AssistantMessageEvent[]) { reply = next },
  }
}

describe('cache keepalive', () => {
  it('keeps the measured constants', () => {
    expect(KEEPALIVE_INTERVAL_MS).toBe(285_000)
    expect(KEEPALIVE_PROMPT).toBe('Reply OK')
    expect(KEEPALIVE_ATTEMPTS).toBe(11)
  })

  it('auto arms only after a request reported a cache read', async () => {
    const harnessed = harness()
    await harnessed.request(usage(0))
    expect(harnessed.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'no-cache-evidence' })
    await harnessed.clock.advance(1_000)
    expect(harnessed.calls).toHaveLength(1)
  })

  it('on arms without cache evidence; off never arms', async () => {
    const on = harness()
    on.setMode('on')
    await on.request(usage(0))
    expect(on.keepalive.snapshot()).toMatchObject({ mode: 'on', state: 'scheduled', seconds: 1 })
    on.pingReply(usage(500))
    await on.clock.advance(1_000)
    expect(on.calls).toHaveLength(2)

    const off = harness()
    off.setMode('off')
    await off.request(usage(50))
    expect(off.keepalive.snapshot()).toMatchObject({ mode: 'off', state: 'off' })
    await off.clock.advance(1_000)
    expect(off.calls).toHaveLength(1)
  })

  it('auto arms on a cache read and sends the ping at the interval, not before', async () => {
    const harnessed = harness()
    await harnessed.request(usage(50))
    expect(harnessed.keepalive.snapshot()).toMatchObject({ state: 'scheduled', seconds: 1 })
    await harnessed.clock.advance(999)
    expect(harnessed.calls).toHaveLength(1)
    harnessed.pingReply(usage(40_000, 20))
    await harnessed.clock.advance(1)
    expect(harnessed.calls).toHaveLength(2)
    expect(harnessed.keepalive.snapshot()).toMatchObject({ state: 'scheduled', seconds: 1 })
  })

  it('sends a ping only while the Lead waits, not when idle and not without a work order', async () => {
    const idle = harness()
    await idle.request(usage(50))
    idle.setContext({ main: true, waiting: false, taskId: 'task-1' })
    await idle.clock.advance(1_000)
    expect(idle.calls).toHaveLength(1)
    expect(idle.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'inactive' })

    const noTask = harness()
    await noTask.request(usage(50))
    noTask.setContext({ main: true, waiting: true })
    await noTask.clock.advance(1_000)
    expect(noTask.calls).toHaveLength(1)
    expect(noTask.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'inactive' })

    const child = harness()
    child.setContext({ main: false, waiting: true, taskId: 'task-1' })
    await child.request(usage(50))
    expect(child.keepalive.snapshot()).toMatchObject({ state: 'idle' })
    await child.clock.advance(1_000)
    expect(child.calls).toHaveLength(1)
  })

  it('pings the same context and options with only Reply OK, maxTokens 1 and the Lead model added', async () => {
    const harnessed = harness()
    const signal = new AbortController().signal
    await harnessed.request(usage(50), signal)
    harnessed.pingReply(usage(40_000, 20))
    await harnessed.clock.advance(1_000)
    expect(harnessed.calls).toHaveLength(2)
    const [real, ping] = harnessed.calls
    expect(ping!.model).toBe(lead)
    expect((ping!.options as { model?: Model<Api> }).model).toBe(lead)
    expect(ping!.options?.maxTokens).toBe(1)
    expect(ping!.options?.temperature).toBe(0.2)
    expect(ping!.options?.reasoning).toBe('high')
    expect(ping!.options?.signal).not.toBe(signal)
    expect(ping!.context.messages.slice(0, -1)).toEqual(real!.context.messages)
    expect(ping!.context.messages.at(-1)).toMatchObject({ role: 'user', content: KEEPALIVE_PROMPT })
    expect(real!.context.messages.at(-1)).toMatchObject({ content: 'hello' })
  })

  it('keeps a request that cannot be cloned: tools, hooks and key resolvers stay by reference', async () => {
    const harnessed = harness()
    const tool = { name: 'read', description: 'reads a file', parameters: {}, execute: () => ({ content: [], details: {} }) }
    const resolver = () => 'key'
    const context = { messages: [{ role: 'user', content: 'hello', timestamp: 0 }], tools: [tool] } as unknown as Context
    const options = { temperature: 0.2, apiKey: { value: 'key', resolver } } as unknown as SimpleStreamOptions
    // A real request failed on exactly this: the copy threw before the request was sent.
    expect(() => structuredClone(context)).toThrow()
    const finish = harnessed.keepalive.requestStarted({ lead, context, options })
    const sample: LeadUsage = { provider: 'magpie', model: 'workhorse', input: 1_000, output: 5, cacheRead: 50, usd: '0.01' }
    finish({ ok: true, aborted: false, usage: sample })
    harnessed.pingReply(usage(40_000))
    await harnessed.clock.advance(1_000)
    const ping = harnessed.calls.at(-1)!
    expect(ping.context.tools?.[0]).toBe(tool)
    expect((ping.options as unknown as { apiKey: { resolver: unknown } }).apiKey.resolver).toBe(resolver)
    expect(ping.context.messages.at(-1)).toMatchObject({ role: 'user', content: KEEPALIVE_PROMPT })
  })

  it('copies the request when it starts, so later host mutation cannot change the ping', async () => {
    const harnessed = harness()
    const context: Context = { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }
    const options = { temperature: 0.2, reasoning: 'high' } as SimpleStreamOptions
    const finish = harnessed.keepalive.requestStarted({ lead, context, options })
    context.messages.push({ role: 'user', content: 'mutated after start', timestamp: 0 })
    options.temperature = 0.9
    const sample: LeadUsage = { provider: 'magpie', model: 'workhorse', input: 1_000, output: 5, cacheRead: 50, usd: '0.01' }
    finish({ ok: true, aborted: false, usage: sample })
    harnessed.pingReply(usage(40_000))
    await harnessed.clock.advance(1_000)
    const ping = harnessed.calls.at(-1)!
    expect(ping.context.messages).toEqual([
      { role: 'user', content: 'hello', timestamp: 0 },
      expect.objectContaining({ role: 'user', content: KEEPALIVE_PROMPT }),
    ])
    expect(ping.options?.temperature).toBe(0.2)
    expect(ping.options?.reasoning).toBe('high')
  })

  it('records a ping as keepalive Lead usage and as ping evidence', async () => {
    const harnessed = harness()
    await harnessed.request(usage(50, 1_000))
    harnessed.pingReply(usage(40_000, 20))
    await harnessed.clock.advance(1_000)
    expect(harnessed.recorded).toHaveLength(1)
    expect(harnessed.recorded[0]).toMatchObject({ provider: 'magpie', model: 'workhorse', input: 20, output: 5, cacheRead: 40_000, usd: '0.01', keepalive: true })
    expect(harnessed.samples).toHaveLength(1)
    expect(harnessed.samples[0]!.sample).toMatchObject({ ping: true, hit: true, cacheRead: 40_000, input: 20 })
  })

  it('neither arms nor replaces a series while a compaction side request runs', async () => {
    const harnessed = harness()
    await harnessed.request(usage(50))
    expect(harnessed.keepalive.snapshot()).toMatchObject({ state: 'scheduled', seconds: 1 })
    harnessed.setContext({ main: true, waiting: true, taskId: 'task-1', sideRequest: true })
    await harnessed.request(usage(50))
    expect(harnessed.keepalive.snapshot()).toMatchObject({ state: 'scheduled', seconds: 1 })
    expect(harnessed.calls).toHaveLength(2)
    harnessed.setContext({ main: true, waiting: true, taskId: 'task-1' })
    harnessed.pingReply(usage(40_000))
    await harnessed.clock.advance(1_000)
    expect(harnessed.calls).toHaveLength(3)
    await harnessed.request(usage(50))
    expect(harnessed.keepalive.snapshot()).toMatchObject({ state: 'scheduled', seconds: 1 })
  })

  it('stops the series when a new request replaces it', async () => {
    const harnessed = harness()
    await harnessed.request(usage(50))
    await harnessed.clock.advance(500)
    await harnessed.request(usage(50))
    harnessed.pingReply(usage(40_000))
    await harnessed.clock.advance(500)
    expect(harnessed.calls).toHaveLength(2) // both real requests, no ping at the first request's deadline
    await harnessed.clock.advance(500)
    expect(harnessed.calls).toHaveLength(3)
  })

  it('stops on a failed ping, the attempt limit, an abort, a lead change, a task change and shutdown', async () => {
    const failed = harness()
    await failed.request(usage(50))
    failed.setPingReply(() => [failedEvent])
    await failed.clock.advance(1_000)
    expect(failed.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'request-failed' })

    const limited = harness()
    limited.setMode('on')
    await limited.request(usage(0))
    limited.pingReply(usage(1_000))
    for (let attempt = 0; attempt < KEEPALIVE_ATTEMPTS; attempt++) await limited.clock.advance(1_000)
    expect(limited.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'attempt-limit', attempts: 11, successes: 11 })
    expect(limited.calls).toHaveLength(1 + KEEPALIVE_ATTEMPTS)

    const aborted = harness()
    const controller = new AbortController()
    await aborted.request(usage(50), controller.signal)
    controller.abort()
    expect(aborted.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'aborted' })
    await aborted.clock.advance(1_000)
    expect(aborted.calls).toHaveLength(1)

    const changed = harness()
    await changed.request(usage(50))
    changed.setLead(otherLead)
    await changed.clock.advance(1_000)
    expect(changed.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'lead-changed' })

    const moved = harness()
    await moved.request(usage(50))
    moved.setContext({ main: true, waiting: true, taskId: 'task-2' })
    await moved.clock.advance(1_000)
    expect(moved.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'task-changed' })

    const shutdown = harness()
    await shutdown.request(usage(50))
    shutdown.keepalive.close()
    expect(shutdown.keepalive.snapshot()).toMatchObject({ state: 'stopped', stopReason: 'shutdown' })
    await shutdown.clock.advance(1_000)
    expect(shutdown.calls).toHaveLength(1)
  })
})

const failedEvent: AssistantMessageEvent = failed()
