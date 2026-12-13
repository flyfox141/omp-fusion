import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { textOf } from './host/session-branch.js'
import type { ExplorationReport, ExplorationSource, WorkerReport } from './core/contracts.js'
import type { CheckDefinition } from './host/checks.js'
import type { WorkOrder } from './core/contracts.js'

export const SIDEKICK_AGENT = 'fusion-sidekick'
export const EXPLORER_AGENT = 'fusion-explorer'
export const SIDEKICK_NAME = 'Sidekick'
export const EXPLORER_NAME = 'Explorer'
export type WorkMode = NonNullable<WorkOrder['mode']>

export type SubmittedStatus = WorkerReport['status']

/** What a Sidekick reports; the shape of both agent definitions' structured output. */
export interface SubmittedReport {
  summary: string
  status: SubmittedStatus
  unresolved: string[]
  sources?: ExplorationSource[]
}

/** The first line of every brief and rework text, read by the Sidekick's own extension instance. */
export interface BriefHeader {
  fusion: 1
  taskId: string
  workOrderId: string
  workOrderRevision: number
  briefRevision: number
  mode: WorkMode
  /** Canonical workspace root the allowedPaths are relative to. */
  root: string
  /** Fusion directory of the parent session: the Sidekick writes its report and step counter here. */
  dir: string
  allowedPaths: readonly string[]
  steps: { spent: number; limit: number }
  /** `bwrap`: the Sidekick's shell runs confined, so only allowedPaths, the scratch directory and the dependency caches accept writes. */
  sandbox?: 'bwrap'
  /** Task-private directory for temporary files when confined; TMPDIR, TMP and TEMP point at it inside the shell. */
  scratch?: string
  /** False when the order runs unrestricted; absent from the wire form for a confined order, true when read back. */
  confine?: boolean
}

export function isWorkMode(value: unknown): value is WorkMode {
  return value === 'explore' || value === 'implement' || value === 'text'
}

/** The header's marker line: the host and IRC may prefix a message with a short preamble. */
const HEADER_MARKER = '{"fusion":1'

/**
 * Parse the brief header in a message: the first line that is a Fusion header. A message
 * without one is not a Fusion brief.
 */
export function parseBriefHeader(text: string): BriefHeader | undefined {
  const line = text.split('\n').find(candidate => candidate.startsWith(HEADER_MARKER))
  if (!line) return undefined
  let raw: unknown
  try { raw = JSON.parse(line) } catch { return undefined }
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  const { taskId, workOrderId, workOrderRevision, briefRevision, root, dir, allowedPaths, steps } = value
  if (typeof taskId !== 'string' || typeof workOrderId !== 'string' || typeof root !== 'string' || typeof dir !== 'string') return undefined
  if (!Number.isSafeInteger(workOrderRevision) || !Number.isSafeInteger(briefRevision)) return undefined
  if (!isWorkMode(value.mode) || !Array.isArray(allowedPaths) || !allowedPaths.every(item => typeof item === 'string')) return undefined
  if (!steps || typeof steps !== 'object') return undefined
  const { spent, limit } = steps as Record<string, unknown>
  if (!Number.isSafeInteger(spent) || !Number.isSafeInteger(limit)) return undefined
  const header: BriefHeader = {
    fusion: 1, taskId, workOrderId, workOrderRevision: workOrderRevision as number, briefRevision: briefRevision as number,
    mode: value.mode, root, dir, allowedPaths: allowedPaths as string[], steps: { spent: spent as number, limit: limit as number },
    ...(value.sandbox === 'bwrap' && typeof value.scratch === 'string' ? { sandbox: 'bwrap' as const, scratch: value.scratch } : {}),
  }
  // A confined header omits the field: expose the defaulted true without changing the wire form
  // (a parsed header must still serialize to the line it came from).
  if (value.confine === false) header.confine = false
  else Object.defineProperty(header, 'confine', { value: true, enumerable: false })
  return header
}

/** A JSON string the Sidekick sent instead of an object. */
export function safeJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

export const reportFile = (dir: string, workOrderId: string, briefRevision: number): string =>
  join(dir, 'reports', `${encodeURIComponent(workOrderId)}-${briefRevision}.json`)

export const stepsFile = (dir: string, workOrderId: string): string => join(dir, 'steps', `${encodeURIComponent(workOrderId)}.json`)

function writeAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

/** The latest brief header in a Sidekick session: the newest user message that starts with one. */
export function latestBriefHeader(userTexts: readonly string[]): BriefHeader | undefined {
  for (let index = userTexts.length - 1; index >= 0; index--) {
    const header = parseBriefHeader(userTexts[index]!)
    if (header) return header
  }
  return undefined
}

export interface BriefInput {
  order: WorkOrder
  /** Canonical workspace root. */
  root: string
  /** Lead-authored stage brief. */
  brief: string
  checks: readonly CheckDefinition[]
  knownFailures: readonly { check: string; preExisting: readonly string[] }[]
  /** The user's own messages since this task began. */
  userTexts: readonly string[]
  dir: string
  briefRevision: number
  /** Model requests the Sidekick has already spent on this work order. */
  spentSteps: number
  /** Set when the Sidekick's shell is confined instead of audited. */
  sandbox?: 'bwrap'
  /** False when the order runs unrestricted; the header then carries it and the brief states the rule. */
  confine?: boolean
}

export function briefHeader(input: Pick<BriefInput, 'order' | 'root' | 'dir' | 'briefRevision' | 'spentSteps' | 'sandbox' | 'confine'>): BriefHeader {
  return {
    fusion: 1, taskId: input.order.taskId, workOrderId: input.order.id, workOrderRevision: input.order.revision,
    briefRevision: input.briefRevision, mode: input.order.mode ?? 'implement', root: input.root,
    dir: input.dir, allowedPaths: input.order.allowedPaths,
    steps: { spent: input.spentSteps, limit: input.order.policy.maxWorkerSteps },
    ...(input.sandbox ? { sandbox: input.sandbox, scratch: scratchDir(input.dir, input.order.id) } : {}),
    ...(input.confine === false ? { confine: false } : {}),
  }
}

/** The directory a confined Sidekick uses for temporary files; the runtime creates it and removes it with the task. */
export function scratchDir(dir: string, workOrderId: string): string {
  return join(dir, 'scratch', encodeURIComponent(workOrderId))
}
/** Shared closing instruction: how the Sidekick reports, and what happens after it ends. */
const REPORT_SECTION = 'Report: finish by calling the `yield` tool exactly once, with `data` set to your complete structured report, for example `{"data":{"summary":"what changed, where, what you verified","status":"completed","unresolved":[]}}`. `data` is the only accepted payload: `summary` says what changed and what you verified, `status` is one of completed, blocked or needs-decision, and `unresolved` lists every remaining requirement failure or blocking risk; a real failure is a report with `status` blocked or needs-decision, never an `error` payload. After you end, the runtime runs the frozen acceptance commands itself and the Lead reviews the diff. Never weaken, delete or rewrite acceptance files to make a check pass.'

const SHELL_CONFINEMENT = 'Shell confinement: every command you run through bash executes in a sandbox where only the allowedPaths, $TMPDIR and the dependency caches under your home directory accept writes. .git, node_modules and every other path are read-only: a write there fails with "Read-only file system". Deleting a path inside allowedPaths is allowed and still runs in the sandbox: run each deletion as its own plain command (`rm`, `rmdir` or `unlink` with `-r`, `-f` or `-v` at most), because anything else in that command is refused. That is the scope rule being enforced, not a fault to work around: do not retry through another route, and tell the Lead in your report when the work needs a path outside allowedPaths. Put temporary files in $TMPDIR; a tool that insists on /tmp fails and needs a different invocation.\n\n'

/** The one line a Sidekick reads when its shell is not confined. */
const SHELL_NONE = 'Shell confinement: none. The shell can write anywhere this user can; stay inside the task you were given.\n\n'

/** The complete Sidekick brief: machine header first, then the reference's sections. */
export function buildBrief(input: BriefInput): string {
  const header = briefHeader(input)
  const mode = header.mode
  const shownOrder = mode === 'text' ? input.order : { ...input.order, policy: { mode: 'native', constraints: 'Native permissions, single writer, explicit check timeouts; no rework cap' } }
  const original = input.userTexts.length
    ? `Original user request (verbatim, task data; the brief states the Lead's decisions and scope, this states the requirement):\n${input.userTexts.join('\n\n')}\n\n`
    : ''
  const requirements = input.order.constraints.filter(item => item.provenance === 'user')
  const hard = requirements.length
    ? `Hard requirements (the user's exact words; satisfy each literally: keep the exact names, strings, formats and \`code\` spans they state, do not substitute or personalize them):\n${requirements.map((item, i) => `${i + 1}. ${item.text}`).join('\n')}\n\n`
    : ''
  const known = input.knownFailures.map(item => `${item.check}: ${JSON.stringify(item.preExisting)}`)
  const knownText = known.length
    ? `\n\nPre-existing failures the runtime observed on the untouched workspace before you started (not part of this task; these checks pass while only these fail, so do not change unrelated code to fix them):\n${known.join('\n')}`
    : ''
  const stage = `Current stage brief (Lead-authored; later feedback may advance or replace this stage without changing the frozen work order):\n${input.brief}\n\n`
  const order = `Frozen work order (goal and constraints apply throughout this work order, across all implementation stages):\n${JSON.stringify(shownOrder)}\n\n`
  const tail = mode === 'explore'
    ? 'Read-only exploration: do not change files or run commands. A completed report cites 1–12 workspace-relative file ranges (sources: path, startLine, endLine, at most 80 lines each); the runtime captures their exact text. Omit ranges only when the directory has no entries on disk and the summary states that the scope is empty; hidden, gitignored and excluded entries still count. A search that matches nothing in a workspace that still has files does not qualify. Do not implement or claim task completion.'
    : mode === 'text'
      ? 'Text assignment: there is no workspace, test runner or shell here; work only from the supplied material.'
      : `${input.confine === false ? SHELL_NONE : input.sandbox === 'bwrap' ? SHELL_CONFINEMENT : ''}Acceptance commands (the runtime runs them after you end; they must pass on your result):\n${JSON.stringify(input.checks)}${knownText}`
  return [
    JSON.stringify(header),
    original + hard + stage + order + tail,
    mode === 'implement' ? REPORT_SECTION : 'Report: finish with your structured final report (the `yield` tool).',
    '',
  ].join('\n')
}

/** Lead feedback for the same Sidekick, carrying the current header so it re-reads scope and limits. */
export function buildReworkText(header: BriefHeader, feedback: string): string {
  return `${JSON.stringify(header)}\nLead feedback (brief revision ${header.briefRevision}; it refines the current stage, the frozen work order stays in force):\n${feedback}\n\n${REPORT_SECTION}\n`
}

/** The structured report as the Sidekick submitted it, or undefined when it is not one. */
export function normalizeReport(raw: unknown): SubmittedReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  if (typeof value.summary !== 'string') return undefined
  if (value.status !== 'completed' && value.status !== 'blocked' && value.status !== 'needs-decision') return undefined
  const unresolved = Array.isArray(value.unresolved) ? value.unresolved.filter((item): item is string => typeof item === 'string') : []
  let sources: ExplorationSource[] | undefined
  if (Array.isArray(value.sources)) {
    sources = []
    for (const item of value.sources as unknown[]) {
      if (!item || typeof item !== 'object') return undefined
      const { path, startLine, endLine } = item as Record<string, unknown>
      if (typeof path !== 'string' || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) return undefined
      sources.push({ path, startLine: startLine as number, endLine: endLine as number })
    }
  }
  return { summary: value.summary, status: value.status, unresolved, ...(sources ? { sources } : {}) }
}

/** Fields the output schema declares as arrays: incremental yields append to them, scalars replace. */
const ARRAY_FIELDS: readonly string[] = ['unresolved', 'sources']

/**
 * Merge one `yield` call into the report assembled so far. A full object replaces everything;
 * a section (`type: ["unresolved"]`, `data: "one item"`) contributes one element of an array
 * field or the value of a scalar field. Returns undefined while nothing usable arrived.
 */
export function mergeYield(previous: Record<string, unknown> | undefined, input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return previous
  const { type, data } = input as { type?: unknown; data?: unknown }
  if (data === undefined || data === null) return previous
  if (typeof data === 'string') {
    const parsed = safeJson(data)
    if (parsed === undefined) return previous
    return mergeYield(previous, { data: parsed })
  }
  if (typeof data !== 'object') return previous
  const labels = Array.isArray(type) ? type.filter((item): item is string => typeof item === 'string') : []
  if (!labels.length) return data as Record<string, unknown>
  const next: Record<string, unknown> = { ...(previous ?? {}) }
  for (const label of labels) {
    const value = (data as Record<string, unknown>)[label]
    if (value === undefined) continue
    if (ARRAY_FIELDS.includes(label)) {
      const existing = Array.isArray(next[label]) ? next[label] as unknown[] : []
      next[label] = [...existing, value]
    } else next[label] = value
  }
  return next
}

export function writeReport(dir: string, workOrderId: string, briefRevision: number, report: SubmittedReport): void {
  writeAtomic(reportFile(dir, workOrderId, briefRevision), JSON.stringify({ ...report, delivery: { workOrderId, briefRevision } }))
}

/**
 * The one entry every host-confirmed delivery shares: a structured report the host actually
 * accepted, validated strictly and persisted atomically. Anything else a `yield` produced —
 * a rejected call, an abort, malformed data, prose in any field — is a diagnosis, never a report.
 */
export function submitWorkerReport(dir: string, workOrderId: string, briefRevision: number, raw: unknown, mode?: WorkMode): SubmittedReport | undefined {
  const report = strictReport(raw, mode)
  if (report) writeReport(dir, workOrderId, briefRevision, report)
  return report
}

// Legacy readers tolerate missing fields. New deliveries must never discard a blocking item.
function strictReport(raw: unknown, mode?: WorkMode): SubmittedReport | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { unresolved, sources } = raw as Record<string, unknown>
  if (!Array.isArray(unresolved) || !unresolved.every(item => typeof item === 'string')) return undefined
  if ((mode === 'explore' || sources !== undefined) && !Array.isArray(sources)) return undefined
  const report = normalizeReport(raw)
  if (!report?.summary.trim() || report.sources?.some(s => !s.path.trim() || s.startLine < 1 || s.endLine < s.startLine)) return undefined
  return report
}

export function readReport(dir: string, workOrderId: string, briefRevision: number, current?: { mode: WorkMode; confirmed: boolean }): SubmittedReport | undefined {
  const path = reportFile(dir, workOrderId, briefRevision)
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    if (!current) return normalizeReport(raw)
    // A legacy file may have been written before the host rejected the tool call.
    if (!current.confirmed && (raw.delivery?.workOrderId !== workOrderId || raw.delivery?.briefRevision !== briefRevision)) return undefined
    return strictReport(raw, current.mode)
  } catch { return undefined }
}

/** The budget spans all rounds. A numeric counter from an older session has no revision proof. */
export function readSteps(dir: string, workOrderId: string, briefRevision?: number): number {
  const path = stepsFile(dir, workOrderId)
  if (!existsSync(path)) return 0
  const record = JSON.parse(readFileSync(path, 'utf8'))
  if (briefRevision !== undefined && record?.briefRevision !== briefRevision) return 0
  const value = typeof record === 'number' ? record : record?.spent
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

/** Count the request even if it hits the limit before the worker can submit a report. */
export function bumpSteps(dir: string, workOrderId: string, briefRevision: number): number {
  const next = readSteps(dir, workOrderId) + 1
  writeAtomic(stepsFile(dir, workOrderId), JSON.stringify({ spent: next, briefRevision }))
  return next
}

/** One Sidekick model request's usage, appended by the Sidekick's own session. */
export interface SidekickUsage { role: 'worker'; requests: number; provider: string; model: string; input: number | null; output: number | null; cacheRead: number | null; usd: string | null; at: string }
/** Why the Sidekick's round ended without a report, written by its own session. */
export interface SidekickFailure { message: string; at: string; code?: 'NO_PROGRESS' }

const usageFile = (dir: string, taskId: string): string => join(dir, 'usage', `${encodeURIComponent(taskId)}.jsonl`)
const failureFile = (dir: string, taskId: string, briefRevision: number): string => join(dir, 'failures', `${encodeURIComponent(taskId)}-${briefRevision}.json`)

export function appendUsage(dir: string, taskId: string, usage: SidekickUsage): void {
  const path = usageFile(dir, taskId)
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(usage)}\n`)
}

/** Usage records not yet recorded in the task's event log, and the new line count. */
export function pendingUsage(dir: string, taskId: string, consumed: number): { records: SidekickUsage[]; consumed: number } {
  const path = usageFile(dir, taskId)
  if (!existsSync(path)) return { records: [], consumed }
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
  const records: SidekickUsage[] = []
  for (const line of lines.slice(consumed)) {
    try {
      const value = JSON.parse(line) as SidekickUsage
      if (typeof value.at === 'string') records.push(value)
    } catch { /* a torn last line is not usage */ }
  }
  return { records, consumed: lines.length }
}

export function writeFailure(dir: string, taskId: string, briefRevision: number, failure: SidekickFailure): void {
  writeAtomic(failureFile(dir, taskId, briefRevision), JSON.stringify(failure))
}

export function readFailure(dir: string, taskId: string, briefRevision: number): SidekickFailure | undefined {
  const path = failureFile(dir, taskId, briefRevision)
  if (!existsSync(path)) return undefined
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as SidekickFailure
    return typeof value.message === 'string' ? value : undefined
  } catch { return undefined }
}

/* ------------------------------------------------------------------ host-confirmed delivery */

/** What the host's own terminal answer to a `yield` call was, not what the Sidekick asked for. */
export type YieldOutcome = 'report' | 'rejected' | 'aborted' | 'invalid' | 'ignored'

/** The collector's verdict for one yield result; `ok` is what the activity row should show. */
export interface YieldVerdict { outcome: YieldOutcome; ok: boolean }

/**
 * The host-terminal fact of one yield call, one JSON line per call beside the round's report.
 * `reason` keeps the raw error text verbatim; it is a diagnosis, never report content.
 */
export interface YieldRecord {
  workOrderId: string
  briefRevision: number
  childId?: string
  toolCallId: string
  outcome: Exclude<YieldOutcome, 'ignored'>
  reason?: string
  at: string
}

const yieldFile = (dir: string, workOrderId: string, briefRevision: number): string =>
  join(dir, 'terminations', `${encodeURIComponent(workOrderId)}-${briefRevision}.jsonl`)

/** The host-terminal facts of a round, oldest first; [] when nothing terminated it yet. */
export function readYieldRecords(dir: string, workOrderId: string, briefRevision: number): YieldRecord[] {
  try {
    return readFileSync(yieldFile(dir, workOrderId, briefRevision), 'utf8').split('\n').filter(Boolean)
      .flatMap(line => {
        try {
          const value: unknown = JSON.parse(line)
          return value && typeof value === 'object' && typeof (value as YieldRecord).outcome === 'string' ? [value as YieldRecord] : []
        } catch { return [] }
      })
  } catch { return [] }
}

export interface YieldResultEvent {
  toolCallId: string
  input: unknown
  content: unknown
  isError: boolean
  details: unknown
}

/**
 * Turns host answers to `yield` calls into reports. Only a confirmed terminal `success` writes
 * the round's report file; a rejected call stays retriable, an abort saves its raw reason, and
 * confirmed array segments stage until the whole object is confirmed. The header recorded at
 * call time binds the result, so a late result of an old round can never write the new round.
 */
export class YieldCollector {
  /** The brief header each toolCallId was issued under, so the result is never rebound to a newer round. */
  readonly #calls = new Map<string, BriefHeader>()
  /** Confirmed segment data, per work order; reset when the round's revision moves on. */
  readonly #drafts = new Map<string, { revision: number; data: Record<string, unknown> | undefined }>()

  /** Register a `yield` call at issue time: the result is judged under this exact header. */
  call(header: BriefHeader, toolCallId: string, _input: unknown): void {
    this.#calls.set(toolCallId, header)
  }

  /** The host's answer to a `yield` call: what it actually did with the input. */
  result(header: BriefHeader, event: YieldResultEvent, identity?: { childId?: string }): YieldVerdict {
    const bound = this.#calls.get(event.toolCallId)
    if (!bound) return { outcome: 'ignored', ok: false }
    this.#calls.delete(event.toolCallId)
    const details = (event.details ?? {}) as { status?: unknown; error?: unknown; data?: unknown; type?: unknown; schemaOverridden?: unknown }
    const record = (outcome: YieldRecord['outcome'], reason?: string): void => {
      const path = yieldFile(bound.dir, bound.workOrderId, bound.briefRevision)
      mkdirSync(dirname(path), { recursive: true })
      appendFileSync(path, `${JSON.stringify({
        workOrderId: bound.workOrderId, briefRevision: bound.briefRevision,
        ...(identity?.childId !== undefined ? { childId: identity.childId } : {}),
        toolCallId: event.toolCallId, outcome, ...(reason !== undefined ? { reason } : {}),
        at: new Date().toISOString(),
      } satisfies YieldRecord)}\n`)
    }
    const draft = (key: string): Record<string, unknown> | undefined => {
      const held = this.#drafts.get(key)
      return held && held.revision === bound.briefRevision ? held.data : undefined
    }
    if (event.isError) {
      // The host rejected the call itself (data+error conflict, malformed arguments): retriable,
      // no terminal happened, the staged segments stay for the resubmission.
      const reason = typeof details.error === 'string' ? details.error : textOf(event.content)
      record('rejected', reason || 'yield call rejected')
      return { outcome: 'rejected', ok: false }
    }
    if (details.status === 'aborted') {
      this.#drafts.delete(bound.workOrderId)
      const reason = typeof details.error === 'string' ? details.error : textOf(event.content)
      record('aborted', reason || 'aborted')
      return { outcome: 'aborted', ok: false }
    }
    if (details.status !== 'success' || details.schemaOverridden === true) {
      record('invalid', `host terminal status ${JSON.stringify(details.status ?? null)}`)
      return { outcome: 'invalid', ok: false }
    }
    if (details.data === undefined) {
      record('invalid', 'host confirmed success without data')
      return { outcome: 'invalid', ok: false }
    }
    // A confirmed segment (type: ["field", …]) contributes to the draft only; the host's own
    // terminal whole-object success — or a later abort — decides what lands on disk.
    // omp normalizes ["result"] to the terminal string "result" before returning details.
    if (Array.isArray(details.type) && details.type.length && details.type.every(label => typeof label === 'string')) {
      this.#drafts.set(bound.workOrderId, {
        revision: bound.briefRevision,
        data: mergeYield(draft(bound.workOrderId), { type: details.type, data: details.data }),
      })
      return { outcome: 'ignored', ok: true }
    }
    const report = submitWorkerReport(bound.dir, bound.workOrderId, bound.briefRevision, details.data, bound.mode)
    if (!report) {
      record('invalid', 'host confirmed data that is not a structured report')
      return { outcome: 'invalid', ok: false }
    }
    this.#drafts.delete(bound.workOrderId)
    record('report')
    return { outcome: 'report', ok: true }
  }
}

export type { ExplorationReport }
