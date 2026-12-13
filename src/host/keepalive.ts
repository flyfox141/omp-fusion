import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@oh-my-pi/pi-ai'
import type { LeadUsage } from '../provider.js'
import { leadUsageOf } from '../provider.js'
import { cacheHit } from './cache-policy.js'
import type { CacheMode } from './cache-defaults.js'

/** R19 recovered schedule. */
export const KEEPALIVE_INTERVAL_MS = 285_000
/**
 * The line appended after the copied prefix. maxTokens: 1 is not enough on its own: the ChatGPT Codex route
 * rejects an output cap and pi-ai omits it, so a ping that said "continue" made the Lead think and call tools
 * (live log: median 463 output tokens, all ending in tool calls). Measured 2026-10-01 on gpt-6-astra (Codex):
 * "Reply OK" answered "OK" in 5 output tokens, 0 reasoning, no tool calls, 16/16 with tools still offered,
 * full cache hit; "continue" called tools 8/8 and a bare "OK" read as approval and produced a plan.
 * Tool choice and reasoning effort cannot change here: effort is part of OpenAI's cache key (effort "low"
 * missed the cache entirely).
 */
export const KEEPALIVE_PROMPT = 'Reply OK'
export const KEEPALIVE_ATTEMPTS = 11

export interface KeepaliveClock {
  now(): number
  schedule(callback: () => void, delayMs: number): () => void
}
const systemClock: KeepaliveClock = {
  now: () => performance.now(),
  schedule: (callback, delay) => {
    const timer = setTimeout(callback, delay)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

export interface KeepalivePolicy { mode: CacheMode; intervalSeconds: number }

/** Evidence for learning and the settings dialog: a request after a wait, or a ping. */
export interface KeepaliveSample { gapSeconds: number; ping: boolean; hit: boolean; cacheRead: number; input: number; output?: number }

export interface KeepaliveContext {
  /** The Fusion task the request belongs to; absent before a task starts. */
  taskId?: string
  /** A ping is allowed: a work order is open and the Lead's turn or its child job is running. */
  waiting: boolean
  /** False in a child session, whose forwarder holds no Lead. */
  main: boolean
  /** True while a compaction runs: its request uses the session model but is not the Lead's turn. */
  sideRequest?: boolean
}

export interface KeepaliveDeps {
  getLead(): Model<Api> | undefined
  /** The host's `streamSimple`; a ping drains this stream and never enters a session. */
  stream(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream
  policy(lead: Model<Api>): KeepalivePolicy
  context(): KeepaliveContext
  /** Count a ping's tokens and cost as Lead usage, marked as keepalive. */
  onUsage(usage: LeadUsage): void
  observe?(lead: Model<Api>, sample: KeepaliveSample): void
  onState?(): void
}

export interface KeepaliveRequest { lead: Model<Api>; context: Context; options?: SimpleStreamOptions }
export interface KeepaliveResult { ok: boolean; aborted: boolean; usage?: LeadUsage }

/** The forwarder reports one real Lead request; the returned finisher is bound to that request. */
export interface KeepaliveHooks {
  requestStarted(request: KeepaliveRequest): (result: KeepaliveResult) => void
}

export interface KeepaliveSnapshot {
  mode: CacheMode
  state: 'off' | 'idle' | 'scheduled' | 'inflight' | 'stopped'
  /** Seconds until the next ping, for a scheduled series. */
  seconds?: number
  stopReason?: string
  attempts: number
  successes: number
}

interface Series {
  lead: Model<Api>
  /** Private copy taken at request start; released when the series stops. */
  context?: Context
  options?: SimpleStreamOptions
  started: number
  previousStart?: number
  taskId?: string
  intervalMs: number
  attempts: number
  successes: number
  state: 'generating' | 'scheduled' | 'inflight' | 'stopped'
  deadline?: number
  stopReason?: string
  controller: AbortController
  timer?: () => void
  detach?: () => void
}

/**
 * A copy the host cannot change under the ping: its own message list and its own options object. Nothing here is
 * deep-cloned: a real request carries tool definitions, hooks and key resolvers, and structuredClone throws on a
 * function anywhere in the graph ("The object can not be cloned." failed every Lead request). Those stay by
 * reference; the host registers its tools once and does not rewrite an option object while a request runs.
 */
function privateCopy(context: Context, options: SimpleStreamOptions | undefined): { context: Context; options: SimpleStreamOptions } {
  // The caller's signal is not kept: the ping gets its own.
  const copy: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(options ?? {})) {
    if (name === 'signal') continue
    copy[name] = value
  }
  return { context: { ...context, messages: [...context.messages] }, options: copy as SimpleStreamOptions }
}

function pingRequest(row: Series, lead: Model<Api>): { context: Context; options: SimpleStreamOptions } {
  if (!row.context) throw new Error('Cache keepalive request was released')
  const context: Context = { ...row.context, messages: [...row.context.messages] }
  context.messages.push({ role: 'user', content: KEEPALIVE_PROMPT, timestamp: Date.now() })
  const options = { ...(row.options ?? {}) }
  // The host's forwarder passes the resolved model in options too; keep the ping on the Lead.
  const target = options as SimpleStreamOptions & { model?: Model<Api> }
  target.model = lead
  options.maxTokens = 1
  options.signal = row.controller.signal
  return { context, options }
}

/**
 * Keeps the Lead's prompt cache warm while it waits: after its last request it arms one timer at
 * start + interval, and each ping resends the same prefix with "Reply OK" appended. Only the latest
 * request is retained, in memory; a ping never enters the session and no timer survives a restart.
 */
export class CacheKeepalive implements KeepaliveHooks {
  #series: Series | undefined
  /** Start time of the previous model request (real or ping), for the wait evidence. */
  #startedAt: number | undefined
  #closed = false

  constructor(readonly deps: KeepaliveDeps, readonly clock: KeepaliveClock = systemClock) {}

  #stop(row: Series, reason: string): void {
    if (row.state === 'stopped') return
    row.state = 'stopped'; row.stopReason = reason; row.deadline = undefined
    row.timer?.(); row.timer = undefined
    row.detach?.(); row.detach = undefined
    row.context = undefined; row.options = undefined
    row.controller.abort()
    this.deps.onState?.()
  }

  #observe(row: Series, start: number, previous: number | undefined, ping: boolean, usage: LeadUsage, intervalSeconds: number): void {
    if (previous === undefined || !this.deps.observe) return
    const cacheRead = usage.cacheRead ?? 0, input = usage.input ?? 0
    this.deps.observe(row.lead, {
      gapSeconds: (start - previous) / 1000, ping, hit: cacheHit(cacheRead, input), cacheRead, input,
      output: usage.output ?? undefined,
    })
  }

  #arm(row: Series, deadline: number): void {
    if (this.#closed || this.#series !== row || row.state === 'stopped') return
    row.state = 'scheduled'; row.deadline = deadline
    row.timer?.()
    row.timer = this.clock.schedule(() => {
      row.timer = undefined
      if (this.#series !== row || row.state !== 'scheduled') return
      row.state = 'inflight'
      void this.#ping(row)
    }, Math.max(0, deadline - this.clock.now()))
    this.deps.onState?.()
  }

  async #ping(row: Series): Promise<void> {
    if (this.#closed) return this.#stop(row, 'shutdown')
    const context = this.deps.context()
    if (!context.main || !context.waiting || !context.taskId) return this.#stop(row, 'inactive')
    if (context.taskId !== row.taskId) return this.#stop(row, 'task-changed')
    const lead = this.deps.getLead()
    if (!lead || lead.provider !== row.lead.provider || lead.id !== row.lead.id) return this.#stop(row, 'lead-changed')
    const policy = this.deps.policy(lead)
    if (policy.mode === 'off') return this.#stop(row, 'policy-off')
    row.intervalMs = policy.intervalSeconds * 1000
    const start = this.clock.now(), previous = this.#startedAt
    this.#startedAt = start
    row.attempts += 1
    this.deps.onState?.()
    const deadline = start + row.intervalMs
    let usage: LeadUsage | undefined
    let ok = false
    try {
      const request = pingRequest(row, lead)
      for await (const event of this.deps.stream(lead, request.context, request.options) as AsyncIterable<AssistantMessageEvent>) {
        if (event.type === 'done') { ok = true; usage = leadUsageOf(event.message) }
        else if (event.type === 'error') usage = leadUsageOf(event.error)
      }
    } catch {
      if (row.controller.signal.aborted || this.#series !== row) return
      this.#stop(row, 'request-failed')
      return
    }
    if (usage) {
      this.deps.onUsage({ ...usage, keepalive: true })
      this.#observe(row, start, previous, true, usage, policy.intervalSeconds)
    }
    if (row.controller.signal.aborted || this.#series !== row || row.state === 'stopped') return
    if (!ok) return this.#stop(row, 'request-failed')
    row.successes += 1
    if (row.attempts >= KEEPALIVE_ATTEMPTS) return this.#stop(row, 'attempt-limit')
    this.#arm(row, deadline)
  }

  requestStarted(request: KeepaliveRequest): (result: KeepaliveResult) => void {
    const context = this.deps.context()
    if (!context.main || context.sideRequest) return () => undefined
    const previous = this.#series
    if (previous && previous.state !== 'stopped') this.#stop(previous, 'new-request')
    if (this.#closed) return () => undefined
    const copy = privateCopy(request.context, request.options)
    const row: Series = {
      lead: request.lead, context: copy.context, options: copy.options, started: this.clock.now(),
      previousStart: this.#startedAt, taskId: context.taskId, intervalMs: KEEPALIVE_INTERVAL_MS,
      attempts: 0, successes: 0, state: 'generating', controller: new AbortController(),
    }
    this.#series = row
    this.#startedAt = row.started
    if (request.options?.signal) {
      const abort = () => { if (this.#series === row) this.#stop(row, 'aborted') }
      request.options.signal.addEventListener('abort', abort, { once: true })
      row.detach = () => request.options!.signal!.removeEventListener('abort', abort)
    }
    this.deps.onState?.()
    return result => this.#finish(row, result)
  }

  #finish(row: Series, result: KeepaliveResult): void {
    if (this.#series !== row || row.state !== 'generating') return
    if (result.aborted) return this.#stop(row, 'aborted')
    if (!result.ok) return this.#stop(row, 'request-failed')
    const lead = this.deps.getLead()
    if (!lead || lead.provider !== row.lead.provider || lead.id !== row.lead.id) return this.#stop(row, 'lead-changed')
    const policy = this.deps.policy(lead)
    if (result.usage) this.#observe(row, row.started, row.previousStart, false, result.usage, policy.intervalSeconds)
    if (policy.mode === 'off') return this.#stop(row, 'policy-off')
    if (policy.mode === 'auto' && !((result.usage?.cacheRead ?? 0) > 0)) return this.#stop(row, 'no-cache-evidence')
    row.intervalMs = policy.intervalSeconds * 1000
    this.#arm(row, row.started + row.intervalMs)
  }

  stop(reason: string): void {
    if (this.#series) this.#stop(this.#series, reason)
  }

  close(): void {
    this.#closed = true
    this.stop('shutdown')
  }

  snapshot(): KeepaliveSnapshot {
    const lead = this.deps.getLead()
    const mode = lead ? this.deps.policy(lead).mode : 'off'
    const row = this.#series
    if (mode === 'off') return { mode, state: 'off', attempts: row?.attempts ?? 0, successes: row?.successes ?? 0 }
    if (!row) return { mode, state: 'idle', attempts: 0, successes: 0 }
    if (row.state === 'stopped') return { mode, state: 'stopped', stopReason: row.stopReason, attempts: row.attempts, successes: row.successes }
    const seconds = row.deadline === undefined ? undefined : Math.max(0, Math.ceil((row.deadline - this.clock.now()) / 1000))
    return { mode, state: row.state === 'inflight' ? 'inflight' : 'scheduled', ...(seconds === undefined ? {} : { seconds }),
      attempts: row.attempts, successes: row.successes }
  }
}
