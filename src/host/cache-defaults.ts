/**
 * Default prompt-cache behaviour for the models most people pair in Fusion, from each provider's official
 * documentation. Matching uses the model id (stable across omp setups), including the last segment of
 * `vendor/model` ids, never the route name, except for the routes whose billing we know. Everything here is a
 * default: the user's per-model setting always wins, and the runtime can shorten an interval it observes to be
 * too long.
 */

export const CACHE_DEFAULTS_CHECKED = '2026-09-27'
/** Safe for every provider documented here (the shortest documented lifetime is 5 minutes). */
export const GENERIC_INTERVAL_SECONDS = 285

export type CacheMode = 'auto' | 'on' | 'off'

export interface CacheFamily {
  id: string
  label: string
  match: RegExp
  /** Official lifetime text as documented (not a guarantee; caches are best-effort). */
  lifetime: { zh: string; en: string }
  /** Cached input price relative to uncached input, as documented. */
  discount: string
  keepalive: CacheMode
  intervalSeconds: number
  docs: string
}

export const CACHE_FAMILIES: readonly CacheFamily[] = [
  { id: 'openai', label: 'OpenAI', match: /^(gpt-|o\d|codex|chatgpt)/i, discount: '1/10', keepalive: 'auto', intervalSeconds: 285,
    lifetime: { zh: '空闲 5–10 分钟，最长 1 小时；部分新模型至少 30 分钟（ChatGPT 订阅通道实测：空闲 10 分钟仍命中，15 分钟已过期）', en: '5–10 min idle, up to 1 h; some newer models ≥ 30 min (ChatGPT subscription measured: still cached after 10 idle min, gone at 15)' },
    docs: 'https://developers.openai.com/api/docs/guides/prompt-caching' },
  { id: 'anthropic', label: 'Anthropic', match: /^claude/i, discount: '1/10', keepalive: 'auto', intervalSeconds: 270,
    lifetime: { zh: '5 分钟，每次命中重新计时（可选 1 小时）', en: '5 min, refreshed on each hit (1 h option)' },
    docs: 'https://platform.claude.com/docs/en/build-with-claude/prompt-caching' },
  { id: 'google', label: 'Google', match: /^gemini/i, discount: '1/10', keepalive: 'auto', intervalSeconds: 285,
    lifetime: { zh: '隐式缓存自动，时长未公布', en: 'implicit, lifetime not published' },
    docs: 'https://ai.google.dev/gemini-api/docs/caching' },
  { id: 'deepseek', label: 'DeepSeek', match: /^deepseek/i, discount: '1/10–1/50', keepalive: 'off', intervalSeconds: 285,
    lifetime: { zh: '硬盘缓存，通常保留几小时到几天（等待期间不会过期，无需保活）', en: 'disk cache, hours to days (no keepalive needed)' },
    docs: 'https://api-docs.deepseek.com/guides/kv_cache/' },
  { id: 'xai', label: 'xAI', match: /^grok/i, discount: '≈1/6', keepalive: 'auto', intervalSeconds: 285,
    lifetime: { zh: '自动，时长未公布，内存紧张时可能被清除', en: 'automatic, lifetime not published, evicted under memory pressure' },
    docs: 'https://docs.x.ai/developers/advanced-api-usage/prompt-caching' },
  { id: 'zhipu', label: 'Z.AI / 智谱', match: /^glm/i, discount: '≈1/5', keepalive: 'auto', intervalSeconds: 285,
    lifetime: { zh: '自动，时长未公布', en: 'automatic, lifetime not published' },
    docs: 'https://docs.bigmodel.cn/cn/guide/capabilities/cache' },
  { id: 'moonshot', label: 'Moonshot / Kimi', match: /^kimi|^moonshot/i, discount: '1/10', keepalive: 'auto', intervalSeconds: 270,
    lifetime: { zh: '默认 5 分钟，每次命中重新计时（可选 1 小时）', en: '5 min default, refreshed on each hit (1 h tier)' },
    docs: 'https://platform.moonshot.ai/docs/pricing/chat-k3' },
  { id: 'alibaba', label: 'Alibaba / Qwen', match: /^qwen/i, discount: '1/5', keepalive: 'auto', intervalSeconds: 270,
    lifetime: { zh: '隐式缓存由系统管理；显式缓存 5 分钟', en: 'implicit cache system-managed; explicit cache 5 min' },
    docs: 'https://help.aliyun.com/zh/model-studio/context-cache' },
  { id: 'xiaomi', label: 'Xiaomi MiMo', match: /^mimo/i, discount: '≈1/120', keepalive: 'auto', intervalSeconds: 285,
    lifetime: { zh: '自动，时长未公布', en: 'automatic, lifetime not published' },
    docs: 'https://mimo.mi.com/docs/en-US/price/pay-as-you-go' },
  { id: 'stepfun', label: 'StepFun', match: /^step/i, discount: '1/5', keepalive: 'auto', intervalSeconds: 285,
    lifetime: { zh: '自动，时长未公布', en: 'automatic, lifetime not published' },
    docs: 'https://platform.stepfun.com/docs/guide/prompt_cache' },
  { id: 'meta', label: 'Meta Muse', match: /^muse/i, discount: '≈1/8', keepalive: 'auto', intervalSeconds: 285,
    lifetime: { zh: '自动；可申请 24 小时保留但不保证', en: 'automatic; 24 h retention is a hint, not a guarantee' },
    docs: 'https://dev.meta.ai/docs/pricing-rate-limits' },
  { id: 'minimax', label: 'MiniMax', match: /^minimax/i, discount: '1/5', keepalive: 'auto', intervalSeconds: 270,
    lifetime: { zh: '5 分钟，每次命中重新计时', en: '5 min, refreshed on each hit' },
    docs: 'https://platform.minimax.io/docs/api-reference/text-prompt-caching' },
]

/** Routes whose billing we know. omp's own cache warming handles first-party Anthropic better than pings. */
export interface RouteBilling { match: RegExp; label: string; keepalive: CacheMode; reason: { zh: string; en: string }
  /** Interval measured on this route; overrides the model family default. */
  intervalSeconds?: number }
export const OWN_ROUTES: readonly RouteBilling[] = [
  // omp warms a first-party Anthropic cache itself (the provider's `prewarm` and `anthropicCacheKeepalive`
  // hooks), refreshing the breakpoints without a billed generation; a ping would only add a request.
  { match: /^anthropic$/i, label: 'Anthropic (omp cache warming)', keepalive: 'off',
    reason: { zh: 'omp 自己的缓存预热会免费刷新第一方 Anthropic 的缓存，保活只会多花一次请求', en: "omp's own cache warming refreshes first-party Anthropic entries for free; a ping would only add a request" } },
]

export interface CacheDefaults {
  keepalive: CacheMode
  intervalSeconds: number
  source: 'route' | 'family' | 'generic'
  family?: CacheFamily
  route?: RouteBilling
}

/** Defaults for one physical route; any segment of the model id selects the family, our own routes set the billing mode. */
export function cacheDefaults(provider: string, model: string): CacheDefaults {
  const segments = model.split('/')
  const family = CACHE_FAMILIES.find(item => segments.some(segment => item.match.test(segment)))
  const route = OWN_ROUTES.find(item => item.match.test(provider))
  if (route) return { keepalive: route.keepalive, intervalSeconds: route.intervalSeconds ?? family?.intervalSeconds ?? GENERIC_INTERVAL_SECONDS, source: 'route', family, route }
  if (family) return { keepalive: family.keepalive, intervalSeconds: family.intervalSeconds, source: 'family', family }
  return { keepalive: 'auto', intervalSeconds: GENERIC_INTERVAL_SECONDS, source: 'generic' }
}
