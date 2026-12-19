import { bi } from './preferences.js'
import { CacheObservation } from './cache.js'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

export function leadCache(ctx: ExtensionContext, lead?: string) {
  if (!lead) return ''
  const cache = new CacheObservation()
  let routed = true
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === 'model_change' && (!entry.role || entry.role === 'default'))
      routed = entry.model.split(':')[0] === 'fusion/auto'
    if (entry.type === 'model_preset' && entry.roles?.default)
      routed = entry.roles.default.split(':')[0] === 'fusion/auto'
    if (routed || entry.type !== 'message') cache.observe(entry, lead)
  }
  return cache.line('Lead')
}

// Scan child journals only on explicit request. Task receipts duplicate these messages.
export async function usageReport(ctx: ExtensionContext, childType: string) {
  const totals = new Map<string, number>()
  const ids = new Set<string>()
  const workers: string[] = []
  let incomplete = false
  type Charge = { usage?: { cost?: { total?: number } } }
  function record(
    entry: Charge & { type: string; message?: Charge & { role: string }; purpose?: string },
    role: string,
  ) {
    const auxiliary = entry.type === 'model_usage'
    if (!auxiliary && !(entry.type === 'message' && entry.message?.role === 'assistant')) return
    const cost = (auxiliary ? entry : entry.message)?.usage?.cost?.total
    if (typeof cost !== 'number' || !Number.isFinite(cost)) {
      incomplete = true
      return
    }
    const name = auxiliary ? bi('辅助 ', 'Auxiliary ') + (entry.purpose ?? bi('其他', 'other')) : role
    totals.set(name, (totals.get(name) ?? 0) + cost)
  }
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === 'message' || entry.type === 'model_usage') record(entry, 'Lead')
    if (entry.type === 'custom' && entry.customType === childType) {
      const id = (entry.data as { id?: string } | null)?.id
      if (id && /^[a-zA-Z0-9_-]+$/.test(id) && id !== '__advisor') ids.add(id)
    }
  }
  const dir = ctx.sessionManager.getArtifactsDir()
  async function journal(id: string, role: string) {
    if (!dir) {
      if (role === 'Sidekick') incomplete = true
      return
    }
    const input = createReadStream(join(dir, id + '.jsonl'))
    const cache = role === 'Sidekick' ? new CacheObservation() : undefined
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (!line) continue
        try {
          const entry = JSON.parse(line)
          record(entry, role)
          cache?.observe(entry)
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err
          incomplete = true
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || role !== 'Advisor') incomplete = true
    } finally {
      input.destroy()
    }
    const summary = cache?.line(role)
    if (summary) workers.push(summary + ' · ' + id)
  }
  for (const id of ids) await journal(id, 'Sidekick')
  await journal('__advisor', 'Advisor')
  let sum = 0
  const lines = []
  for (const [name, cost] of totals) {
    sum += cost
    lines.push(name + ' $' + cost.toFixed(4))
  }
  return [
    bi('会话记录小计 $', 'Recorded session subtotal $') +
      sum.toFixed(4) +
      (incomplete ? bi('（记录不完整）', ' (incomplete records)') : ''),
    ...lines,
    ...workers,
    bi(
      '含各分支已记录费用，保活见 /keepalive',
      'Includes all recorded branches. For keepalive see /keepalive.',
    ),
  ].join('\n')
}
