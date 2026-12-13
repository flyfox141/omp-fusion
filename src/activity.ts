import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { textOf } from './host/session-branch.js'

/**
 * The Sidekick's tool activity, one JSON line per event. The status line reads the last call
 * and `/fusion log` renders the recent ones, so the user sees what the Sidekick is doing
 * instead of a bare timer. This is diagnostics: a failure to record must never fail a session.
 */
export interface ActivityEntry {
  /** Running number of a call within its work order. */
  number?: number
  /** ISO timestamp of the call or its result. */
  at?: string
  /** The tool call id, which ties a result to its call. */
  id?: string
  tool?: string
  summary?: string
  ok?: boolean
  durationMs?: number
  /** The first characters of the result's text output, line breaks collapsed. */
  output?: string
  cut?: boolean
}

/** A call and its result merged into one row, for the live panel and `fusion_wait`. */
export interface ActivityCall {
  number?: number
  at?: string
  tool: string
  summary: string
  state: 'running' | 'ok' | 'error'
  durationMs?: number
}

const CALL_LIMIT = 200
const OUTPUT_LIMIT = 240

function clipped(text: string, max: number): { text: string; cut: boolean } {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? { text: collapsed.slice(0, max), cut: true } : { text: collapsed, cut: false }
}

/** Append one activity entry; nothing about it may break the Sidekick's session. */
export function appendActivity(dir: string, workOrderId: string, entry: ActivityEntry): void {
  try {
    mkdirSync(join(dir, 'activity'), { recursive: true })
    appendFileSync(join(dir, 'activity', `${encodeURIComponent(workOrderId)}.jsonl`), `${JSON.stringify(entry)}\n`)
  } catch { /* diagnostics only: the Sidekick's session keeps running */ }
}

/** The last `limit` entries of a work order, oldest first. */
export function readActivity(dir: string, workOrderId: string, limit: number): ActivityEntry[] {
  if (limit <= 0) return []
  try {
    const lines = readFileSync(join(dir, 'activity', `${encodeURIComponent(workOrderId)}.jsonl`), 'utf8').split('\n').filter(Boolean)
    const entries: ActivityEntry[] = []
    for (const line of lines.slice(-limit)) {
      try {
        const parsed: unknown = JSON.parse(line)
        if (parsed && typeof parsed === 'object') entries.push(parsed as ActivityEntry)
      } catch { /* a torn line does not hide the others */ }
    }
    return entries
  } catch {
    return []
  }
}

/** The one-line summary of a call: a shell command, a path/pattern, or compact JSON. */
export function activityFromCall(toolName: string, input: Record<string, unknown>): { summary: string; cut: boolean } {
  const raw = toolName === 'bash' && typeof input.command === 'string'
    ? input.command
    : typeof input.path === 'string'
      ? input.path
      : typeof input.pattern === 'string' ? input.pattern : JSON.stringify(input)
  const head = clipped(raw, CALL_LIMIT)
  return { summary: head.text, cut: head.cut }
}

/** A result's outcome and output head, with line breaks collapsed. */
export function activityFromResult(toolName: string, isError: boolean, content: unknown): { ok: boolean; output: string; cut: boolean } {
  const head = clipped(textOf(content), OUTPUT_LIMIT)
  return { ok: !isError, output: head.text, cut: head.cut }
}

export function recordActivityStart(
  dir: string, order: string, entry: { id: string; at: string; number: number; tool: string },
  sourceTool: string, input: Record<string, unknown>,
): void {
  appendActivity(dir, order, { ...entry, summary: activityFromCall(sourceTool, input).summary })
}

export function recordActivityEnd(
  dir: string, order: string, entry: { id: string; at: string; durationMs: number },
  sourceTool: string, isError: boolean, content: unknown, okOverride?: boolean,
): void {
  const result = activityFromResult(sourceTool, isError, content)
  appendActivity(dir, order, { ...entry, ...result, ok: okOverride ?? result.ok })
}

/** Merge call entries with their result entries, keeping only calls. */
export function mergeActivity(entries: readonly ActivityEntry[]): ActivityCall[] {
  const rows: ActivityCall[] = []
  const byId = new Map<string, ActivityCall>()
  for (const entry of entries) {
    if (entry.tool !== undefined) {
      const row: ActivityCall = { number: entry.number, at: entry.at, tool: entry.tool, summary: entry.summary ?? '', state: 'running' }
      if (entry.id !== undefined) byId.set(entry.id, row)
      rows.push(row)
      continue
    }
    if (entry.ok === undefined) continue
    const row = entry.id !== undefined ? byId.get(entry.id) : undefined
    if (!row) continue
    row.state = entry.ok ? 'ok' : 'error'
    if (entry.durationMs !== undefined) row.durationMs = entry.durationMs
  }
  return rows
}

/** `/fusion log`: each call with its result and duration, then the output head indented. */
export function renderActivity(entries: readonly ActivityEntry[]): string {
  const lines: string[] = []
  const headers = new Map<string, number>()
  for (const entry of entries) {
    if (entry.tool !== undefined) {
      const clock = entry.at?.slice(11, 19) ?? ''
      const index = lines.length
      if (entry.id !== undefined) headers.set(entry.id, index)
      lines.push(`${entry.number ?? '?'}. ${clock} ${entry.tool}  ${entry.summary ?? ''}`)
      continue
    }
    if (entry.ok === undefined) continue
    const index = entry.id !== undefined ? headers.get(entry.id) : undefined
    const label = `${entry.ok ? 'ok' : 'error'}${entry.durationMs !== undefined ? ` ${entry.durationMs}ms` : ''}`
    if (index !== undefined) lines[index] = `${lines[index]} · ${label}`
    else lines.push(`${entry.at?.slice(11, 19) ?? ''} ${label}`)
    if (entry.output) lines.push(`    ${entry.output}`)
  }
  return lines.join('\n')
}
