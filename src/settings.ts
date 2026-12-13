import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { keepaliveChoice, type KeepaliveChoice, type ModelCacheSetting } from './host/cache-policy.js'

/** A value loadSettings refused; surfaced by `/fusion` until the file is fixed. Never written back. */
export interface InvalidSetting { key: string; file: string }

export interface FusionSettings {
  /** Model selector overriding the `lead` role, e.g. `provider/id:high`. */
  lead?: string
  /** Model selector overriding the `sidekick` role. */
  sidekick?: string
  /** Copy language for dialogs and the status line; English unless this is `zh`. Never the locale. */
  language?: 'zh' | 'en'
  /** Direct (Devin-shaped) by default; strict restores frozen task dispatch and quoted requirements. */
  workflow?: 'direct' | 'strict'
  ui?: UiSettings
  /** Explicit per-role cache keepalive; absent keeps the vendor default (Lead auto, Worker off). */
  cacheKeepalive?: KeepaliveChoice
  /** Per-model keepalive choices, keyed `provider/model`; these outlive one session. */
  cache?: Record<string, ModelCacheSetting>
  /** Set by loadSettings only; saveSettings strips it. */
  invalid?: InvalidSetting
}

export interface UiSettings {
  /** Status-bar line: both models and the role working now. On by default. */
  statusBar?: boolean
  /** Panel above the editor with per-role tokens and cost. Off by default. */
  widget?: boolean
  /** Live step panel above the editor while the Sidekick works. On by default. */
  live?: boolean
}

const DEFAULT_UI: Required<UiSettings> = { statusBar: true, widget: false, live: true }

/** The active workflow; an absent or unrecognised value keeps the direct default. */
export function workflowMode(settings: FusionSettings): 'direct' | 'strict' {
  return settings.workflow === 'strict' ? 'strict' : 'direct'
}

export function uiPrefs(settings: FusionSettings): Required<UiSettings> {
  return { ...DEFAULT_UI, ...settings.ui }
}

const FILE = 'fusion.json'

/** The copy language the last `loadSettings` call found; English unless fusion.json says zh. */
let language: 'zh' | 'en' = 'en'

/** The copy language every `bi()` call uses, as set by the last `loadSettings` call. */
export function copyLanguage(): 'zh' | 'en' {
  return language
}

export function settingsPath(agentDir: string): string {
  return join(agentDir, FILE)
}

/** The fusion.json key of a per-model keepalive choice; a model id may itself contain a slash. */
export function cacheKey(provider: string, model: string): string {
  return `${provider}/${model}`
}

export function cacheSetting(settings: FusionSettings, provider: string, model: string): ModelCacheSetting | undefined {
  return settings.cache?.[cacheKey(provider, model)]
}

/** A copy with one model's choice set, or (null) removed; every other setting is kept. */
export function withCacheSetting(
  settings: FusionSettings, provider: string, model: string, setting: ModelCacheSetting | null,
): FusionSettings {
  const cache = { ...(settings.cache ?? {}) }
  const key = cacheKey(provider, model)
  if (setting === null) delete cache[key]
  else cache[key] = setting
  return { ...settings, cache }
}

/** The models with a saved choice; the first slash separates the provider from the model id. */
export function cacheModels(settings: FusionSettings): { provider: string; model: string }[] {
  return Object.keys(settings.cache ?? {}).flatMap(entry => {
    const slash = entry.indexOf('/')
    return slash > 0 ? [{ provider: entry.slice(0, slash), model: entry.slice(slash + 1) }] : []
  })
}

function readSettings(agentDir: string): FusionSettings {
  const path = settingsPath(agentDir)
  if (!existsSync(path)) return {}
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { return {} }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const settings = parsed as FusionSettings
  // A bad hand-edited key must not take the plugin down with it: drop it and let the defaults apply.
  if (settings.cacheKeepalive !== undefined) {
    try { settings.cacheKeepalive = keepaliveChoice(settings.cacheKeepalive) }
    catch {
      delete settings.cacheKeepalive
      settings.invalid = { key: 'cacheKeepalive', file: path }
    }
  }
  return settings
}

/** Reads fusion.json and records its `language` for `bi()`; the locale plays no part. */
export function loadSettings(agentDir: string): FusionSettings {
  const settings = readSettings(agentDir)
  language = settings.language === 'zh' ? 'zh' : 'en'
  return settings
}

export function saveSettings(agentDir: string, settings: FusionSettings): void {
  if (settings.cacheKeepalive !== undefined) keepaliveChoice(settings.cacheKeepalive)
  const path = settingsPath(agentDir)
  mkdirSync(dirname(path), { recursive: true })
  const persisted = { ...settings }
  delete persisted.invalid
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(persisted, null, 2)}\n`)
  renameSync(tmp, path)
}

/** Bilingual user-visible copy: Chinese only when fusion.json sets `language` to zh, English otherwise. */
export function bi(zh: string, en: string): string {
  return language === 'zh' ? zh : en
}
