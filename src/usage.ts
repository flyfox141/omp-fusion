import type { FusionEvent, Role, RoleUsageRecord } from './core/contracts.js'

export interface RoleUsage {
  requests: number
  input: number
  output: number
  cacheRead: number
  /** Null when any record of the role has no price: a partial sum would understate the cost. */
  usd: number | null
}

export interface UsageSummary {
  lead: RoleUsage
  sidekick: RoleUsage
  total: RoleUsage
}

const empty = (): RoleUsage => ({ requests: 0, input: 0, output: 0, cacheRead: 0, usd: 0 })

function add(into: RoleUsage, record: RoleUsageRecord): void {
  into.requests += record.requests
  into.input += record.input ?? 0
  into.output += record.output ?? 0
  into.cacheRead += record.cacheRead ?? 0
  // One unpriced request makes the whole sum unknown rather than understating it.
  if (record.usd === null || into.usd === null) into.usd = null
  else into.usd += Number(record.usd)
}

function merge(a: RoleUsage, b: RoleUsage): RoleUsage {
  return {
    requests: a.requests + b.requests, input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead,
    usd: a.usd === null || b.usd === null ? null : a.usd + b.usd,
  }
}

/** Every `worker/usage` row of a task, summed per role and overall. */
export function summarizeUsage(events: readonly FusionEvent[]): UsageSummary {
  const lead = empty(), sidekick = empty()
  for (const event of events) {
    if (event.type !== 'worker/usage') continue
    const role: Role = event.payload.role
    add(role === 'lead' ? lead : sidekick, event.payload.usage)
  }
  return { lead, sidekick, total: merge(lead, sidekick) }
}

/** `$0.0123`, or `?` when a role's cost is unknown. */
export function formatUsd(usd: number | null): string {
  if (usd === null) return '?'
  if (usd === 0) return '$0'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`
  return `${(count / 1_000_000).toFixed(2)}M`
}
