import { describe, expect, it } from 'vitest'
import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Model, SimpleStreamOptions } from '@oh-my-pi/pi-ai'
import { createForwarder } from '../src/forwarder.js'
import type { LeadUsage } from '../src/provider.js'

const lead = { id: 'workhorse', provider: 'magpie' } as Model<Api>
const pseudo = { id: 'auto', provider: 'fusion' } as Model<Api>

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown }

/** Minimal stand-in for the host stream: an event list, an iterator over it, and a result promise. */
class FakeStream {
  readonly events: AssistantMessageEvent[] = []
  #outcome: Outcome | undefined
  #waiters: ((outcome: Outcome) => void)[] = []

  push(event: AssistantMessageEvent): void { this.events.push(event) }

  end(result?: unknown): void { this.#settle({ ok: true, value: result ?? this.events.at(-1) }) }

  fail(error: unknown): void { this.#settle({ ok: false, error }) }

  result(): Promise<unknown> {
    const outcome = this.#outcome
    if (outcome) return outcome.ok ? Promise.resolve(outcome.value) : Promise.reject(outcome.error)
    return new Promise<unknown>((resolve, reject) => {
      this.#waiters.push(settled => (settled.ok ? resolve(settled.value) : reject(settled.error)))
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
    const events = [...this.events]
    let index = 0
    return {
      next: async () => {
        if (index < events.length) return { value: events[index++]!, done: false }
        // A failed stream rejects its iterator, like the host's EventStream.
        const outcome = this.#outcome
        if (outcome && !outcome.ok) throw outcome.error
        return { value: undefined as never, done: true }
      },
    }
  }

  #settle(outcome: Outcome): void {
    if (this.#outcome) return
    this.#outcome = outcome
    for (const waiter of this.#waiters.splice(0)) waiter(outcome)
  }
}

const asStream = (stream: FakeStream): AssistantMessageEventStream => stream as unknown as AssistantMessageEventStream

const done = (usage: unknown): AssistantMessageEvent => ({
  type: 'done', reason: 'stop', message: { provider: 'magpie', model: 'workhorse', usage },
} as unknown as AssistantMessageEvent)

describe('forwarder', () => {
  it('fails the stream with a configuration message when no Lead resolves', async () => {
    const outer = new FakeStream()
    const forward = createForwarder({
      getLead: () => undefined,
      createStream: () => asStream(outer),
      stream: () => { throw new Error('must not be called') },
    })
    forward(pseudo, { messages: [] })
    await expect(outer.result()).rejects.toThrow(/modelRoles\.lead/)
  })

  it('replaces the pseudo-model in the options so the inner call targets the Lead', () => {
    const outer = new FakeStream()
    let seen: { model: Model<Api>; options?: SimpleStreamOptions } | undefined
    const forward = createForwarder({
      getLead: () => lead,
      createStream: () => asStream(outer),
      stream: (model, _context, options) => { seen = { model, options }; return asStream(new FakeStream()) },
    })
    forward(pseudo, { messages: [] }, { model: pseudo, maxTokens: 1024 } as SimpleStreamOptions)
    expect(seen?.model).toBe(lead)
    expect((seen?.options as { model?: unknown }).model).toBe(lead)
    expect(seen?.options?.maxTokens).toBe(1024)
  })

  it('pushes every inner event unchanged and reports the Lead usage of a completed turn', async () => {
    const outer = new FakeStream()
    const inner = new FakeStream()
    const usage: LeadUsage[] = []
    const events: AssistantMessageEvent[] = [
      { type: 'start', partial: {} as never },
      { type: 'text_delta', contentIndex: 0, delta: 'hi', partial: {} as never },
      done({ input: 10, output: 2, cacheRead: 5, cost: { total: 0.25 } }),
    ]
    for (const event of events) inner.push(event)
    const forward = createForwarder({
      getLead: () => lead,
      createStream: () => asStream(outer),
      stream: () => asStream(inner),
      onUsage: record => usage.push(record),
    })
    forward(pseudo, { messages: [] })
    await outer.result()
    expect(outer.events).toEqual(events)
    expect(usage).toEqual([{ provider: 'magpie', model: 'workhorse', input: 10, output: 2, cacheRead: 5, usd: '0.25' }])
  })

  it('streams the Lead request even when the keepalive hook throws', async () => {
    const outer = new FakeStream()
    const inner = new FakeStream()
    inner.push(done({ input: 10, output: 2, cacheRead: 5, cost: { total: 0.25 } }))
    const forward = createForwarder({
      getLead: () => lead,
      createStream: () => asStream(outer),
      stream: () => asStream(inner),
      // A real session threw this from the keepalive's copy of the request; it took every Lead request down.
      keepalive: { requestStarted: () => { throw new Error('The object can not be cloned.') } },
    })
    forward(pseudo, { messages: [] })
    await outer.result()
    expect(outer.events.map(event => event.type)).toEqual(['done'])
  })

  it('ends the outer stream with the same error when the inner call fails', async () => {
    const outer = new FakeStream()
    const inner = new FakeStream()
    inner.fail(new Error('provider exploded'))
    const forward = createForwarder({ getLead: () => lead, createStream: () => asStream(outer), stream: () => asStream(inner) })
    forward(pseudo, { messages: [] })
    await expect(outer.result()).rejects.toThrow('provider exploded')
  })
})
