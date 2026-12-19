import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { bi } from './preferences.js'
import { CacheObservation } from './cache.js'
const brief = (s: unknown) =>
  typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 160) : ''
export async function report(ctx: ExtensionContext, action: string, childType: string, keepalive: string) {
  const [kind, n, ...rest] = action.split(/\s+/),
    limit = Number(n ?? 20)
  if (kind === 'log' && (!Number.isSafeInteger(limit) || limit < 1 || rest.length)) return '/fusion log [N]'
  let read = 0,
    write = 0
  const ids = new Map<string, string>()
  for (const entry of ctx.sessionManager.getBranch()) {
    if (kind === 'cache' && entry.type === 'reset_boundary') {
      ids.clear()
      read = write = 0
    }
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      read += entry.message.usage?.cacheRead ?? 0
      write += entry.message.usage?.cacheWrite ?? 0
    }
    if (entry.type === 'custom' && entry.customType === childType) {
      const data = entry.data as { id: string; sidekick: string } | null
      if (data?.id && /^[a-zA-Z0-9_-]+$/.test(data.id)) ids.set(data.id, data.sidekick)
    }
  }
  if (!ids.size && kind !== 'cache') return bi('当前分支尚无 Sidekick 记录', 'No Sidekick recorded on this branch.')
  const dir = ctx.sessionManager.getArtifactsDir(),
    lines: string[] = [],
    log: { time: number; line: string }[] = []
  if (kind === 'cache') lines.push(
    bi('主会话缓存读取 ', 'Main session cache read ') + read + bi(' · 写入 ', ' · written ') + write + ' tokens',
    keepalive,
  )
  for (const [id, model] of ids) {
    const cache = kind === 'cache' ? new CacheObservation() : undefined
    let reply = '',
      missing = !dir
    const calls = new Map<string, { start: number; summary: string }>()
    if (dir) {
      const input = createReadStream(join(dir, id + '.jsonl'))
      try {
        for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
          if (!raw) continue
          const entry = JSON.parse(raw)
          if (cache) {
            cache.observe(entry)
            continue
          }
          if (entry.type !== 'message') continue
          const m = entry.message
          if (m.role === 'assistant' && Array.isArray(m.content))
            for (const p of m.content) {
              if (p.type === 'text' && p.text) reply = brief(p.text)
              if (p.type === 'toolCall')
                calls.set(p.id, {
                  start: Date.parse(entry.timestamp),
                  summary: brief(p.arguments?.i ?? p.arguments?.path),
                })
            }
          if (m.role === 'toolResult') {
            const call = calls.get(m.toolCallId)
            calls.delete(m.toolCallId)
            const ms = m.durationMs ?? (call ? m.timestamp - call.start : NaN)
            log.push({
              time: m.timestamp,
              line: [
                id,
                m.isError ? '✗' : '✓',
                brief(m.toolName),
                call?.summary,
                Number.isFinite(ms) && ms >= 0
                  ? (m.durationMs == null ? '≈' : '') + (ms / 1000).toFixed(1) + 's'
                  : '',
              ]
                .filter(Boolean)
                .join(' '),
            })
          }
        }
      } catch (error) {
        if (!(error instanceof SyntaxError) && !(error as NodeJS.ErrnoException).code) throw error
        missing = true
      } finally {
        input.destroy()
      }
    }
    const summary = cache?.line('Sidekick')
    if (summary) lines.push(summary + ' · ' + id)
    if (kind === 'history') lines.push([id, model, 'history://' + id, reply].filter(Boolean).join(' · '))
    if (missing) lines.push(id + bi(' · 记录不可用', ' · journal unavailable'))
  }
  if (kind === 'log')
    lines.push(
      ...log
        .sort((a, b) => a.time - b.time)
        .slice(-limit)
        .map((x) => x.line),
    )
  return lines.join('\n') || bi('没有已记录的工具调用', 'No recorded tool calls.')
}
