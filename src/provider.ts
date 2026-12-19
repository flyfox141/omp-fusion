import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from '@oh-my-pi/pi-coding-agent'
import { createAssistantMessageEventStream, streamSimple } from '@oh-my-pi/pi-ai'
import { bi } from './preferences.js'
import { sessionRoot } from './wake.js'
type Model = ReturnType<ExtensionContext['models']['current']>
export const isFusion = (model: Model) => model?.provider === 'fusion' && model.id === 'auto'
// A role must resolve to a real model even when both plugins are installed.
export const isVirtual = (model: Model) =>
  model?.id === 'auto' && (model.provider === 'fusion' || model.provider === 'orchestrator')

interface Owner {
  route?: { ctx: ExtensionContext; lead: NonNullable<Model>; effort?: string; id: string }
  retired: Set<string>
}
// A child may register the shared API last. Bind it to its parent, even across Plan approval.
const owners = new Map<string, Owner>()

export function registerFusion(pi: ExtensionAPI) {
  const main: Owner = { retired: new Set() }
  let owner = main
  let root: string | undefined
  function release() {
    if (root && owners.get(root) === main) owners.delete(root)
    root = undefined
    main.route = undefined
  }
  let last: string | undefined
  function publish(lead?: Model) {
    const entry = {
      id: 'auto',
      name: bi('Fusion · 自动', 'Fusion · auto'),
      input: lead?.input ?? ['text'],
      imageCountBudget: lead?.imageCountBudget,
      imageInputDecoder: lead?.imageInputDecoder,
      snapcompactShape: lead?.snapcompactShape,
      tokenizer: lead?.tokenizer,
      supportsTools: lead?.supportsTools,
      reasoning: lead?.reasoning ?? true,
      thinking: lead?.thinking,
      cost: lead?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: lead?.contextWindow ?? 200000,
      maxTokens: lead?.maxTokens ?? 32000,
      maxContextWindow: lead?.maxContextWindow,
      ...(lead?.promptCache ? { promptCache: lead.promptCache } : {}),
    } satisfies ProviderModelConfig & Partial<NonNullable<Model>>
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
          target = owner.route
        void (async () => {
          if (!target) throw Error('Fusion: /fusion setup')
          const { lead, ctx } = target
          const id = options?.sessionId
          if (id && id !== target.id) {
            if (owner.retired.has(id)) throw Error('Fusion: retired session')
            for (const other of owners.values())
              if (other.route?.id === id) throw Error('Fusion: request belongs to another session')
          }
          if (!isFusion(ctx.models.current())) throw Error('Fusion: inactive')
          const apiKey = await ctx.modelRegistry.getApiKey(lead, target.id, {
            signal: options?.signal,
          })
          if (owner.route !== target || !isFusion(ctx.models.current()) || options?.signal?.aborted)
            throw Error('Fusion: request is no longer active')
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
  if (!owners.size) publish()
  pi.on('session_start', (_, ctx) => {
    if (ctx.agent.kind === 'main') return
    const parent = owners.get(sessionRoot(ctx))
    if (parent) {
      owner = parent
      publish(parent.route?.lead)
    }
  })
  pi.on('session_shutdown', release)
  return (ctx: ExtensionContext, lead: Model, effort?: string) => {
    const id = ctx.sessionManager.getSessionId()
    if (main.route && main.route.id !== id) main.retired.add(main.route.id)
    main.retired.delete(id)
    const next = sessionRoot(ctx)
    if (root !== next) {
      release()
      root = next
      owners.set(root, main)
    }
    main.route = lead ? { ctx, lead, effort, id } : undefined
    publish(lead)
  }
}
