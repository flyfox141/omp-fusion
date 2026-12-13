import type { ActivityCall } from './activity.js'
import type { TaskState } from './core/task/state.js'
import { bi } from './settings.js'
import { formatTokens, formatUsd } from './usage.js'
import type { UsageSummary } from './usage.js'

export interface RoleRun {
  running?: boolean
  /** Epoch ms this run started at. */
  since?: number
}

export interface StatusView {
  /** The open task; absent between tasks. */
  state?: TaskState
  usage?: UsageSummary
  reworkRounds?: number
  /** Registry id of the bound Sidekick. */
  childId?: string
  /** Status of the last validation result, if any. */
  lastResult?: string
  /** Sidekick model requests spent on the current work order. */
  steps?: { spent: number; limit: number }
  busy?: 'validating' | 'awaiting'
  /** Short model names of the two roles. */
  models?: { lead?: string; sidekick?: string }
  /** Each role's own run: both can run at once, and each timer starts with that role. */
  roles?: { lead?: RoleRun; sidekick?: RoleRun }
  now?: number
  /** Spinner frame; it advances while a role works. */
  frame?: number
  /** Name of the work-order directory, when it is not the session directory. */
  root?: string
}

const PHASES: Record<string, [zh: string, en: string]> = {
  READY: ['就绪', 'ready'],
  PLANNING: ['规划中', 'planning'],
  DIRECT: ['直接回答', 'direct'],
  WORKER_RUNNING: ['Sidekick 运行中', 'Sidekick running'],
  REVIEWING: ['待审查', 'awaiting review'],
  REWORK: ['待返工', 'rework pending'],
  WAITING_APPROVAL: ['等待批准', 'waiting for approval'],
  WAITING_USER: ['等待用户', 'waiting for user'],
  WAITING_BUDGET: ['等待额度', 'waiting for quota'],
  RECOVERING: ['恢复中', 'recovering'],
  PAUSED: ['已暂停', 'paused'],
  STOPPING: ['停止中', 'stopping'],
  NEEDS_DECISION: ['需要决定', 'needs a decision'],
  FAILED: ['失败', 'failed'],
  COMPLETED: ['已完成', 'completed'],
  CANCELLED: ['已取消', 'cancelled'],
}

export function phaseLabel(phase: string): string {
  const text = PHASES[phase]
  return text ? bi(text[0], text[1]) : phase
}

/** Phases the status line spells out; the others are already shown by the working-role marker. */
const QUIET_PHASES = new Set(['READY', 'PLANNING', 'DIRECT', 'WORKER_RUNNING', 'COMPLETED', 'CANCELLED'])

const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const GREEN = '\x1b[32m'
const RED = '\x1b[31m'
const RESET = '\x1b[0m'
const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'

/** The text without its terminal attributes, for assertions and for surfaces that take plain text. */
export function plainStatus(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

function elapsed(since: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}

/** East Asian wide ranges that reach this panel: kana, CJK, Hangul, fullwidth forms, emoji. */
function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1f64f) || (code >= 0x1f900 && code <= 0x1f9ff) || code >= 0x20000
}

const cellsOf = (ch: string): number => (isWide(ch.codePointAt(0) ?? 0) ? 2 : 1)

/** Terminal cells the text takes: a wide character counts two. */
export function cellWidth(text: string): number {
  let cells = 0
  for (const ch of text) cells += cellsOf(ch)
  return cells
}

/** The text wrapped to `cells` terminal cells per line, never inside a wide character. Nothing is dropped. */
export function wrapCells(text: string, cells: number): string[] {
  const lines: string[] = []
  let current = ''
  let used = 0
  for (const ch of text) {
    const width = cellsOf(ch)
    if (used + width > cells && current) { lines.push(current); current = ''; used = 0 }
    current += ch
    used += width
  }
  if (current) lines.push(current)
  return lines.length ? lines : ['']
}

/** The text cut to at most `cells` terminal cells, never inside a wide character. */
export function cutCells(text: string, cells: number): string {
  let out = ''
  let used = 0
  for (const ch of text) {
    used += cellsOf(ch)
    if (used > cells) break
    out += ch
  }
  return out
}

/**
 * One status-bar line: the two models (omp's model segment already names Fusion), the one
 * working marked and emphasized, then only the facts that are currently true (a round in
 * progress, a pending decision, money spent).
 */
export function renderStatus(view: StatusView): string {
  const unconfigured = bi('未配置', 'unconfigured')
  const lead = view.models?.lead ?? unconfigured
  const sidekick = view.models?.sidekick ?? unconfigured
  const now = view.now ?? Date.now()
  const working = Boolean(view.roles?.lead?.running || view.roles?.sidekick?.running)
  const model = (role: 'lead' | 'sidekick', name: string): string => {
    const run = view.roles?.[role]
    if (!run?.running) return `${DIM}${name}${RESET}`
    // The two spinners advance independently, so two running roles are distinguishable.
    const frame = FRAMES[((view.frame ?? 0) + (role === 'sidekick' ? 3 : 0)) % FRAMES.length]
    const time = run.since === undefined ? '' : ` ${DIM}· ${elapsed(run.since, now)}${RESET}`
    return `${GREEN}${BOLD}${frame}${RESET} ${GREEN}${BOLD}${name}${RESET}${time}`
  }
  // omp separates items in its own status line with a middle dot.
  const arrow = working ? `${DIM}·${RESET}` : '·'
  const pair = `${model('lead', lead)} ${arrow} ${model('sidekick', sidekick)}`
  const parts = [pair]
  if (view.busy === 'validating') parts.push(bi('验收中', 'validating'))
  const phase = view.state?.phase
  if (phase && !working && !QUIET_PHASES.has(phase)) parts.push(phaseLabel(phase))
  if ((view.reworkRounds ?? 0) > 0) parts.push(bi(`返工 ${view.reworkRounds}`, `rework ${view.reworkRounds}`))
  const usd = view.usage?.total.usd
  if (usd !== undefined && (view.usage?.total.requests ?? 0) > 0) {
    parts.push(usd === null ? bi('费用未知', 'cost unknown') : formatUsd(usd))
  }
  if (view.root) parts.push(`${DIM}@${view.root}${RESET}`)
  return parts.join(' · ')
}

/** What the live step panel shows: the Sidekick round and its recorded calls. */
export interface LivePanelView {
  sidekick?: string
  round?: number
  steps?: { spent: number; limit: number }
  /** Epoch ms the round started at. */
  since?: number
  now?: number
  frame?: number
  /** Terminal width the lines are cut to. */
  width?: number
  calls?: readonly ActivityCall[]
}

/** The live step panel: a header with the Sidekick, round, steps and elapsed time, then the
 * last calls newest at the bottom. A running call shows the spinner, a finished one its
 * duration, a failed one a red cross. Rows are drawn by the dock at the width it passes, so
 * each is cut to that width in terminal cells.
 */
export function livePanel(view: LivePanelView): string[] {
  const width = Math.max(20, view.width ?? 80)
  const header = [
    bi('Sidekick', 'Sidekick'),
    view.sidekick ?? bi('未配置', 'unconfigured'),
    bi(`第 ${view.round ?? 1} 轮`, `round ${view.round ?? 1}`),
    view.steps ? bi(`步数 ${view.steps.spent}/${view.steps.limit}`, `steps ${view.steps.spent}/${view.steps.limit}`) : undefined,
    view.since ? elapsed(view.since, view.now ?? Date.now()) : undefined,
  ].filter(Boolean).join(' · ')
  const lines = [cutCells(header, width)]
  for (const call of (view.calls ?? []).slice(-6)) {
    // omp's own completed tool rows use these markers; the colour still says ok or error.
    const symbol = call.state === 'running' ? FRAMES[(view.frame ?? 0) % FRAMES.length] : call.state === 'error' ? '' : ''
    const duration = call.state !== 'running' && call.durationMs !== undefined ? `${(call.durationMs / 1000).toFixed(1)}s` : ''
    const head = `${symbol} ${call.tool.padEnd(8)} `
    // The duration follows the summary: a row is cut to the width in terminal cells, never padded to it.
    const tail = duration ? `  ${duration}` : ''
    const plain = `${head}${cutCells(call.summary, Math.max(0, width - cellWidth(head) - cellWidth(tail)))}${tail}`
    lines.push(call.state === 'ok'
      ? `${GREEN}${plain.slice(0, 1)}${RESET}${plain.slice(1)}`
      : call.state === 'error' ? `${RED}${plain.slice(0, 1)}${RESET}${plain.slice(1)}` : plain)
  }
  return lines
}

/** How the round of a `fusion_wait` call ended. */
export interface WaitRound {
  /** Tool calls the Sidekick made in this round. */
  calls?: number
  /** Seconds the wait lasted. */
  seconds?: number
  ended: 'settled' | 'interrupted'
}

/** One line for a finished wait: the Sidekick, its calls, its time and how the round ended. */
export function roundLine(round: WaitRound): string {
  return [
    bi('Sidekick', 'Sidekick'),
    round.calls === undefined ? undefined : bi(`${round.calls} 次调用`, `${round.calls} ${round.calls === 1 ? 'call' : 'calls'}`),
    round.seconds === undefined ? undefined : bi(`等待 ${elapsed(0, round.seconds * 1000)}`, `waited ${elapsed(0, round.seconds * 1000)}`),
    round.ended === 'interrupted' ? bi('被打断', 'interrupted') : bi('已交付', 'delivered'),
  ].filter(Boolean).join(' · ')
}

/** Terminal cells the rows under a `fusion_wait` row are cut to: the transcript gives them no width. */
const WAIT_CARD_WIDTH = 120

/** One row a transcript presenter draws: plain text, or spans carrying theme tokens for their colour. */
export type PresenterRow = string | readonly { t: string; s?: string }[]

/** The live steps as presenter rows: the marker glyph keeps its colour on its own span, the rest is muted.
 * The panel's own ANSI is dropped; the span tokens carry the colour instead. A running call's marker has no
 * token, so the terminal animates it; a finished one is success, a failed one error.
 */
export function presenterRows(rows: readonly string[]): PresenterRow[] {
  return rows.map((raw, index) => {
    const row = plainStatus(raw)
    if (index === 0) return [{ t: row, s: 'muted' }]
    const marker = row.slice(0, 1)
    const rest = row.slice(1)
    if (marker === '\u{f00c}') return [{ t: marker, s: 'success' }, { t: rest, s: 'muted' }]
    if (marker === '\u{f00d}') return [{ t: marker, s: 'error' }, { t: rest, s: 'muted' }]
    return [{ t: marker }, { t: rest, s: 'muted' }]
  })
}

/** The compact presentation of a transcript block: the text of its row and the presenter rows drawn under it. */
export interface WaitCardPresentation { label: string; rows: PresenterRow[] }

/**
 * What a `fusion_wait` call adds in the transcript: the Sidekick's live steps under its row while the wait runs,
 * one line for the round after it. omp draws them only while it consults transcript presenters; undefined leaves
 * omp's own row. The label keeps the row's own text (the tool and the brief of its intent), which a presentation
 * without one blanks. Each row is a span array with theme tokens, so the markers are coloured like omp's tool rows.
 */
export function waitCardPresentation(input: {
  details?: { fusionLive?: LivePanelView; fusionRound?: WaitRound }
  partial: boolean
  /** The call's intent (`i` argument): its text before the first colon is the row's summary. */
  intent?: unknown
}): WaitCardPresentation | undefined {
  const { details, partial } = input
  let rows: PresenterRow[] | undefined
  if (details && partial && details.fusionLive) {
    rows = presenterRows(livePanel({ ...details.fusionLive, width: WAIT_CARD_WIDTH }))
  } else if (details?.fusionRound) {
    rows = [[{ t: roundLine(details.fusionRound), s: 'muted' }]]
  }
  if (!rows) return undefined
  const brief = typeof input.intent === 'string' ? input.intent.split(':')[0]!.trim() : ''
  return { label: ['fusion_wait', brief].filter(Boolean).join(' '), rows }
}

/** Editor widget (off by default): the numbers the status line leaves out. */
export function renderWidget(view: StatusView): string[] {
  if (!view.state || !view.usage) return []
  const { state, usage } = view
  const lines = [bi('Fusion', 'Fusion')]
  lines.push(`${bi('阶段', 'Phase')}: ${phaseLabel(state.phase)}`)
  if (view.childId) lines.push(`Sidekick: ${view.childId}`)
  lines.push(`${bi('返工轮次', 'Rework rounds')}: ${view.reworkRounds ?? 0}`)
  if (view.steps) lines.push(`${bi('Sidekick 步数', 'Sidekick steps')}: ${view.steps.spent}/${view.steps.limit}`)
  const money = (usd: number | null) => (usd === null ? bi('费用未知', 'cost unknown') : formatUsd(usd))
  lines.push(`${bi('Lead', 'Lead')}: ${formatTokens(usage.lead.input)} in · ${formatTokens(usage.lead.output)} out · ${money(usage.lead.usd)}`)
  lines.push(`${bi('Sidekick', 'Sidekick')}: ${formatTokens(usage.sidekick.input)} in · ${formatTokens(usage.sidekick.output)} out · ${money(usage.sidekick.usd)}`)
  if (view.lastResult) lines.push(`${bi('最近结果', 'Last result')}: ${view.lastResult}`)
  return lines
}
