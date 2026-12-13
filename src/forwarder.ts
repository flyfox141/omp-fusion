import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@oh-my-pi/pi-ai'
import type { KeepaliveHooks } from './host/keepalive.js'
import type { LeadUsage } from './provider.js'
import { leadUsageOf } from './provider.js'

export interface ForwarderDeps {
  getLead(): Model<Api> | undefined
  /** Factory for the outer stream; the host's `createAssistantMessageEventStream`. */
  createStream(): AssistantMessageEventStream
  /** The host's `streamSimple`. */
  stream(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream
  onUsage?(usage: LeadUsage): void
  /** Cache keepalive: retains this request in memory and arms the warm-up timer after it. */
  keepalive?: KeepaliveHooks
}

export type Forwarder = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream

/**
 * Forward a pseudo-model request to the lead. Every inner event is pushed to the
 * outer stream unchanged, the abort signal travels with the options, and an inner
 * failure ends the outer stream with the same error.
 *
 * The host passes its own `model` (the pseudo-model) in the options, and it wins
 * over the first argument, so it is replaced here; otherwise the inner call would
 * recurse into Fusion.
 */
export function createForwarder(deps: ForwarderDeps): Forwarder {
  return (_model, context, options) => {
    const outer = deps.createStream()
    const lead = deps.getLead()
    if (!lead) {
      queueMicrotask(() => outer.fail(new Error('Fusion has no Lead model: configure modelRoles.lead (or modelRoles.task) in config.yml, then run /fusion setup.')))
      return outer
    }
    // The keepalive only saves money: a fault in it must never fail the Lead's request.
    let finish: ReturnType<KeepaliveHooks['requestStarted']> | undefined
    try { finish = deps.keepalive?.requestStarted({ lead, context, options }) } catch { finish = undefined }
    const inner = deps.stream(lead, context, { ...options, model: lead } as SimpleStreamOptions)
    void (async () => {
      let ok = false, aborted = false
      let usage: LeadUsage | undefined
      try {
        for await (const event of inner as AsyncIterable<AssistantMessageEvent>) {
          if (event.type === 'done') {
            ok = true
            const recorded = leadUsageOf(event.message)
            if (recorded) { usage = recorded; deps.onUsage?.(recorded) }
          } else if (event.type === 'error') {
            aborted = event.reason === 'aborted'
            const recorded = leadUsageOf(event.error)
            if (recorded) { usage = recorded; deps.onUsage?.(recorded) }
          }
          outer.push(event)
        }
        outer.end()
      } catch (error) {
        outer.fail(error)
      } finally {
        finish?.({ ok, aborted: aborted || Boolean(options?.signal?.aborted), usage })
      }
    })()
    return outer
  }
}
