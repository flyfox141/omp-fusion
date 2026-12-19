import { bi } from './preferences.js'

type Tier = { ephemeral5m?: number; ephemeral1h?: number }
export function lifetime(tier?: Tier) {
  // Mixed writes can lose their short-lived suffix first.
  if (tier?.ephemeral5m) return 300
  if (tier?.ephemeral1h) return 3600
}

interface Sample {
  provider: string
  model: string
  timestamp: number
  role: string
  stopReason?: string
  usage?: { input?: number; cacheRead?: number; cacheWrite?: number; cttl?: Tier }
}

// Transient, one per role while rendering a command. Never retain a message body.
export class CacheObservation {
  private id = ''
  private read = 0
  private written = 0
  private total = 0
  private previous = 0
  private ttl?: number
  private sent = 0
  private invalidated = false

  observe(raw: unknown, expected?: string) {
    const entry = raw as { type: string; customType?: string; message?: Sample }
    if (entry.type === 'reset_boundary') this.id = ''
    if (entry.type === 'compaction' || entry.customType === 'shake-delta-v1') this.invalidated = true
    const m = entry.message
    if (entry.type !== 'message' || m?.role !== 'assistant' || !m.provider || !m.model || !m.usage ||
        m.stopReason === 'error' || m.stopReason === 'aborted') return
    const id = m.provider + '/' + m.model
    if (expected && id !== expected) return
    this.previous = this.id === id && !this.invalidated ? this.read + this.written : 0
    this.invalidated = false
    this.id = id
    this.read = m.usage.cacheRead ?? 0
    this.written = m.usage.cacheWrite ?? 0
    this.total = this.read + this.written + (m.usage.input ?? 0)
    this.sent = m.timestamp
    this.ttl = lifetime(m.usage.cttl)
  }

  line(role: string) {
    if (!this.id || !this.total) return ''
    const fields = [role + ' ' + this.id, bi('上次命中 ', 'last hit ') + (100 * this.read / this.total).toFixed(1) + '%',
      bi('读/写 ', 'read/write ') + this.read + '/' + this.written,
      bi('缓存前缀 ', 'prefix ') + (this.read + this.written)]
    if (this.previous) fields.push(bi('前缀复用估计 ', 'est. reuse ') + Math.min(100, 100 * this.read / this.previous).toFixed(1) + '%')
    if (this.invalidated) fields.push(bi('历史已改写，估计失效', 'invalidated by history rewrite'))
    else if (!this.ttl || !this.sent || this.sent > Date.now()) fields.push(bi('TTL 未知', 'TTL unknown'))
    else {
      const remaining = this.ttl - Math.floor((Date.now() - this.sent) / 1000)
      fields.push(this.ttl === 300 ? '5m' : '1h', remaining > 0
        ? bi('预计有效，剩余 ', 'estimated warm, remaining ') + remaining + 's'
        : bi('预计已过期', 'estimated expired'))
    }
    return fields.join(' · ')
  }
}
