import type { FusionDocument } from '../core/task/store.js'
import type { Role } from '../core/contracts.js'
import { cacheDefaults, type CacheDefaults, type CacheMode } from './cache-defaults.js'

/** The document surface the policy needs; SessionFusionStore and MemoryFusionStore both provide it. */
export interface CacheDocumentStore {
  readDocument(id: string): FusionDocument | undefined
  writeDocument(id: string, expectedRevision: number, value: unknown): number
  listDocumentIds(prefix: string): string[]
}

/** The user's choice for one physical model route; absent fields fall back to learned/default values. */
export interface ModelCacheSetting { mode?: CacheMode; intervalSeconds?: number }

/** One model request that followed a wait: the evidence the policy learns from and the settings page shows. */
export interface CacheSample { at: string; gapSeconds: number; ping: boolean; hit: boolean; cacheRead: number; input: number; output?: number }

export interface ModelCacheStats {
  schemaVersion: 1
  provider: string
  model: string
  samples: CacheSample[]
  totals: {
    /** Real requests after a wait of at least WAIT_SECONDS, and how many still found their prefix cached. */
    waits: number; waitHits: number
    /** Keepalive pings and the tokens they read (mostly at the cache price). */
    pings: number; pingHits: number; pingTokens: number
    /** Output tokens of pings; a route that ignores the output cap shows here. */
    pingOutputTokens?: number
    /** Prefix tokens served from cache after a wait, and tokens resent uncached after a wait. */
    keptWarmTokens: number; resentTokens: number
  }
  /** Interval shortened after pings kept missing (never lengthened automatically). */
  learnedIntervalSeconds?: number
  /** Rule that produced learnedIntervalSeconds; values from older rules are ignored. */
  learnedRule?: number
  updatedAt: string
}

export interface EffectiveCachePolicy {
  mode: CacheMode
  intervalSeconds: number
  modeSource: 'user' | 'pair' | 'role' | CacheDefaults['source']
  intervalSource: 'user' | 'learned' | CacheDefaults['source']
  defaults: CacheDefaults
}

/** A request counts as a wait when this long passed since the previous request of the same agent. */
export const WAIT_SECONDS = 120
/**
 * Rule 2 (0.2.3): shorten only when most recent pings at this interval missed (3 of the last up to 5).
 * Rule 1 shortened on 2 misses, and providers also drop single prefixes at random: the live log had
 * 4 partial misses in 123 pings, each keeping only the shared 3,968-token system+tools head, while
 * a probe of the same route still hit after 10+ idle minutes. That noise cut a 285 s interval to 214 s.
 */
export const LEARNING_RULE = 2
const SAMPLE_LIMIT = 60
const MIN_INTERVAL = 60, MAX_INTERVAL = 3_540

/** A request reused its prefix when most of its input came from the cache. */
export const cacheHit = (cacheRead: number, input: number) => cacheRead > 0 && cacheRead / (cacheRead + input) >= 0.5

const key = (provider: string, model: string) => `${provider}\u0001${model}`
export const clampInterval = (seconds: number) => Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, Math.round(seconds)))

/** Per-model choices live outside the session: this store is what fusion.json's `cache` key implements. */
export interface CacheSettingSource {
  get(provider: string, model: string): ModelCacheSetting | undefined
  /** Save or clear (null) the user's choice; invalid values are refused before this is called. */
  save(provider: string, model: string, setting: ModelCacheSetting | null): void
  /** Models with a saved choice, for the settings list. */
  keys(): readonly { provider: string; model: string }[]
}

/**
 * Explicit per-role choice from fusion.json; unset is automatic for the Lead (armed only on observed cache
 * reads) and off for the Worker, whose requests never pass the forwarder in omp.
 */
export interface KeepaliveChoice { lead: boolean | 'auto'; worker: boolean | 'auto' }

/** Validate the `cacheKeepalive` object like the reference's profile choice: both keys, no coercion. */
export function keepaliveChoice(value: unknown): KeepaliveChoice | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cache keepalive selection')
  const raw = value as Record<string, unknown>
  const valid = (item: unknown): item is boolean | 'auto' => typeof item === 'boolean' || item === 'auto'
  if (Object.keys(raw).some(name => name !== 'lead' && name !== 'worker') || !valid(raw.lead) || !valid(raw.worker)) {
    throw new Error('Cache keepalive requires explicit Lead and Worker choices (true, false or "auto")')
  }
  return { lead: raw.lead, worker: raw.worker }
}

export function keepalivePolicy(settings: { cacheKeepalive?: KeepaliveChoice } | undefined, role: Role): boolean | 'auto' {
  return keepaliveChoice(settings?.cacheKeepalive)?.[role] ?? (role === 'lead' ? 'auto' : false)
}

/** A document-store setting source, used by tests and by stores whose documents outlive a session. */
export function documentSettingSource(store: CacheDocumentStore): CacheSettingSource {
  return {
    get: (provider, model) => store.readDocument(`cache-setting:${key(provider, model)}`)?.value as ModelCacheSetting | undefined,
    save: (provider, model, setting) => {
      const id = `cache-setting:${key(provider, model)}`, prior = store.readDocument(id)
      if (setting === null) { if (prior) store.writeDocument(id, prior.revision, {}); return }
      store.writeDocument(id, prior?.revision ?? 0, { ...(setting.mode ? { mode: setting.mode } : {}),
        ...(setting.intervalSeconds ? { intervalSeconds: Math.round(setting.intervalSeconds) } : {}) })
    },
    keys: () => store.listDocumentIds('cache-setting:')
      .map(id => id.slice(id.indexOf(':') + 1).split('\u0001') as [string, string])
      .filter(([provider, model]) => Boolean(provider && model))
      .map(([provider, model]) => ({ provider, model })),
  }
}

export class CachePolicy {
  constructor(readonly store: CacheDocumentStore, readonly settingStore: CacheSettingSource = documentSettingSource(store)) {}

  setting(provider: string, model: string): ModelCacheSetting | undefined {
    return this.settingStore.get(provider, model)
  }

  /** Save or clear (null) the user's choice; invalid values are refused, not coerced. */
  save(provider: string, model: string, setting: ModelCacheSetting | null): void {
    if (setting === null) { this.settingStore.save(provider, model, null); return }
    if (setting.mode !== undefined && !['auto', 'on', 'off'].includes(setting.mode)) throw new Error('Keepalive mode must be auto, on or off')
    if (setting.intervalSeconds !== undefined && (!Number.isFinite(setting.intervalSeconds)
      || setting.intervalSeconds < MIN_INTERVAL || setting.intervalSeconds > MAX_INTERVAL)) {
      throw new Error(`Keepalive interval must be ${MIN_INTERVAL}–${MAX_INTERVAL} seconds`)
    }
    this.settingStore.save(provider, model, { ...(setting.mode ? { mode: setting.mode } : {}),
      ...(setting.intervalSeconds ? { intervalSeconds: Math.round(setting.intervalSeconds) } : {}) })
  }

  stats(provider: string, model: string): ModelCacheStats | undefined {
    return this.store.readDocument(`cache-stats:${key(provider, model)}`)?.value as ModelCacheStats | undefined
  }

  /**
   * Record a request that followed a wait (or any keepalive ping). Pings that keep missing at the current
   * interval shorten it by a quarter: a too-long interval wastes every ping, a too-short one only costs extra
   * cheap reads, so the rule only ever moves toward safety. Lengthening is left to the user (see suggestion).
   */
  observe(provider: string, model: string, sample: Omit<CacheSample, 'at'>, currentIntervalSeconds: number): void {
    if (!sample.ping && sample.gapSeconds < WAIT_SECONDS) return
    const id = `cache-stats:${key(provider, model)}`, prior = this.store.readDocument(id)
    const stats: ModelCacheStats = (prior?.value as ModelCacheStats | undefined) ?? { schemaVersion: 1, provider, model, samples: [],
      totals: { waits: 0, waitHits: 0, pings: 0, pingHits: 0, pingTokens: 0, keptWarmTokens: 0, resentTokens: 0 }, updatedAt: '' }
    const row: CacheSample = { at: new Date().toISOString(), ...sample }
    stats.samples = [...stats.samples, row].slice(-SAMPLE_LIMIT)
    const totals = stats.totals
    if (row.ping) {
      totals.pings++; totals.pingTokens += row.cacheRead + row.input
      totals.pingOutputTokens = (totals.pingOutputTokens ?? 0) + (row.output ?? 0)
      if (row.hit) totals.pingHits++
      const recent = stats.samples.filter(item => item.ping && Math.abs(item.gapSeconds - currentIntervalSeconds) <= currentIntervalSeconds * 0.25).slice(-5)
      if (recent.filter(item => !item.hit).length >= 3) {
        stats.learnedIntervalSeconds = clampInterval(currentIntervalSeconds * 0.75); stats.learnedRule = LEARNING_RULE
        stats.samples = stats.samples.filter(item => !item.ping) // judge the new interval on fresh pings
      }
    } else {
      totals.waits++
      if (row.hit) { totals.waitHits++; totals.keptWarmTokens += row.cacheRead } else totals.resentTokens += row.input
    }
    stats.updatedAt = row.at
    this.store.writeDocument(id, prior?.revision ?? 0, stats)
  }

  /**
   * User setting > explicit role choice (`cacheKeepalive`) > learned interval > our own route's billing default >
   * model family default > generic. The Worker defaults to off: it rarely waits long enough to need pings.
   */
  resolve(provider: string, model: string, role: Role, roleChoice?: boolean | 'auto'): EffectiveCachePolicy {
    const defaults = cacheDefaults(provider, model)
    const user = this.setting(provider, model) ?? {}
    const stats = this.stats(provider, model)
    const learned = stats?.learnedRule === LEARNING_RULE ? stats.learnedIntervalSeconds : undefined
    let mode: CacheMode, modeSource: EffectiveCachePolicy['modeSource']
    if (user.mode) { mode = user.mode; modeSource = 'user' }
    else if (typeof roleChoice === 'boolean') { mode = roleChoice ? 'on' : 'off'; modeSource = 'pair' }
    else if (role === 'worker') { mode = 'off'; modeSource = 'role' }
    else { mode = defaults.keepalive; modeSource = defaults.source }
    const intervalSeconds = user.intervalSeconds ?? learned ?? defaults.intervalSeconds
    const intervalSource: EffectiveCachePolicy['intervalSource'] = user.intervalSeconds ? 'user' : learned ? 'learned' : defaults.source
    return { mode, intervalSeconds, modeSource, intervalSource, defaults }
  }

  /** Suggest a longer interval only on repeated evidence: real waits that still hit well beyond the interval. */
  suggestion(provider: string, model: string, intervalSeconds: number): number | undefined {
    const long = (this.stats(provider, model)?.samples ?? []).filter(item => !item.ping && item.hit && item.gapSeconds >= intervalSeconds * 1.5)
    if (long.length < 3) return undefined
    return clampInterval(Math.floor(Math.min(...long.map(item => item.gapSeconds)) / 30) * 30)
  }

  /** Every route the plugin has evidence or a setting for, plus the given routes (the configured pair). */
  routes(extra: readonly { provider: string; model: string }[] = []): { provider: string; model: string }[] {
    const ids = [
      ...this.store.listDocumentIds('cache-stats:').map(id => id.slice(id.indexOf(':') + 1).split('\u0001') as [string, string]),
      ...this.settingStore.keys().map(item => [item.provider, item.model] as [string, string]),
    ]
    const all = [...extra.map(item => [item.provider, item.model] as [string, string]), ...ids]
    const seen = new Set<string>()
    return all.filter(([provider, model]) => provider && model && !seen.has(key(provider, model)) && seen.add(key(provider, model)))
      .map(([provider, model]) => ({ provider, model }))
  }
}

type Route = { provider: string; model: string }

/** One row of the settings dialog: what applies, why, what the defaults say, and what was observed. */
export interface CacheViewRow {
  provider: string
  model: string
  role: Role | undefined
  mode: CacheMode
  intervalSeconds: number
  modeSource: EffectiveCachePolicy['modeSource']
  intervalSource: EffectiveCachePolicy['intervalSource']
  setting: ModelCacheSetting
  defaults: {
    mode: CacheMode
    intervalSeconds: number
    source: CacheDefaults['source']
    family?: { label: string; lifetime: { zh: string; en: string }; discount: string; docs: string }
    route?: { label: string; reason: { zh: string; en: string } }
  }
  totals: ModelCacheStats['totals'] | null
  learnedIntervalSeconds: number | null
  suggestion: number | null
  recent: { gapSeconds: number; ping: boolean; hit: boolean }[]
}

export function cacheView(
  policy: CachePolicy,
  pair?: { lead: Route; worker?: Route },
  pairChoice?: { lead?: boolean | 'auto'; worker?: boolean | 'auto' },
): CacheViewRow[] {
  const same = (route: Route | undefined, provider: string, model: string) => route?.provider === provider && route.model === model
  const extra = [pair?.lead, pair?.worker].filter((route): route is Route => Boolean(route))
  return policy.routes(extra).map(({ provider, model }) => {
    const role: Role | undefined = same(pair?.lead, provider, model) ? 'lead' : same(pair?.worker, provider, model) ? 'worker' : undefined
    const effective = policy.resolve(provider, model, role ?? 'lead', role ? pairChoice?.[role] : undefined)
    const stats = policy.stats(provider, model), { family, route } = effective.defaults
    return { provider, model, role,
      mode: effective.mode, intervalSeconds: effective.intervalSeconds, modeSource: effective.modeSource, intervalSource: effective.intervalSource,
      setting: policy.setting(provider, model) ?? {},
      defaults: { mode: effective.defaults.keepalive, intervalSeconds: effective.defaults.intervalSeconds, source: effective.defaults.source,
        ...(family ? { family: { label: family.label, lifetime: family.lifetime, discount: family.discount, docs: family.docs } } : {}),
        ...(route ? { route: { label: route.label, reason: route.reason } } : {}) },
      totals: stats?.totals ?? null, learnedIntervalSeconds: stats?.learnedRule === LEARNING_RULE ? stats.learnedIntervalSeconds ?? null : null,
      suggestion: policy.suggestion(provider, model, effective.intervalSeconds) ?? null,
      recent: (stats?.samples ?? []).slice(-8).map(item => ({ gapSeconds: Math.round(item.gapSeconds), ping: item.ping, hit: item.hit })) }
  })
}
