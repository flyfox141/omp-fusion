import { describe, expect, it } from 'vitest'
import type { Api, Model } from '@oh-my-pi/pi-ai'
import { isActive, LEAD_TOOLS, resolveRoles, rolesEqual, TAKEOVER_TOOLS } from '../src/activation.js'
import type { ModelQuery, RoleModels } from '../src/activation.js'
import { fusionEntry, GENERIC_ENTRY, isFusionModel, leadUsageOf } from '../src/provider.js'

const model = (provider: string, id: string, extra: Partial<Model<Api>> = {}): Model<Api> => ({
  id, name: id, provider, api: 'openai-completions' as Api, input: ['text'], reasoning: true,
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000, compat: {} as never,
  ...extra,
}) as Model<Api>

const query = (table: Record<string, Model<Api>>, current?: Model<Api>): ModelQuery => ({
  resolve: spec => table[spec],
  current: () => current,
})

describe('fusion pseudo-model identity', () => {
  it('recognises only fusion/auto', () => {
    expect(isFusionModel({ provider: 'fusion', id: 'auto' })).toBe(true)
    expect(isFusionModel({ provider: 'fusion', id: 'other' })).toBe(false)
    expect(isFusionModel({ provider: 'magpie', id: 'auto' })).toBe(false)
    expect(isFusionModel(undefined)).toBe(false)
  })

  it('mirrors the lead metadata in the entry', () => {
    const lead = model('magpie', 'workhorse', { contextWindow: 1_048_536, maxTokens: 262_144, input: ['text', 'image'], promptCache: { short: 300 } })
    expect(fusionEntry(lead)).toMatchObject({ id: 'auto', contextWindow: 1_048_536, maxTokens: 262_144, input: ['text', 'image'], cost: lead.cost, promptCache: { short: 300 } })
    expect(fusionEntry(undefined)).toEqual(GENERIC_ENTRY)
    expect(fusionEntry(undefined).name).toBe('Fusion · auto')
    expect(fusionEntry(undefined, 'zh').name).toBe('Fusion · 自动')
  })
})

describe('role resolution', () => {
  const lead = model('magpie', 'lead-model')
  const fallback = model('magpie', 'default-model')
  const sidekick = model('magpie', 'sidekick-model')
  const fusion = model('fusion', 'auto')

  const taskRole = model('magpie', 'task-model')
  const smol = model('magpie', 'smol-model')

  it('uses @lead then @task, @sidekick then @smol, and never Fusion itself', () => {
    expect(resolveRoles(query({ '@lead': lead, '@task': taskRole, '@sidekick': sidekick, '@smol': smol })))
      .toMatchObject({ lead, sidekick, leadSpec: '@lead', sidekickSpec: '@sidekick' })
    expect(resolveRoles(query({ '@task': taskRole, '@smol': smol })))
      .toMatchObject({ lead: taskRole, sidekick: smol, leadSpec: '@task', sidekickSpec: '@smol' })
    expect(resolveRoles(query({ '@lead': fusion, '@task': taskRole, '@smol': smol }))).toMatchObject({ lead: taskRole, sidekick: smol })
    expect(resolveRoles(query({ '@smol': fusion })).sidekick).toBeUndefined()
    expect(resolveRoles(query({ '@default': fallback })).lead).toBeUndefined()
  })

  it('honours overrides, prefers the named role, and does not fall back when an override is unresolvable', () => {
    const override = model('magpie', 'override')
    expect(resolveRoles(query({ '@lead': lead, '@task': taskRole, 'magpie/override': override }), { lead: 'magpie/override' }))
      .toMatchObject({ lead: override, leadSpec: 'magpie/override' })
    expect(resolveRoles(query({ '@lead': lead, '@task': taskRole }), { lead: 'magpie/missing' }).lead).toBeUndefined()
    expect(resolveRoles(query({ '@sidekick': sidekick, '@smol': smol, 'magpie/cheap': override }), { sidekick: 'magpie/cheap' }))
      .toMatchObject({ sidekick: override, sidekickSpec: 'magpie/cheap' })
    expect(resolveRoles(query({ '@sidekick': sidekick, '@smol': smol })).sidekick).toBe(sidekick)
  })
})

describe('role equality', () => {
  const resolved = (): RoleModels =>
    resolveRoles(query({ '@task': model('magpie', 'task-model'), '@smol': model('magpie', 'smol-model') }))

  it('treats identical resolutions as equal', () => {
    expect(rolesEqual(resolved(), resolved())).toBe(true)
    expect(rolesEqual({ leadSpec: '@lead', sidekickSpec: '@sidekick' }, { leadSpec: '@lead', sidekickSpec: '@sidekick' })).toBe(true)
  })

  it('detects a changed sidekick model id', () => {
    const changed = { ...resolved(), sidekick: model('magpie', 'cheaper-model') }
    expect(rolesEqual(resolved(), changed)).toBe(false)
  })

  it('detects a changed lead provider', () => {
    const changed = { ...resolved(), lead: model('other', 'task-model') }
    expect(rolesEqual(resolved(), changed)).toBe(false)
  })

  it('detects an unresolved role becoming resolved', () => {
    const half = { ...resolved(), sidekick: undefined }
    expect(rolesEqual(half, resolved())).toBe(false)
    expect(rolesEqual(resolved(), half)).toBe(false)
  })

  it('detects an identical model under a different spec', () => {
    const override = { ...resolved(), sidekickSpec: 'magpie/smol-model' }
    expect(rolesEqual(resolved(), override)).toBe(false)
    expect(rolesEqual(override, resolved())).toBe(false)
  })
})

describe('activation', () => {
  const fusion = model('fusion', 'auto')
  const other = model('magpie', 'workhorse')

  it('is active only in the main session with the pseudo-model selected', () => {
    expect(isActive({ kind: 'main' }, query({}, fusion))).toBe(true)
    expect(isActive({ kind: 'main' }, query({}, other))).toBe(false)
    expect(isActive({ kind: 'sub' }, query({}, fusion))).toBe(false)
  })

  it('keeps every writing tool other than the gated ones out of the Lead whitelist', () => {
    for (const name of ['eval', 'ast_edit', 'lsp', 'computer', 'debug', 'browser', 'checkpoint', 'rewind', 'github']) {
      expect(LEAD_TOOLS).not.toContain(name)
    }
    expect(TAKEOVER_TOOLS).toEqual(['edit', 'write'])
    expect(new Set(LEAD_TOOLS).size).toBe(LEAD_TOOLS.length)
  })
})

describe('lead usage', () => {
  it('reads the counters the inner stream reports and leaves missing ones null', () => {
    expect(leadUsageOf({ provider: 'magpie', model: 'workhorse', usage: { input: 10, output: 2, cacheRead: 5, cost: { total: 0.25 } } }))
      .toEqual({ provider: 'magpie', model: 'workhorse', input: 10, output: 2, cacheRead: 5, usd: '0.25' })
    expect(leadUsageOf({ provider: 'p', model: 'm', usage: {} })).toEqual({ provider: 'p', model: 'm', input: null, output: null, cacheRead: null, usd: null })
    expect(leadUsageOf(undefined)).toBeUndefined()
  })
})
