import type { Api, Model } from '@oh-my-pi/pi-ai'
import type { ProviderModelConfig } from '@oh-my-pi/pi-coding-agent'

export const FUSION_PROVIDER = 'fusion'
export const FUSION_MODEL = 'auto'
export const FUSION_API = 'omp-model-fusion'

/** The display name of the pseudo-model: Chinese only when fusion.json asks for it. */
export function fusionModelName(language: 'zh' | 'en' = 'en'): string {
  return language === 'zh' ? 'Fusion · 自动' : 'Fusion · auto'
}

/** Conservative metadata used until the lead role resolves (the entry is re-registered at session start). */
export const GENERIC_ENTRY: ProviderModelConfig = {
  id: FUSION_MODEL,
  name: fusionModelName(),
  input: ['text'],
  reasoning: true,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 32_000,
}

export function isFusionModel(model: { provider: string; id: string } | undefined): boolean {
  return model?.provider === FUSION_PROVIDER && model.id === FUSION_MODEL
}

/** The pseudo-model entry mirrors the lead, so context window, output cap, modalities and price follow the lead. */
export function fusionEntry(lead: Model<Api> | undefined, language: 'zh' | 'en' = 'en'): ProviderModelConfig {
  if (!lead) return { ...GENERIC_ENTRY, name: fusionModelName(language) }
  return {
    id: FUSION_MODEL,
    name: fusionModelName(language),
    input: lead.input,
    reasoning: lead.reasoning,
    ...(lead.thinking ? { thinking: lead.thinking } : {}),
    cost: lead.cost,
    contextWindow: lead.contextWindow ?? GENERIC_ENTRY.contextWindow,
    ...(lead.maxContextWindow ? { maxContextWindow: lead.maxContextWindow } : {}),
    maxTokens: lead.maxTokens ?? GENERIC_ENTRY.maxTokens,
    ...(lead.promptCache ? { promptCache: lead.promptCache } : {}),
  }
}

export interface LeadUsage {
  provider: string
  model: string
  input: number | null
  output: number | null
  cacheRead: number | null
  usd: string | null
  /** A cache keepalive ping: billed as Lead usage, but not a turn the user asked for. */
  keepalive?: boolean
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function leadUsageOf(message: { provider?: string; model?: string; usage?: unknown } | undefined): LeadUsage | undefined {
  const usage = message?.usage as { input?: unknown; output?: unknown; cacheRead?: unknown; cost?: { total?: unknown } } | undefined
  if (!usage || !message) return undefined
  const total = usage.cost?.total
  return {
    provider: message.provider ?? '',
    model: message.model ?? '',
    input: numberOrNull(usage.input),
    output: numberOrNull(usage.output),
    cacheRead: numberOrNull(usage.cacheRead),
    usd: typeof total === 'number' && Number.isFinite(total) ? String(total) : null,
  }
}
