import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from '@oh-my-pi/pi-coding-agent'
import { createAssistantMessageEventStream, streamSimple } from '@oh-my-pi/pi-ai'
import { bi } from './preferences.js'
type Model = ReturnType<ExtensionContext['models']['current']>
export const isFusion = (model: Model) => model?.provider === 'fusion' && model.id === 'auto'
// A role must resolve to a real model even when both plugins are installed.
export const isVirtual = (model: Model) =>
  model?.id === 'auto' && (model.provider === 'fusion' || model.provider === 'orchestrator')
// OMP shares its custom API registry with child sessions. Only the main session owns the route.
let route: { ctx: ExtensionContext; lead: NonNullable<Model>; effort?: string } | undefined
export function registerFusion(pi: ExtensionAPI) {
  let last: string | undefined
  function publish(lead?: Model) {
    const entry: ProviderModelConfig = {
      id: 'auto',
      name: bi('Fusion · 自动', 'Fusion · auto'),
      input: lead?.input ?? ['text'],
      reasoning: lead?.reasoning ?? true,
      thinking: lead?.thinking,
      cost: lead?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: lead?.contextWindow ?? 200000,
      maxTokens: lead?.maxTokens ?? 32000,
      maxContextWindow: lead?.maxContextWindow,
      ...(lead?.promptCache ? { promptCache: lead.promptCache } : {}),
    }
    const key = JSON.stringify(entry)
    if (key === last) return
    if (last) pi.unregisterProvider('fusion')
    last = key
    pi.registerProvider('fusion', {
      api: 'omp-fusion-lite',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'fusion-local',
      models: [entry],
      streamSimple(_model, context, options) {
        const out = createAssistantMessageEventStream(),
          target = route
        void (async () => {
          if (!target) throw Error('Fusion: /fusion setup')
          const { lead, ctx } = target
          const apiKey = await ctx.modelRegistry.getApiKey(lead, ctx.sessionManager.getSessionId(), {
            signal: options?.signal,
          })
          if (!apiKey) throw Error('Fusion: Lead authentication unavailable')
          const effort = target.effort
          const override =
            !effort || effort === 'auto' || effort === 'inherit'
              ? undefined
              : { reasoning: effort === 'off' ? undefined : effort, disableReasoning: effort === 'off' }
          const inner = streamSimple(lead, context, {
            ...options,
            ...override,
            model: lead,
            apiKey,
          } as Parameters<typeof streamSimple>[2])
          for await (const event of inner) out.push(event)
          out.end()
        })().catch((error) => out.fail(error))
        return out
      },
    })
  }
  publish(route?.lead)
  return (ctx: ExtensionContext, lead: Model, effort?: string) => {
    route = lead ? { ctx, lead, effort } : undefined
    publish(lead)
  }
}
