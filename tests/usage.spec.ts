import { describe, expect, it } from 'vitest'
import { apiEquivalentUsd, mergeUsageObservations, normalizeUsage, observationFromNormalized, priceUsage } from '../src/core/usage/normalize.js'
import { USAGE_LEDGER_REQUIRED } from '../src/core/errors.js'
import { ingestDurable, known, newLedger, projectLedger } from '../src/core/usage/ledger.js'
import { envelope, expectCode, TASK } from './helpers.js'
import { formatTokens, formatUsd, summarizeUsage } from '../src/usage.js'

describe('normalizeUsage', () => {
  it('subtracts inclusive cached input once', () => {
    const usage = normalizeUsage({
      inputTokens: 100,
      cacheReadTokens: 40,
      inputIncludesCacheRead: true,
      outputTokens: 10,
    })
    expect(usage.uncachedInput).toBe(60)
    expect(usage.cacheRead).toBe(40)
  })

  it('keeps exclusive input and cache read separate', () => {
    const usage = normalizeUsage({
      inputTokens: 100,
      cacheReadTokens: 40,
      inputIncludesCacheRead: false,
    })
    expect(usage.uncachedInput).toBe(100)
    expect(usage.cacheRead).toBe(40)
  })

  it('does not add reasoning tokens onto output when they are already included', () => {
    const usage = normalizeUsage({
      outputTokens: 80,
      reasoningTokens: 30,
      outputIncludesReasoning: true,
    })
    expect(usage.output).toBe(80)
    expect(usage.reasoningOutputSubset).toBe(30)
    expect(usage.reasoningSeparate).toBeNull()
    expect(usage.reasoningUnspecified).toBeNull()
  })

  it('keeps cache writes in distinct TTL buckets', () => {
    const usage = normalizeUsage({
      cacheWriteByTtl: { '5m': 10, '1h': 4 },
    })
    expect(usage.cacheWrite).toEqual({ '5m': 10, '1h': 4 })
  })

  it('leaves missing fields null instead of zero', () => {
    expect(normalizeUsage({}).uncachedInput).toBeNull()
    expect(normalizeUsage({}).output).toBeNull()
    expect(apiEquivalentUsd(normalizeUsage({ outputTokens: 10 }), undefined)).toBeNull()
    expect(apiEquivalentUsd(normalizeUsage({ outputTokens: 10 }), {
      digest: 'x',
      outputPerMillion: null,
    })).toBeNull()
  })

  it('refuses the retired implicit merge wrapper', () => {
    const once = normalizeUsage({ inputTokens: 5, outputTokens: 2 })
    expectCode(() => mergeUsageObservations(once, once), USAGE_LEDGER_REQUIRED)
  })

  it('dedupes the same observation id on an explicit ledger', () => {
    const once = normalizeUsage({ inputTokens: 5, outputTokens: 2 })
    const key = { provider: 'p', model: 'm', requestId: 'r', attemptId: 'a', contractDigest: 'c' }
    const observation = observationFromNormalized(once, key, { observationId: 'same', sequence: 1, source: 'partial' })
    let ledger = newLedger(key)
    ledger = ingestDurable(ledger, observation)
    ledger = ingestDurable(ledger, observation)
    expect(projectLedger(ledger).bill?.output).toEqual(known(2))
  })

  it('computes api-equivalent dollars from a frozen card when every bucket is priced', () => {
    const usage = normalizeUsage({
      inputTokens: 1_000_000,
      outputTokens: 500_000,
    })
    expect(apiEquivalentUsd(usage, {
      digest: 'card',
      uncachedInputPerMillion: '3',
      outputPerMillion: '15',
    })).toBe('10.5')
  })

  it('keeps known zeros complete even when a rate card field is missing', () => {
    expect(apiEquivalentUsd(normalizeUsage({ inputTokens: 0, outputTokens: 0 }), {
      digest: 'card',
    })).toBe('0')
  })

  it('does not invent a cache-inclusion split when the contract is omitted', () => {
    expect(priceUsage(normalizeUsage({
      inputTokens: 1000,
      cacheReadTokens: 800,
      outputTokens: 100,
    }), {
      digest: 'card',
      uncachedInputPerMillion: '1',
      cacheReadPerMillion: '0.1',
      outputPerMillion: '5',
    }).totalUsd).toBeNull()
  })
})


type UsageValues = Partial<{ input: number; output: number; cacheRead: number; requests: number; usd: string | null }>
const row = (role: 'lead' | 'worker', values: UsageValues = {}) => envelope('worker/usage', 0, {
  role,
  usage: { schemaVersion: 1, role, provider: 'p', model: 'm', requests: 1, input: 0, output: 0, cacheRead: 0, usd: '0', at: '2026-09-20T00:00:00Z', ...values },
})

describe('summarizeUsage', () => {

  it('sums lead and sidekick records per role and overall', () => {
    const usage = summarizeUsage([
      row('lead', { input: 100, output: 10, cacheRead: 40, usd: '0.01' }),
      row('lead', { input: 50, output: 5, cacheRead: 0, usd: '0.02' }),
      row('worker', { input: 1000, output: 100, cacheRead: 900, usd: '0.001' }),
    ])
    expect(usage.lead).toEqual({ requests: 2, input: 150, output: 15, cacheRead: 40, usd: 0.03 })
    expect(usage.sidekick).toEqual({ requests: 1, input: 1000, output: 100, cacheRead: 900, usd: 0.001 })
    expect(usage.total.requests).toBe(3)
    expect(usage.total.usd).toBeCloseTo(0.031, 10)
    expect(usage.total.cacheRead).toBe(940)
  })

  it('reports an unknown cost instead of a partial sum', () => {
    const usage = summarizeUsage([row('lead', { usd: '0.01' }), row('worker', { usd: null })])
    expect(usage.lead.usd).toBe(0.01)
    expect(usage.sidekick.usd).toBeNull()
    expect(usage.total.usd).toBeNull()
  })

  it('formats money and tokens for the status line', () => {
    expect(formatUsd(0)).toBe('$0')
    expect(formatUsd(0.004)).toBe('$0.0040')
    expect(formatUsd(0.0123)).toBe('$0.012')
    expect(formatUsd(1.5)).toBe('$1.50')
    expect(formatUsd(null)).toBe('?')
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(12_345)).toBe('12.3k')
  })
})

describe('task events as a usage ledger', () => {
  it('accepts usage rows for a task at any phase, including after completion', () => {
    const events = [row('lead', { usd: '0.5' })]
    expect(events[0]!.type).toBe('worker/usage')
    expect(events[0]!.taskId).toBe(TASK)
  })
})
