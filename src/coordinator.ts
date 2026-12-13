import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { EpochId, OperationId, SessionId, SnapshotId, TaskId } from './core/contracts.js'
import type {
  ExplorationReport,
  FusionEvent,
  PhysicalRoute,
  RoleUsageRecord,
  WorkOrder,
  WorkerReport,
} from './core/contracts.js'
import { TERMINAL_PHASES } from './core/contracts.js'
import { WorkOrderId } from './core/contracts.js'
import type { TaskState } from './core/task/state.js'
import { mergeActivity, readActivity, recordActivityEnd, recordActivityStart } from './activity.js'
import { digestOf } from './core/digest.js'
import { EVENT_CONFLICT, FusionError } from './core/errors.js'

import { appendCapturedReviewResult, persistReviewRequest } from './core/review/dispatch.js'
import { classifyReview } from './core/review/protocol.js'
import { assertCurrentSubject } from './core/review/ticket.js'
import type { FusionStore } from './core/task/store.js'
import { artifactText, CHECK_RUN_IN_PROGRESS, CHECK_RUN_INCOMPLETE, CHECK_RUN_STALE, CHECK_SOURCE_MUTATION, collectCheckReceipts, runBaseline, scoreCheckReceipts } from './checks.js'
import type { CheckExec, CheckOutcome } from './checks.js'
import { auditCandidate } from './host/audit.js'
import { confinedCommand, precreateAllowedPaths, prepareScratch, removeUnusedPrecreated, writableOverlays } from './host/confinement.js'
import type { AuditResult } from './host/audit.js'
import { captureChangeBase, captureChangePaths, saveChangeManifest } from './host/change-evidence.js'
import type { ChangeBase } from './host/change-evidence.js'
import { checkPrograms, freezeChecks, probeMissingPrograms } from './host/checks.js'
import type { CheckDefinition, FrozenCheck } from './host/checks.js'
import { evidencePage } from './host/evidence-page.js'
import { captureExploration, citedEvidenceChanged, scopeDirectoryEmpty } from './host/exploration.js'
import {
  DEFAULT_POLICY,
  directTurnLeavesWorkOpen,
  ESCALATE_AFTER_REWORKS,
  isBareContinuation,
  MAX_LEAD_SUBMISSIONS,
  missingLiteralSpans,
  normalizeChecks,
  normalizeQuote,
  rewrittenTests,
  substantiveReview,
} from './host/rules.js'
import { changedPaths, pathAllowed, snapshotWorkspace, workspacePath, workspaceRelative } from './host/workspace.js'
import type { SnapshotScope, WorkspaceSnapshot } from './host/workspace.js'
import type { WorkerJobState } from './host/worker-terminal.js'
import { targetPaths } from './gates.js'
import type { PendingDispatch } from './gates.js'
import {
  briefHeader,
  buildBrief,
  buildReworkText,
  EXPLORER_AGENT,
  EXPLORER_NAME,
  pendingUsage,
  scratchDir,
  readFailure,
  readReport,
  readSteps,
  SIDEKICK_AGENT,
  SIDEKICK_NAME,
  submitWorkerReport,
  readYieldRecords,
} from './sidekick.js'
import type { WorkMode } from './sidekick.js'

/** Explicit provider quota or billing exhaustion; a bare 429 is transient pressure, not this. */
export function isQuotaFailure(message: string): boolean {
  return /insufficient_quota|billing_hard_limit_reached|quota[_\s-]?(?:exceeded|exhausted)|exceeded your current quota|usage limit|用量上限|额度.*(?:用完|耗尽)/i.test(message)
}

/**
 * omp's assistant stop reasons in the review protocol's vocabulary. Anything else is no
 * evidence of success: a review is only complete when its message ended cleanly.
 */
export function reviewFinishReason(stopReason: string | null | undefined): string | null {
  switch (stopReason) {
    case 'stop': return 'stop'
    case 'toolUse': return 'tool_calls'
    case 'length': return 'length'
    case 'error': return 'error'
    case 'aborted': return 'aborted'
    default: return null
  }
}

/** Host-side task record: everything the reducer's state does not carry. */
export interface RuntimeRecord {
  schemaVersion: 1
  taskId: string
  root: string
  /** Document id of the frozen base snapshot. */
  baseRef: string
  /** Exact pre-edit bytes; absent on text and exploration orders. */
  changeBase?: ChangeBase
  checks: readonly FrozenCheck[]
  reworkRounds: number
  continuationRounds: number
  briefRevision: number
  submitted?: { summary: string; unresolved: string[]; status: WorkerReport['status'] }
  explorationSubmitted?: ExplorationReport
  verification?: TaskState['verification']
  verificationReasons?: readonly string[]
  takeover?: boolean
  /** Why the runtime unlocked takeover, and how many Lead write rounds it has used. */
  escalation?: string
  leadSubmissions?: number
  /** A quiescent Sidekick cannot admit more requests for this work order. */
  workerStepStop?: { workOrderId: string; requests: number; limit: number }
  /** Sidekick usage lines already recorded as task events. */
  usageLines?: number
  /** The bound Sidekick is gone: the next rework starts a replacement with the frozen order. */
  restartNeeded?: boolean
  /** Consecutive settlements without a report. */
  incompleteRounds?: number
  pendingDispatch?: PendingDispatch & { workOrderId: string; briefRevision: number; claimedBy?: string; followUps?: string[] }
  frozenRework?: { agentId: string; text: string; token: string; followUps?: string[]; claimedBy?: string; claimedAt?: string; continuingJobId?: string }
  /** Registry id of the bound Sidekick. */
  childId?: string
  /** A Sidekick round is outstanding for this brief revision; jobId binds it to the host job. */
  awaiting?: { briefRevision: number; since: string; jobId?: string; continuingJobId?: string; synchronous?: boolean }
  validation?: ValidationRecord
  /** Paths the snapshots cover under confinement (allowedPaths and the acceptance definitions); absent for a whole-tree audit. */
  scope?: readonly string[]
  /** `bwrap`: the Sidekick's shell is confined, so nothing outside the scope can change. */
  sandbox?: 'bwrap'
  /** The work order's mode: only an implementation order has a workspace scope to confine. */
  mode?: WorkMode
  /** The work order's confinement mode: true keeps scoped snapshots and the path gate, false audits nothing. */
  confine?: boolean
  /** Workspace-relative paths the Lead wrote itself during this order: the manifest attributes them to `lead`. */
  leadEdits?: string[]
}

/** Facts the Lead's review is gated on, captured when the report was validated. */
export interface AuditFacts {
  complete: boolean
  failure?: string
  changedPaths: string[]
  scopeViolations: string[]
  ignoredPathChanges: string[]
  definitionChanged: string[]
  literalSpansMissing: { requirement: number; span: string }[]
  rewrittenTests: { path: string; removedLines: number; deleted?: boolean }[]
}

export interface ValidationRecord {
  briefRevision: number
  at: string
  status: string
  /** The JSON `fusion_wait` returns for this round. */
  payload: string
  ticketId?: string
  evidenceRef?: string
  audit?: AuditFacts
  /** The workspace snapshot this validation judged; a candidate verdict dies with it. */
  candidate?: string
}

interface TaskIndex {
  schemaVersion: 1
  title: string
  createdAt: string
  /** This task's first user message; absent when it continues the previous task's request. */
  firstUserEntryId?: string
  /**
   * The last session entry before this task's first prompt ('' = session start): every user
   * message after it belongs to this task.
   */
  afterEntryId?: string
  /** The frozen order and brief revision this prompt arrived during, when it became its own task. */
  duringTaskId?: string
  duringBriefRevision?: number
  /** Digest of the complete prompt, used to deduplicate delivery without truncating its identity. */
  promptDigest?: string
  /** This task continues the request of another task of this session whose work order was accepted. */
  continuesTaskId?: string
  /** Set by input and cleared by the first before_agent_start delivery; never a content-only dedup key. */
  pendingDelivery?: boolean
}

/** A check as the Lead writes it; defaults are filled by `normalizeChecks`. */
export type LooseCheck = Parameters<typeof normalizeChecks>[0][number]

export interface DelegateArgs {
  /** A Lead-authored direct task: no verbatim user requirements are frozen, as in Devin. */
  direct?: boolean
  mode: WorkMode
  goal: string
  brief: string
  constraints?: readonly string[]
  allowedPaths?: readonly string[]
  /** Confine the Sidekick's shell and the acceptance commands. Defaults to a non-empty allowedPaths. */
  confine?: boolean
  checks?: readonly LooseCheck[]
  requirements?: readonly string[]
  /** The user's own messages since this task began. */
  userTexts: readonly string[]
  root: string
  solutionSpace?: string
  signal?: AbortSignal
  /** Recorded in the order policy, so a check receipt's policyDigest tells the two workflows apart. */
  workflow?: 'direct' | 'strict'
}

export interface ReviewArgs {
  decision: 'accept' | 'rework' | 'needs-decision'
  reason: string
  requirements?: readonly { index: number; met: boolean; evidence: string }[]
  /** Stop reason of the Lead's assistant message that issued this review call. */
  finishReason: string | null
  /** Required exactly for a `candidate-review-ready` round: the evidenceRef fusion_wait returned for it. */
  candidateEvidenceRef?: string
}

export interface ReworkArgs {
  feedback: string
  addAllowedPaths?: readonly string[]
  checks?: readonly LooseCheck[]
  /** Queued follow-up task IDs this feedback handles, as returned by an interrupted fusion_wait. */
  followUps?: readonly string[]
}

export interface CoordinatorDeps {
  store: FusionStore
  /** Fusion directory of the parent session (reports, step counters). */
  dir: string
  exec: CheckExec
  parent: SessionId
  routes: { lead: PhysicalRoute; sidekick: PhysicalRoute }
  /** Canonical workspace of the session. */
  root: string
  /** Interval for rechecking the host job when no notification arrives. */
  settleGraceMs?: number
  now?: () => string
  id?: () => string
  /**
   * Confine the Sidekick's shell to the allowed paths instead of auditing the whole tree. The
   * host sets it where bubblewrap exists; snapshots then cover the allowed paths only.
   */
  confine?: boolean
  /** Called right after a task reached a terminal phase. */
  onTerminal?(taskId: TaskId): void
}


/** The safety cap on one `fusion_wait` call; user input, an abort or the round settling ends it earlier. */
const WAIT_CAP_MS = 30 * 60_000
/** A round that was just delivered may not be registered as a running job yet. */
const SETTLE_GRACE_MS = 5_000

const delay = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
  const abort = () => { clearTimeout(timer); reject(signal?.reason instanceof Error ? signal.reason : new Error('interrupted')) }
  signal?.addEventListener('abort', abort, { once: true })
})

const tail = (text: string, max: number): string => (text.length > max ? text.slice(-max) : text)


/**
 * Fusion task logic against the omp two-step dispatch: `fusion_delegate` freezes the work
 * order and returns `task` arguments, the `task` result binds the Sidekick, and validation
 * runs when the Sidekick's round ends. Every guarantee is enforced here, in program.
 */
export class FusionCoordinator {
  readonly #store: FusionStore
  readonly #dir: string
  readonly #exec: CheckExec
  readonly #parent: SessionId
  readonly #routes: CoordinatorDeps['routes']
  /** Set by every delegation: the work order fusion_wait and the Lead tools act on. */
  #activeTaskId?: TaskId
  readonly #root: string
  readonly #graceMs: number
  readonly #now: () => string
  readonly #id: () => string
  readonly #onTerminal: ((taskId: TaskId) => void) | undefined
  readonly #confine: boolean
  readonly #validations = new Map<string, Promise<string>>()
  /** Tasks whose Lead is blocked inside fusion_wait: the result goes to that call, not to a message. */
  readonly #holds = new Map<TaskId, Set<{ resolve: (reason?: 'user-input' | 'aborted' | 'cap') => void }>>()


  constructor(deps: CoordinatorDeps) {
    this.#store = deps.store
    this.#dir = deps.dir
    this.#exec = deps.exec
    this.#parent = deps.parent
    this.#routes = deps.routes
    this.#root = deps.root
    this.#graceMs = deps.settleGraceMs ?? SETTLE_GRACE_MS
    this.#now = deps.now ?? (() => new Date().toISOString())
    this.#id = deps.id ?? randomUUID
    this.#onTerminal = deps.onTerminal
    this.#confine = deps.confine ?? false
  }

  tasks(): TaskState[] {
    return this.#store.taskIds().flatMap(id => {
      const state = this.#store.load(id)
      return state ? [state] : []
    })
  }

  /** The task the Lead is working on: the one most recently delegated to, while it is still open. */
  openTask(): TaskState | undefined {
    if (this.#activeTaskId) {
      const active = this.tasks().find(state => state.taskId === this.#activeTaskId)
      if (active && !TERMINAL_PHASES.has(active.phase)) return active
    }
    return this.tasks().find(state => !TERMINAL_PHASES.has(state.phase))
  }

  /**
   * The task the user's current request belongs to. A later message joins an open task only
   * while it has no frozen work order; a prompt that arrives during one gets its own task,
   * hidden behind the running one until that reaches a terminal phase. A bare "continue"
   * always keeps the request it continues.
   */
  ensureTask(args: { prompt: string; boundaryEntryId?: string; delivery?: boolean; continueFrom?: TaskId }): TaskState {
    const open = this.openTask()
    if (open && (!open.currentWorkOrder || isBareContinuation(args.prompt))) return open
    // A request may carry several work orders in turn: the next one continues the task of the
    // request it belongs to and keeps that task's boundary, so its quoted user text is the same.
    const request = args.continueFrom === undefined ? undefined : this.#taskIndex(args.continueFrom)
    const prior = this.tasks().at(-1)
    const priorIndex = prior ? this.#taskIndex(prior.taskId) : undefined
    const continuation = request === undefined && Boolean(prior && priorIndex && isBareContinuation(args.prompt))
    const title = continuation ? priorIndex?.title ?? args.prompt : request ? request.title : args.prompt.replace(/\s+/g, ' ').trim().slice(0, 80)
    // `input` creates the follow-up before fusion_wait returns; before_agent_start then delivers
    // the same prompt. Reuse that record instead of creating a second task for one message.
    if (open?.currentWorkOrder && !continuation && request === undefined && args.delivery === true && args.boundaryEntryId !== undefined) {
      // The input event and the delivered prompt can have different branch tails: a blocked
      // fusion_wait writes its result between them. Match the queued prompt itself, then move
      // its boundary to delivery so userTextsFor starts at the actual user message.
      const existing = [...this.tasks()].reverse().find(candidate => {
        if (candidate.currentWorkOrder || TERMINAL_PHASES.has(candidate.phase)) return false
        const index = this.#taskIndex(candidate.taskId)
        return index.pendingDelivery === true && index.duringTaskId === open.taskId
          && index.duringBriefRevision === (this.#tryRuntime(open.taskId)?.briefRevision ?? 0)
          && index.promptDigest === digestOf(args.prompt)
      })
      if (existing) {
        const index = this.#taskIndex(existing.taskId)
        if (index.pendingDelivery || index.afterEntryId !== args.boundaryEntryId) {
          const key = `task-index:${existing.taskId}`
          const revision = this.#store.readDocument(key)?.revision ?? 0
          const { pendingDelivery: _consumed, ...delivered } = index
          this.#store.writeDocument(key, revision, { ...delivered, afterEntryId: args.boundaryEntryId })
        }
        return existing
      }
    }
    const index: TaskIndex = {
      schemaVersion: 1,
      title,
      createdAt: this.#now(),
      promptDigest: digestOf(args.prompt),
      ...(request
        ? { afterEntryId: request.afterEntryId, firstUserEntryId: request.firstUserEntryId, continuesTaskId: args.continueFrom }
        : continuation
          ? { afterEntryId: priorIndex?.afterEntryId, firstUserEntryId: priorIndex?.firstUserEntryId }
          : { afterEntryId: args.boundaryEntryId }),
      ...(open?.currentWorkOrder && !continuation && !request
        ? {
            duringTaskId: open.taskId,
            duringBriefRevision: this.#tryRuntime(open.taskId)?.briefRevision ?? 0,
            ...(args.delivery !== true ? { pendingDelivery: true } : {}),
          }
        : {}),
    }
    const taskId = TaskId(`fusion-${this.#id()}`)
    this.#store.create({
      schemaVersion: 1, id: this.#id(), taskId, seq: 1, revision: 1, type: 'task/created',
      createdAt: this.#now(), causeId: 'user', payload: { parent: this.#parent, selection: { kind: 'model', route: { provider: 'fusion', model: 'auto' } } },
    })
    this.#store.writeDocument(`task-index:${taskId}`, 0, index)
    this.#append(taskId, 'profile/frozen', { digest: digestOf({ profile: 'omp-model-fusion', ...this.#routes }), profileId: 'fusion-auto', version: 'omp-1' })
    return this.#state(taskId)
  }

  /**
   * The user's own messages of a task: everything after the entry that preceded its first
   * prompt ('' = from the start of the session), or from its first user message.
   */
  userTextsFor(taskId: TaskId, users: readonly { id: string; text: string }[], position: (entryId: string) => number | undefined): string[] {
    const index = this.#taskIndex(taskId)
    if (index.afterEntryId === '') return users.map(user => user.text)
    const anchor = index.afterEntryId ?? index.firstUserEntryId
    if (anchor === undefined) return users.map(user => user.text)
    const boundary = index.afterEntryId !== undefined ? position(anchor) : undefined
    if (index.afterEntryId !== undefined) {
      if (boundary === undefined) return users.slice(-1).map(user => user.text)
      return users.filter(user => (position(user.id) ?? -1) > boundary).map(user => user.text)
    }
    const at = users.findIndex(user => user.id === anchor)
    return at < 0 ? users.slice(-1).map(user => user.text) : users.slice(at).map(user => user.text)
  }

  runtime(taskId: TaskId): RuntimeRecord | undefined {
    return this.#tryRuntime(taskId)
  }

  /** Whether a Sidekick round is running or the task call that starts it is still out, its checks included. */
  roundInFlight(taskId: TaskId): boolean {
    const runtime = this.#tryRuntime(taskId)
    return Boolean(runtime?.awaiting || runtime?.pendingDispatch?.claimedBy)
  }

  /** Gate context for the Lead's `tool_call` handler. */
  leadGate(taskId: TaskId): { root: string; takeover: boolean; confine: boolean; allowedPaths: readonly string[]; escalation: string | undefined } {
    const state = this.#store.load(taskId)
    const runtime = this.#tryRuntime(taskId)
    return {
      root: runtime?.root ?? this.#root,
      takeover: Boolean(runtime?.takeover),
      confine: Boolean(runtime?.confine),
      allowedPaths: state?.currentWorkOrder?.allowedPaths ?? [],
      escalation: this.#escalation(taskId),
    }
  }

  /**
   * A file the Lead wrote itself inside the open work order's declared scope. The manifest
   * attributes it to `lead` instead of the Sidekick. The gate already refused anything outside.
   */
  noteLeadEdit(taskId: TaskId, toolName: string, input: Record<string, unknown>): void {
    const runtime = this.#tryRuntime(taskId)
    const allowedPaths = this.#store.load(taskId)?.currentWorkOrder?.allowedPaths ?? []
    if (!runtime || runtime.confine === false || !allowedPaths.length) return
    const paths = targetPaths(toolName, input)
      .map(target => workspaceRelative(runtime.root, target))
      .filter((path): path is string => path !== undefined && pathAllowed(path, allowedPaths))
    if (!paths.length) return
    this.#saveRuntime(taskId, { ...runtime, leadEdits: [...new Set([...(runtime.leadEdits ?? []), ...paths])] })
  }

  /* ------------------------------------------------------------------ delegation */

  async delegate(args: DelegateArgs): Promise<string> {
    // A new request gets its own work order even while another task is still open; an old
    // order must never block the next one. Bare continuations still join the running order.
    const taskId = this.ensureTask({ prompt: args.userTexts.at(-1) ?? args.goal }).taskId
    // A direct dispatch must be the one fusion_wait collects, even when an older task is open.
    this.#activeTaskId = taskId
    let state = this.#state(taskId)
    if (state.control.mode !== 'running' || state.control.budgetBlocked || state.control.recovering) {
      throw new Error(`The task is ${state.phase} (control ${state.control.mode}${state.control.budgetBlocked ? ', budget blocked' : ''}${state.control.recovering ? ', recovering' : ''}); use /fusion recover before delegating again.`)
    }
    if (state.outcomeUnknown || state.control.outcomeUnknown) throw new Error('An earlier effect is OUTCOME_UNKNOWN; reconcile it before a new work order.')
    const prior = this.#tryRuntime(taskId)
    if (prior?.pendingDispatch?.claimedBy) throw new Error('The frozen work order is already being dispatched: call fusion_wait for its report.')
    const mode = args.mode
    const promoting = mode === 'implement' && state.currentWorkOrder?.mode === 'explore'
    if (state.currentWorkOrder && !promoting) {
      throw new Error('A Sidekick already owns this task; use fusion_rework with model-authored feedback (after a report it can also add allowedPaths with addAllowedPaths, or correct checks).')
    }
    // Every implementation order is confined to the workspace, as Devin does it: allowedPaths
    // narrows that scope, and omitting it grants the whole workspace. `'.'` is the explicit
    // whole-workspace grant that pathAllowed and the snapshot understand, so the order, the
    // audit, the sandbox and the path gate all see the same scope. There is no opt-out.
    const declared = mode === 'implement' && (args.allowedPaths ?? []).some(path => path.trim())
    const allowedPaths = mode === 'implement'
      ? [...new Set((args.allowedPaths ?? []).map(path => path.trim()).filter(Boolean))]
      : []
    if (mode === 'implement' && !allowedPaths.length) allowedPaths.push('.')
    for (const path of allowedPaths) workspacePath(args.root, path)
    this.#cleanupPrecreated(taskId)
    const confine = mode === 'implement'
    const scoped = mode === 'implement'
    // The sandbox binds the scope only where bubblewrap exists; elsewhere the whole tree is audited.
    const sandboxed = scoped && this.#confine
    const definitions = mode === 'implement' ? normalizeChecks(args.checks ?? []) : []
    // Without a declared scope the sandbox still confines the Sidekick to the workspace, but no
    // whole-tree baseline is taken: a huge or partly unreadable workspace (/tmp, a home directory)
    // must stay dispatchable, and with the whole workspace in scope there is nothing out of scope
    // inside it to audit. An empty scope is the empty snapshot.
    const scope = declared
      ? this.#scopeFor(sandboxed, allowedPaths, definitions.flatMap(definition => definition.definitionPaths))
      : mode === 'implement' ? { kind: 'paths' as const, paths: [] } : undefined
    if (sandboxed) {
      // A missing allowed path is created first, empty: the sandbox binds that path, never its parent.
      this.#recordPrecreated(taskId, precreateAllowedPaths(realpathSync.native(args.root), allowedPaths))
    }
    const base = mode === 'text' ? this.#textBase(taskId)
      : snapshotWorkspace(args.root, scope)
    let evidence: WorkOrder['evidence'] = []
    if (promoting && prior && state.exploration) {
      const explored = state.phase === 'PLANNING' && state.exploration.workOrderId === state.currentWorkOrder!.id
        && state.exploration.status === 'completed' && state.exploration.snapshot === state.currentWorkOrder!.baseSnapshot
      if (state.exploration.status === 'completed') {
        const cited = citedEvidenceChanged(base.root, this.#base(prior), state.exploration)
        if (cited) throw new Error(`Cited exploration evidence changed: ${cited}. Frozen baseline ${state.currentWorkOrder!.baseSnapshot}. Unrelated files do not block a completed report; cite files that still match, or submit blocked or needs-decision to record the drift.`)
      }
      // An exploration that did not complete must not dead-end the task: implementation replaces it
      // once the Sidekick is quiescent, which it is whenever a fusion tool runs.
      if (explored) evidence = state.exploration.sources.map(source => source.excerpt)
    }
    const requirements = this.#requirements(mode, args.requirements, args.userTexts, args.direct === true)
    const order: WorkOrder = {
      schemaVersion: 1, mode, taskId, id: WorkOrderId(`wo-${this.#id()}`), operationId: OperationId(`op-${this.#id()}`), revision: state.revision,
      goal: args.goal,
      constraints: [
        ...(args.constraints ?? []).map((text, i) => ({
          id: `constraint-${i}`, text, mandatory: true, provenance: 'inferred' as const,
          source: { sessionId: this.#parent, eventSeq: state.seq },
        })),
        ...requirements.map((text, i) => ({
          id: `requirement-${i}`, text, mandatory: true, provenance: 'user' as const,
          source: { sessionId: this.#parent, eventSeq: state.seq },
        })),
      ],
      acceptance: [], allowedPaths,
      forbiddenActions: [
        ...(mode === 'explore' ? ['Write files or run commands during read-only exploration'] : []),
        'Change unrelated paths', 'Weaken frozen acceptance checks', 'Bypass native tool permissions',
      ],
      baseSnapshot: base.id, evidence, decisions: [], uncertainties: [],
      policy: { maxWorkerSteps: DEFAULT_POLICY.maxWorkerSteps, maxReworkRounds: DEFAULT_POLICY.maxReworkRounds, maxCapabilityUpgrades: 0, commandMaxSeconds: DEFAULT_POLICY.commandMaxSeconds, ...(args.workflow ? { workflow: args.workflow } : {}) },
    }
    let checks: FrozenCheck[] = mode === 'implement' ? freezeChecks(order, base.root, definitions) : []
    if (checks.length) await this.#preflightPrograms(base.root, checks.map(check => check.definition))
    // Pre-existing failures are measured on the untouched workspace and frozen into the plans.
    if (checks.some(check => check.definition.baseline)) {
      checks = await runBaseline({ store: this.#store, root: base.root, order, checks, exec: this.#checkExec(base.root, order.allowedPaths, order.id, sandboxed), signal: args.signal })
    }
    order.acceptance = checks.map(check => ({
      id: check.definition.id, description: check.definition.description, mandatory: true,
      verificationKind: check.plan.kind, planId: check.plan.id, planDigest: digestOf(check.plan),
    }))
    const definitionPaths = [...new Set(checks.flatMap(check => check.definition.definitionPaths))]
    const changeBase = scoped
      ? captureChangePaths(this.#store, taskId, base, base.entries.filter(entry => pathAllowed(entry.path, allowedPaths) || definitionPaths.includes(entry.path)).map(entry => entry.path))
      : undefined
    const userTexts = mode === 'text' ? [] : args.userTexts
    const brief = buildBrief({
      order, root: base.root, brief: args.brief, checks: checks.map(check => check.definition),
      knownFailures: checks.filter(check => check.plan.allowedFailures?.length).map(check => ({ check: check.definition.id, preExisting: check.plan.allowedFailures! })),
      userTexts, dir: this.#dir, briefRevision: 0, spentSteps: 0, sandbox: sandboxed ? 'bwrap' : undefined,
      confine: mode === 'implement' && !confine ? false : undefined,
    })
    const payloadRef = this.#store.putArtifact(taskId, Buffer.from(brief), 'text/plain').id
    const agent = mode === 'implement' ? SIDEKICK_AGENT : EXPLORER_AGENT
    const name = mode === 'implement' ? SIDEKICK_NAME : EXPLORER_NAME
    const reservedChild = SessionId(`fusion-sidekick-${order.id}`)
    if (sandboxed) prepareScratch(scratchDir(this.#dir, order.id))
    this.#baseRef(order.id, base)
    const runtime: RuntimeRecord = {
      schemaVersion: 1, taskId, root: base.root, baseRef: this.#baseDoc(order.id), ...(changeBase ? { changeBase } : {}), checks,
      ...(sandboxed ? { sandbox: 'bwrap' as const, scope: scope?.kind === 'paths' ? scope.paths : [] } : !declared ? { scope: [] as const } : {}),
      mode, confine,
      reworkRounds: 0, continuationRounds: 0, briefRevision: 0, incompleteRounds: 0,
      pendingDispatch: { brief, agent, name, token: order.id, workOrderId: order.id, briefRevision: 0 },
    }
    state = this.#state(taskId)
    if (state.intent !== 'DELEGATE') this.#append(taskId, 'intent/chosen', { intent: 'DELEGATE' })
    const prepared = this.#state(taskId)
    this.#store.transact(taskId, prepared.seq, persisted => ({
      events: [this.#event(taskId, prepared, 'work-order/prepared', { order, reservedChild })],
      outbox: [...persisted.outbox, { taskId: prepared.taskId, operationId: order.operationId, kind: 'native-worker', state: 'prepared', reservedChild, payloadRef }],
    }))
    this.#saveRuntime(taskId, runtime)
    return JSON.stringify({
      status: 'dispatch', taskId, workOrderId: order.id, mode,
      task: { agent, name, task: order.id, ...(args.solutionSpace ? { solutionSpace: args.solutionSpace } : {}) },
      next: 'Call the task tool exactly once with these arguments, unchanged: Fusion substitutes the frozen Sidekick brief for the task token. The Sidekick then works in the background; call fusion_wait to collect its report, the acceptance results and the change manifest.',
    })
  }

  /** The Lead called `task` for the frozen dispatch: one call per work order. */
  claimDispatch(taskId: TaskId, toolCallId: string): string | undefined {
    const runtime = this.#tryRuntime(taskId)
    const pending = runtime?.pendingDispatch
    if (!runtime || !pending) return undefined
    if (this.#state(taskId).control.recovering) return 'Inspect the interrupted dispatch and use /fusion recover before sending it again.'
    if (pending.claimedBy && pending.claimedBy !== toolCallId) return 'This work order is already being dispatched: do not start a second Sidekick. Call fusion_wait for its report.'
    this.#saveRuntime(taskId, { ...runtime, pendingDispatch: { ...pending, claimedBy: toolCallId } })
    return undefined
  }

  /** Approval denial can skip tool_result. The execution-end event may release only
   * the original claim. A normal result has already retired it or bound the child. */
  releaseFailedHandoff(tool: 'task' | 'write', toolCallId: string): void {
    for (const { taskId, phase } of this.tasks()) {
      if (TERMINAL_PHASES.has(phase)) continue
      const runtime = this.#tryRuntime(taskId)
      if (tool === 'task' && runtime?.pendingDispatch?.claimedBy === toolCallId) {
        this.#saveRuntime(taskId, { ...runtime, pendingDispatch: { ...runtime.pendingDispatch, claimedBy: undefined } })
        return
      }
      if (tool === 'write' && runtime?.frozenRework?.claimedBy === toolCallId) {
        const { claimedBy, claimedAt, continuingJobId, ...frozenRework } = runtime.frozenRework
        this.#saveRuntime(taskId, { ...runtime, frozenRework })
        return
      }
    }
  }

  /** `task` returned: bind the Sidekick, or record that it could not start. */
  onTaskResult(taskId: TaskId, result: { toolCallId: string; isError: boolean; details: unknown; text: string }): string | undefined {
    const runtime = this.#tryRuntime(taskId)
    const pending = runtime?.pendingDispatch
    const order = this.#store.load(taskId)?.currentWorkOrder
    if (!runtime || !pending || !order) return undefined
    // Only the task call that claimed this dispatch may bind a Sidekick or retire follow-ups.
    if (pending.claimedBy !== result.toolCallId) return undefined
    const details = (result.details ?? {}) as { progress?: { id?: string }[]; results?: { id?: string; structuredOutput?: { data?: unknown } }[]; async?: { jobId?: string } }
    const child = details.progress?.find(item => item.id)?.id ?? details.results?.find(item => item.id)?.id
    if (!child) {
      // Nothing is running: release the claim so the Lead can call task again with the same arguments.
      this.#saveRuntime(taskId, { ...runtime, pendingDispatch: { ...pending, claimedBy: undefined } })
      return `The Sidekick was not started, so nothing is running and the frozen work order is unchanged. Call task again with exactly the arguments fusion_delegate returned, correcting whatever this error names: ${tail(result.text, 400)}`
    }
    this.#append(taskId, 'child/accepted', { operationId: order.operationId, child: SessionId(child), messageId: result.toolCallId })
    this.#consumeFollowUps(taskId, pending.followUps ?? [])
    const row = this.#store.outbox(taskId).find(item => item.operationId === order.operationId)
    if (row?.state === 'prepared' || row?.state === 'dispatched') this.#store.advanceOutbox(taskId, order.operationId, row.state, 'accepted', { nativeMessageId: result.toolCallId })
    // A run that finished before the result was returned has its report in the result: the
    // same strict, host-confirmed entry the Sidekick session's own delivery uses.
    const synchronous = !details.async && details.results?.find(item => item.id === child)
    if (synchronous && !result.isError) submitWorkerReport(this.#dir, order.id, pending.briefRevision, synchronous.structuredOutput?.data, order.mode)
    this.#saveRuntime(taskId, {
      ...runtime, pendingDispatch: undefined, frozenRework: undefined, restartNeeded: false, childId: child,
      awaiting: { briefRevision: pending.briefRevision, since: this.#now(), ...(synchronous ? { synchronous: true } : { jobId: details.async?.jobId }) },
    })
    return undefined
  }

  /** The Lead issued the write that carries the frozen rework: one delivery per write call. */
  claimReworkDelivery(taskId: TaskId, toolCallId: string, continuingJobId?: string): string | undefined {
    const runtime = this.#tryRuntime(taskId)
    const frozen = runtime?.frozenRework
    if (!runtime || !frozen) return undefined
    if (frozen.claimedBy && frozen.claimedBy !== toolCallId) return 'This rework is already being delivered: do not write it twice. Call fusion_wait for its report.'
    this.#saveRuntime(taskId, { ...runtime, frozenRework: {
      ...frozen, claimedBy: toolCallId, claimedAt: frozen.claimedAt ?? this.#now(), continuingJobId: frozen.continuingJobId ?? continuingJobId,
    } })
    return undefined
  }

  /** Whether this exact write result delivered the currently frozen rework. */
  onReworkDelivered(taskId: TaskId, toolCallId: string): boolean {
    const state = this.#state(taskId)
    const runtime = this.#runtime(taskId)
    // Only the result of the write that claimed this exact frozen rework acknowledges it.
    if (!runtime.frozenRework || runtime.frozenRework.claimedBy !== toolCallId) return false
    const order = state.currentWorkOrder
    if (!order || !state.acceptedChild) throw new FusionError(EVENT_CONFLICT, 'rework delivered without a bound Sidekick')
    this.#append(taskId, 'child/accepted', { operationId: order.operationId, child: state.acceptedChild, messageId: toolCallId })
    this.#consumeFollowUps(taskId, runtime.frozenRework?.followUps ?? [])
    this.#saveRuntime(taskId, { ...runtime, frozenRework: undefined, awaiting: {
      briefRevision: runtime.briefRevision, since: runtime.frozenRework.claimedAt ?? this.#now(),
      continuingJobId: runtime.frozenRework.continuingJobId,
    } })
    return true
  }

  /** The Sidekick no longer exists; the next rework starts a replacement on the same work order. */
  onReworkDeliveryFailed(taskId: TaskId, toolCallId: string): string {
    const runtime = this.#tryRuntime(taskId)
    // A delayed error from an older write must not clear a newer frozen rework.
    if (runtime?.frozenRework?.claimedBy !== toolCallId) return 'An earlier rework delivery failed. The current round is unchanged.'
    this.#saveRuntime(taskId, { ...runtime, frozenRework: undefined, restartNeeded: true, awaiting: undefined })
    return 'The Sidekick is no longer resident. Call fusion_rework again with the same feedback and followUps: it returns task arguments for a replacement Sidekick that continues the frozen work order and counts the same rounds.'
  }

  /* ------------------------------------------------------------------ validation */

  validate(taskId: TaskId, signal?: AbortSignal): Promise<string> {
    const inflight = this.#validations.get(taskId)
    if (inflight) return inflight
    const revision = this.#runtime(taskId).briefRevision
    const run = this.#validateNow(taskId, signal).finally(() => {
      this.#validations.delete(taskId)
      const current = this.#tryRuntime(taskId)
      if (current?.awaiting?.briefRevision === revision) this.#saveRuntime(taskId, { ...current, awaiting: undefined })
      else this.#notify(taskId)
    })
    this.#validations.set(taskId, run)
    return run
  }

  // A yield result can precede in-flight writes. Only the host knows when the job ended.
  #workerState(runtime: RuntimeRecord | undefined, probe: () => WorkerJobState): WorkerJobState {
    return !runtime?.awaiting || runtime.awaiting.synchronous ? 'settled' : probe()
  }

  #cancelledRound(taskId: TaskId, record: RuntimeRecord): string {
    const payload = JSON.stringify({
      status: 'needs-decision', reasonCode: 'worker-cancelled', workerRunning: false,
      reason: 'The host cancelled this Sidekick job. No checks or review were started.',
      next: 'Explain the cancellation and retain the files. Wait for the user before resuming.',
    })
    this.#saveRuntime(taskId, { ...record, awaiting: undefined, restartNeeded: true,
      validation: { briefRevision: record.briefRevision, at: this.#now(), status: 'needs-decision', payload } })
    return payload
  }

  async poll(taskId: TaskId, probe: () => WorkerJobState): Promise<string | undefined> {
    const record = this.#tryRuntime(taskId)
    if (!record?.awaiting || this.#validations.has(taskId)) return undefined
    const job = this.#workerState(record, probe)
    if (job === 'cancelled') return this.#cancelledRound(taskId, record)
    if (job === 'settled') return this.validate(taskId)
  }

  /** `fusion_wait`: blocks until the round settles, the user interrupts, the call aborts or the cap hits. */
  async wait(taskId: TaskId, signal: AbortSignal | undefined, worker: () => WorkerJobState, eventual = true): Promise<string> {
    const state = this.#state(taskId)
    const runtime = this.#tryRuntime(taskId)
    // A dispatch issued in the same tool batch as this call binds the Sidekick a moment later.
    if (!state.currentWorkOrder || (!state.acceptedChild && !runtime?.pendingDispatch)) throw new Error('No Sidekick handoff is pending: call fusion_delegate, then task.')
    if (runtime?.takeover) throw new Error('Lead takeover must submit its own result with fusion_submit_result.')
    // The round has a result once its validation is stored and nothing is outstanding.
    const settled = (record: RuntimeRecord | undefined): string | undefined => {
      const validation = record?.validation
      if (!record || !validation || validation.briefRevision !== record.briefRevision || record.awaiting) return undefined
      // A candidate verdict judges one workspace snapshot; any later change re-audits rather than reuses it.
      if (validation.status === 'candidate-review-ready' && validation.candidate !== undefined && validation.candidate !== this.#snapshot(record).id) return undefined
      return validation.payload
    }
    if (runtime?.frozenRework && !eventual) throw new Error('The rework has not been sent: call write with the arguments fusion_rework returned.')
    const ready = settled(runtime)
    if (ready !== undefined) return ready
    // Input the user submitted before this call would sit in omp's queue until the round ends.
    if (this.#inputPending) return this.#interruptedReply(taskId, 'user-input')
    const deadline = Date.now() + WAIT_CAP_MS
    const dispatchDeadline = Date.now() + this.#graceMs
    let unknownSince: number | undefined
    for (;;) {
      if (signal?.aborted) return this.#interruptedReply(taskId, 'aborted')
      if (Date.now() >= deadline) return this.#interruptedReply(taskId, 'cap')
      const current = this.#tryRuntime(taskId)
      const done = settled(current)
      if (done !== undefined) return done
      const control = this.#controlGate(this.#state(taskId))
      if (control) return control
      const pending = current?.pendingDispatch ?? current?.frozenRework
      if (pending) {
        // A same-batch call can claim the handoff shortly after wait starts. An unsent
        // token cannot wake the wait by itself. Never resend a claimed handoff.
        if (!pending.claimedBy && Date.now() >= dispatchDeadline) {
          throw new Error(current?.frozenRework
            ? 'The rework has not been sent: call write with the arguments fusion_rework returned.'
            : 'The Sidekick was not started: call task with the frozen dispatch arguments.')
        }
        const reason = await this.#hold(taskId, pending.claimedBy ? deadline : dispatchDeadline, signal)
        if (reason === 'user-input' || reason === 'aborted') return this.#interruptedReply(taskId, reason)
        continue
      }
      if (current?.restartNeeded) return JSON.stringify({
        status: 'needs-decision', reasonCode: 'rework-undelivered',
        reason: 'The previous Sidekick is no longer resident. No new round was delivered.',
        next: 'Use fusion_rework with the outstanding feedback and followUps to start a replacement.',
      })
      const job = this.#validations.has(taskId) ? 'running' : this.#workerState(current, worker)
      if (job === 'cancelled' && current) return this.#cancelledRound(taskId, current)
      if (job !== 'settled') {
        // A missing job may be registering or may have fallen out of the host's recent list.
        // Keep awaiting intact so a later host confirmation can still wake the watcher.
        if (job === 'running') unknownSince = undefined
        else unknownSince ??= Date.now()
        if (current?.awaiting && unknownSince !== undefined && Date.now() - unknownSince >= this.#graceMs) {
          const payload = JSON.stringify({
            status: 'needs-decision', reasonCode: 'worker-state-unknown', childId: current.childId,
            reason: 'omp cannot confirm whether this Sidekick round ended. Its files have not been audited.',
            next: 'Inspect /jobs and /fusion log. Do not start a duplicate worker. Call fusion_wait again when the job is visible.',
          })
          this.#saveRuntime(taskId, { ...current, validation: { briefRevision: current.briefRevision, at: this.#now(), status: 'needs-decision', payload } })
          return payload
        }
        const reason = await this.#hold(taskId, Math.min(deadline, Date.now() + this.#graceMs), signal)
        if (reason === 'user-input' || reason === 'aborted') return this.#interruptedReply(taskId, reason)
        continue
      }
      // The round provably ended and nothing has validated it yet: run the checks inside this wait.
      void this.validate(taskId, signal).catch(() => undefined)
      const reason = await this.#hold(taskId, deadline, signal)
      if (reason !== undefined) return this.#interruptedReply(taskId, reason)
    }
  }

  /** Input the user submitted that the Lead has not read yet: a wait called before then returns at once. */
  #inputPending = false

  /** The user submitted input: release the blocked `fusion_wait`, and the next one if the input is still queued. */
  noteInput(args?: { prompt: string; boundaryEntryId?: string; delivery?: boolean }): TaskState | undefined {
    // The input event precedes before_agent_start: create the queued task now so the interrupted
    // wait can return its ID. ensureTask reuses it when the prompt is delivered.
    const task = args && args.prompt.trim() ? this.ensureTask(args) : undefined
    this.#inputPending = true
    for (const holds of [...this.#holds.values()]) for (const hold of [...holds]) hold.resolve('user-input')
    return task
  }

  /** The user's input reached the Lead: later waits block again. */
  inputDelivered(): void {
    this.#inputPending = false
  }

  /** Wait for the next state change, user input, an abort or the cap, whichever comes first. */
  #hold(taskId: TaskId, deadline: number, signal?: AbortSignal): Promise<'user-input' | 'aborted' | 'cap' | undefined> {
    let resolve!: (reason?: 'user-input' | 'aborted' | 'cap') => void
    const promise = new Promise<'user-input' | 'aborted' | 'cap' | undefined>(settle => { resolve = settle })
    const holds = this.#holds.get(taskId) ?? new Set()
    this.#holds.set(taskId, holds)
    let settled = false
    const entry = {
      resolve: (reason?: 'user-input' | 'aborted' | 'cap') => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        holds.delete(entry)
        if (!holds.size) this.#holds.delete(taskId)
        resolve(reason)
      },
    }
    const timer = setTimeout(() => entry.resolve('cap'), Math.max(0, deadline - Date.now()))
    const abort = () => entry.resolve('aborted')
    signal?.addEventListener('abort', abort, { once: true })
    holds.add(entry)
    return promise
  }

  #notify(taskId: TaskId): void {
    for (const hold of [...(this.#holds.get(taskId) ?? [])]) hold.resolve()
  }

  /** Sidekick model requests spent on a work order. */
  stepsSpent(workOrderId: string): number {
    return readSteps(this.#dir, workOrderId)
  }

  #interruptedReply(taskId: TaskId, reason: 'user-input' | 'aborted' | 'cap'): string {
    // One return per submission: a wait that follows must block, or the Lead would spin.
    if (reason === 'user-input') this.#inputPending = false
    const state = this.#state(taskId)
    const runtime = this.#runtime(taskId)
    const order = state.currentWorkOrder
    const calls = order ? mergeActivity(readActivity(this.#dir, order.id, 80)).slice(-5) : []
    const base = Date.parse(runtime.awaiting?.since ?? '') || Date.now()
    const next = reason === 'user-input'
      ? 'The user is writing to you: handle their message first. The Sidekick keeps running in the background; judge what the message means for the work it is doing, send fusion_rework if the direction changes, and call fusion_wait again once that point is handled.'
      : reason === 'aborted'
        ? 'The wait was interrupted. The Sidekick is still running: call fusion_wait to see what it is doing, or fusion_rework to change direction.'
        : 'The wait hit its safety cap. The Sidekick is still running: call fusion_wait to see what it is doing, or fusion_rework to change direction.'
    return JSON.stringify({
      status: 'interrupted', reason, childId: state.acceptedChild, briefRevision: runtime.briefRevision,
      followUps: this.#queuedFollowUps(taskId),
      mode: order?.mode ?? 'implement', elapsedMs: Math.max(0, Date.now() - base),
      activity: calls.map(call => ({ tool: call.tool, summary: call.summary, state: call.state, ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}) })),
      next,
    })
  }

  #controlGate(state: TaskState): string | undefined {
    if (state.control.mode === 'cancelled') {
      return JSON.stringify({ status: 'needs-decision', reasonCode: 'task-cancelled', reason: 'The task was cancelled; its candidate is not accepted.', next: 'Explain the cancellation to the user.' })
    }
    if (state.control.mode !== 'running' || state.control.budgetBlocked || state.control.recovering || state.outcomeUnknown || state.control.outcomeUnknown) {
      return JSON.stringify({
        status: 'needs-decision', reasonCode: 'control-gate', reason: `The task is ${state.phase} (control ${state.control.mode}${state.control.budgetBlocked ? ', budget blocked' : ''}${state.control.recovering ? ', recovering' : ''}${state.outcomeUnknown || state.control.outcomeUnknown ? ', outcome unknown' : ''}); its round cannot be audited yet.`,
        next: 'Use /fusion recover after reconciling the recorded facts; nothing was accepted.',
      })
    }
  }

  async #validateNow(taskId: TaskId, signal?: AbortSignal): Promise<string> {
    let runtime = this.#runtime(taskId)
    const state = this.#state(taskId)
    const order = state.currentWorkOrder
    if (!order) throw new Error('No work order is frozen for this task')
    try {
      runtime = this.#recordSidekickUsage(taskId, runtime)
      const control = this.#controlGate(state)
      if (control) return control
      const outcomes = readYieldRecords(this.#dir, order.id, runtime.briefRevision)
      const workerOutcome = outcomes.findLast(record => record.workOrderId === order.id && record.briefRevision === runtime.briefRevision &&
        (!record.childId || record.childId === runtime.childId) && record.outcome !== 'rejected')
      const persisted = runtime.submitted || (outcomes.length && workerOutcome?.outcome !== 'report') ? undefined :
        readReport(this.#dir, order.id, runtime.briefRevision, { mode: order.mode ?? 'implement', confirmed: workerOutcome?.outcome === 'report' })
      if (!runtime.submitted && persisted) {
        // The Sidekick reports through its structured output, persisted by its own session.
        const adopted = this.#adoptReport(taskId, runtime, order, persisted)
        if (typeof adopted === 'string') return adopted
        runtime = adopted
      }
      // A provider quota report outranks acceptance: the round ended for budget, not for work.
      if (!runtime.submitted) {
        const failure = readFailure(this.#dir, taskId, runtime.briefRevision)
        // Only an implementation order has a disk candidate that can be audited without a report.
        // An implicit whole-workspace grant has no baseline. Its empty snapshot cannot
        // bind a reportless sign-off to the files the checks actually saw.
        if (order.mode !== 'implement' || !runtime.checks.length || runtime.scope?.length === 0 || (failure && isQuotaFailure(failure.message))) {
          return this.#noReport(taskId, state, order, runtime)
        }
      }
      const base = this.#base(runtime)
      // Recording usage can advance the event sequence before exploration is committed.
      if (order.mode === 'explore') return this.#validateExploration(taskId, this.#state(taskId), order, runtime)
      const candidate = this.#snapshot(runtime)
      const requirements = order.constraints.filter(item => item.provenance === 'user')
      // An order without a declared scope took no baseline, so there is nothing to diff: the
      // sandbox confined the Sidekick to the workspace and every path inside it was in scope.
      const audit: AuditResult = order.mode === 'text' || (order.mode === 'implement' && runtime.scope?.length === 0)
        ? { complete: true, changedPaths: [], scopeViolations: [], ignoredPathChanges: [], definitionChanged: [], unavailableBase: [], literalSpansMissing: [], rewrittenTests: [] }
        : auditCandidate({
          store: this.#store, root: base.root, order, base, changeBase: runtime.changeBase, checks: runtime.checks, requirements,
          scope: this.#checkScope(runtime), leadPaths: runtime.leadEdits,
        })
      const store = (status: string, payload: Record<string, unknown>, extra: { audit?: AuditFacts; ticketId?: string; evidenceRef?: string; candidate?: string } = {}): string => {
        const text = JSON.stringify({ status, ...payload })
        const current = this.#runtime(taskId)
        this.#saveRuntime(taskId, {
          ...current,
          validation: { briefRevision: current.briefRevision, at: this.#now(), status, payload: text, ...extra },
        })
        return text
      }
      if (!audit.complete) {
        return store('needs-decision', {
          reasonCode: 'audit-incomplete', reason: audit.failure,
          next: 'The change audit could not be completed, so the candidate must not be accepted. Explain the reason to the user; existing files and evidence are retained.',
        })
      }
      if (audit.scopeViolations.length || audit.definitionChanged.length) {
        return store('rework-required', {
          reason: audit.definitionChanged.length ? 'Protected acceptance files changed since delegation' : 'Changes outside frozen allowedPaths',
          paths: audit.scopeViolations, definitionChanged: audit.definitionChanged, ignoredPathChanges: audit.ignoredPathChanges,
          changedPaths: audit.changedPaths,
          next: 'Send the concrete problem back to the same Sidekick with fusion_rework. Paths outside the frozen scope are acceptable only when the user asked for them: then add them with fusion_rework addAllowedPaths; protected acceptance files must be restored.',
        }, { audit: this.#facts(audit) })
      }
      const manifest = audit.manifest ?? saveChangeManifest(this.#store, taskId, base, candidate)
      const submitted = runtime.submitted
      const report: WorkerReport = submitted
        ? {
          schemaVersion: 1, workOrderId: order.id, revision: order.revision, author: 'sidekick', summary: submitted.summary,
          unresolved: submitted.unresolved, status: submitted.status,
          snapshot: candidate.id, changeManifest: manifest, coverage: [], verification: [], questions: [],
        }
        : {
          schemaVersion: 1, workOrderId: order.id, revision: order.revision, author: 'host', status: 'completed',
          summary: 'No Sidekick report: the runtime audited this candidate from its persisted round outcome.',
          unresolved: [], snapshot: candidate.id, changeManifest: manifest, coverage: [], verification: [], questions: [],
        }
      let checked: CheckOutcome
      try {
        const evidence = await collectCheckReceipts({
          store: this.#store, root: base.root, order, checks: runtime.checks,
          exec: this.#checkExec(base.root, order.allowedPaths, order.id, runtime.sandbox === 'bwrap'), signal, scope: this.#checkScope(runtime),
          briefRevision: runtime.briefRevision, candidate: candidate.id,
          uncertain: evidence => {
            if (!this.#state(taskId).control.outcomeUnknown) {
              this.#append(taskId, 'effect/outcome-unknown', { operationId: evidence.operationId, reason: 'Acceptance command did not provide a definite terminal outcome' })
            }
          },
        })
        checked = scoreCheckReceipts({ order, checks: runtime.checks, report, evidence, currentSnapshot: candidate.id })
      } catch (error) {
        runtime = this.#runtime(taskId)
        const code = (error as { code?: string }).code
        if (code === CHECK_SOURCE_MUTATION) {
          return store('rework-required', {
            reasonCode: 'check-changed-source', reason: error instanceof Error ? error.message : String(error),
            next: 'An acceptance command wrote into the source tree, so its result describes another candidate than the one under review. If the command itself is wrong, correct it with fusion_rework checks (keeping every protected definition path); otherwise send the Sidekick a rework. Do not accept this report.',
          }, { audit: this.#facts(audit) })
        }
        if (code === CHECK_RUN_IN_PROGRESS || code === CHECK_RUN_INCOMPLETE || code === CHECK_RUN_STALE) {
          return store('needs-decision', {
            reasonCode: code === CHECK_RUN_IN_PROGRESS ? 'checks-in-progress' : code === CHECK_RUN_INCOMPLETE ? 'checks-incomplete' : 'candidate-evidence-stale',
            reason: error instanceof Error ? error.message : String(error),
            workerReport: submitted ? 'present' : 'missing',
            next: 'The acceptance evidence for this candidate is incomplete or belongs to another candidate. Existing files and evidence are retained; /fusion recover after reconciling, and do not accept this candidate.',
          }, { audit: this.#facts(audit) })
        }
        throw error
      }
      runtime = this.#runtime(taskId)
      const incompleteRounds = submitted || checked.verdict.verification === 'verified' ? 0 : (runtime.incompleteRounds ?? 0) + 1
      this.#saveRuntime(taskId, { ...runtime, verification: checked.verdict.verification, verificationReasons: checked.verdict.reasons, incompleteRounds })
      // Who authored the conclusion: the Sidekick's report, a Lead takeover submission, or a host-built candidate record.
      const authored = checked.report.author === 'host'
        ? checked.report
        : { ...checked.report, author: submitted ? (runtime.takeover ? 'lead' as const : 'sidekick' as const) : 'host' as const }
      this.#append(taskId, 'report/submitted', { operationId: order.operationId, report: authored })
      this.#append(taskId, 'report/validated', { operationId: order.operationId, report: authored })
      const checkpoint = {
        schemaVersion: 1 as const, epochId: EpochId(this.#id()), taskId: state.taskId, revision: order.revision, goal: order.goal,
        mandatoryConstraints: order.constraints, snapshot: candidate.id, decisions: order.decisions, coverage: checked.report.coverage,
        pendingApprovalIds: [], openQuestions: [], evidence: checked.report.verification, sourceSurfaceSeqs: [],
      }
      this.#append(taskId, 'checkpoint/committed', { checkpoint: { ...checkpoint, digest: digestOf(checkpoint) } })
      const evidenceRef = this.#store.putArtifact(taskId, Buffer.from(JSON.stringify({
        report: checked.report, verdict: checked.verdict, receipts: checked.receipts.map(receipt => receipt.id),
        workerReport: submitted ? 'present' : 'missing',
        ...(workerOutcome ? { workerOutcome } : {}),
        candidate: candidate.id, briefRevision: runtime.briefRevision,
      })), 'application/json').id
      const ticket = persistReviewRequest(this.#store, state.taskId, { ticketId: this.#id(), requestId: this.#id() }, evidenceRef)
      const row = this.#store.outbox(taskId).find(item => item.operationId === order.operationId)
      if (row) this.#store.advanceOutbox(taskId, order.operationId, row.state, 'result-recorded', { resultDigest: digestOf(checked.report) })
      const definitionOf = (planDigest: string): CheckDefinition | undefined => runtime.checks.find(check => digestOf(check.plan) === planDigest)?.definition
      const failedChecks = checked.receipts
        .filter(receipt => receipt.evidence.state === 'completed' && receipt.evidence.exitCode !== 0 && !(receipt.counts?.failed === 0 && receipt.counts.knownFailures?.length))
        .map(receipt => ({
          check: definitionOf(receipt.planDigest)?.id, receiptId: receipt.id, exitCode: receipt.evidence.exitCode, counts: receipt.counts ?? null,
          stdout: tail(artifactText(this.#store, taskId, receipt.evidence.stdout.id), 4000),
          stderr: tail(artifactText(this.#store, taskId, receipt.evidence.stderr.id), 4000),
        }))
      const knownFailures = checked.receipts.flatMap(receipt => receipt.counts?.knownFailures?.length
        ? [{ check: definitionOf(receipt.planDigest)?.id, preExisting: receipt.counts.knownFailures }] : [])
      const facts = this.#facts(audit)
      // One verdict contract for every review surface: the numbered user requirements plus the
      // literal spans an accept must trace to a changed file.
      const requirementsList = order.constraints.filter(item => item.provenance === 'user')
      const reviewFields: Record<string, unknown> = {
        ...(requirementsList.length ? {
          requirements: requirementsList.map((item, index) => ({ index: index + 1, text: item.text })),
          reviewContract: 'Accept needs one verdict per requirement: {index, met: true, evidence} naming the file/line or test that satisfies it.',
        } : {}),
        ...(facts.literalSpansMissing.length ? { literalSpansMissing: facts.literalSpansMissing,
          warning: 'These exact spans from the user\'s requirements occur in no changed file. If the requirement asks for that literal text, the candidate does not satisfy it: use fusion_rework. An accept must address each span in that requirement\'s evidence.' } : {}),
      }
      if (!submitted) {
        // The Sidekick ended without a report; the candidate is only as good as its audit and receipts.
        if (checked.verdict.verification === 'verified') {
          return store('candidate-review-ready', {
            verification: checked.verdict, workerReport: 'missing',
            ...(workerOutcome ? { workerOutcome } : {}),
            changedPaths: facts.changedPaths, ticketId: ticket.id, evidenceRef,
            automatedChecks: runtime.checks.length, ignoredPathChanges: facts.ignoredPathChanges,
            ...reviewFields,
            ...(workerOutcome?.outcome === 'aborted' ? { abortedReason: workerOutcome.reason } : {}),
            next: 'The Sidekick aborted and no report exists; its change was audited and every frozen acceptance check passed on this exact candidate. Inspect the evidence, then record fusion_review_result with candidateEvidenceRef. This is not the Sidekick\'s report: your verdict, not an automatic accept. Do not call fusion_rework to revive it just to sign: the checks already ran.',
          }, { audit: facts, ticketId: ticket.id, evidenceRef, candidate: candidate.id })
        }
        return store('rework-required', {
          verification: checked.verdict, workerReport: 'missing',
          ...(workerOutcome ? { workerOutcome } : {}),
          changedPaths: facts.changedPaths, ignoredPathChanges: facts.ignoredPathChanges,
          ticketId: ticket.id, evidenceRef,
          ...reviewFields,
          ...(failedChecks.length ? { failedChecks } : {}),
          ...(checked.unrunnable.length ? { checkDefinitionProblem: {
            checks: checked.unrunnable, reason: 'The acceptance command could not execute on this host (program not found or not executable)',
            next: 'This is not a code defect. Correct the command with fusion_rework checks, keeping every protected definition path.',
          } } : {}),
            next: 'The Sidekick ended without a report and the candidate does not verify. Send the concrete problem back to the same Sidekick with fusion_rework; do not accept this candidate. If you record the rework decision with fusion_review_result, pass candidateEvidenceRef.',
        }, { audit: facts, ticketId: ticket.id, evidenceRef, candidate: candidate.id })
      }
      const payload: Record<string, unknown> = {
        verification: checked.verdict, report: checked.report, changedPaths: facts.changedPaths, ticketId: ticket.id,
        automatedChecks: runtime.checks.length, ignoredPathChanges: facts.ignoredPathChanges,
        ...reviewFields,
        ...(runtime.checks.length ? {} : { reviewOnly: 'No automated acceptance check ran for this work order. Your review of the diff is the only verification; say so plainly in the final answer.' }),
        ...(checked.unrunnable.length ? { checkDefinitionProblem: {
          checks: checked.unrunnable, reason: 'The acceptance command could not execute on this host (program not found or not executable)',
          next: 'This is not a code defect. Correct the command with fusion_rework checks, keeping every protected definition path.',
        } } : {}),
        ...(failedChecks.length ? { failedChecks } : {}),
        ...(knownFailures.length ? { preExistingFailures: knownFailures } : {}),
        ...(facts.rewrittenTests.length ? { rewrittenTests: facts.rewrittenTests,
          testWarning: 'Existing tests lost or changed original lines. Check that the change extends them rather than rewriting an old expectation to fit the new behaviour; an accept must name each file in its reason.' } : {}),
        next: 'Inspect relevant changes and evidence. Record fusion_review_result; use fusion_rework for corrections.',
      }
      return store('review-ready', payload, { audit: facts, ticketId: ticket.id, evidenceRef })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const current = this.#tryRuntime(taskId)
      if (!current) throw error
      const text = JSON.stringify({
        status: 'needs-decision', reasonCode: 'validation-failed', reason,
        next: 'The Sidekick report could not be validated. Explain the reason to the user; do not accept, and do not repeat the same delegation unchanged.',
      })
      this.#saveRuntime(taskId, { ...current, validation: { briefRevision: current.briefRevision, at: this.#now(), status: 'needs-decision', payload: text } })
      return text
    }
  }

  /** The Sidekick's own usage ledger reaches the task's event log once per round. */
  #recordSidekickUsage(taskId: TaskId, runtime: RuntimeRecord): RuntimeRecord {
    const { records, consumed } = pendingUsage(this.#dir, taskId, runtime.usageLines ?? 0)
    if (!records.length) return runtime
    const next = { ...runtime, usageLines: consumed }
    this.#saveRuntime(taskId, next)
    for (const usage of records) {
      this.#append(taskId, 'worker/usage', { role: 'worker', usage: { schemaVersion: 1, ...usage } })
    }
    return next
  }

  /** Bind the Sidekick's persisted report to the current round; an exploration report is captured against the frozen baseline. */
  #adoptReport(taskId: TaskId, runtime: RuntimeRecord, order: WorkOrder, report: ReturnType<typeof readReport> & object): RuntimeRecord | string {
    const submitted = { summary: report.summary, unresolved: report.unresolved, status: report.status }
    let explorationSubmitted: ExplorationReport | undefined
    if (order.mode === 'explore') {
      let current: WorkspaceSnapshot | undefined
      let snapshotFailure: string | undefined
      // A whole-tree snapshot can throw on an unrelated FIFO; a blocked report must not be dropped by it.
      try { current = snapshotWorkspace(runtime.root) } catch (error) { snapshotFailure = error instanceof Error ? error.message : String(error) }
      try {
        explorationSubmitted = captureExploration(this.#store, order, this.#base(runtime), current, submitted, report.sources ?? [], snapshotFailure)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const text = JSON.stringify({
          status: 'rework-required', reasonCode: 'invalid-report', reason,
          next: 'The Sidekick report does not meet the frozen work order. Send the concrete problem back with fusion_rework; do not accept this report.',
        })
        const currentRuntime = this.#runtime(taskId)
        this.#saveRuntime(taskId, { ...currentRuntime, validation: { briefRevision: currentRuntime.briefRevision, at: this.#now(), status: 'rework-required', payload: text } })
        return text
      }
    }
    const next: RuntimeRecord = { ...runtime, submitted, ...(explorationSubmitted ? { explorationSubmitted } : {}) }
    this.#saveRuntime(taskId, next)
    return next
  }

  #noReport(taskId: TaskId, state: TaskState, order: WorkOrder, runtime: RuntimeRecord): string {
    const spent = readSteps(this.#dir, order.id)
    const limit = order.policy.maxWorkerSteps
    const stepStop = spent >= limit
    const failure = readFailure(this.#dir, taskId, runtime.briefRevision)
    if (failure?.code === 'NO_PROGRESS' && !stepStop) {
      const text = JSON.stringify({
        status: 'needs-decision', reasonCode: 'worker-no-progress', reason: failure.message, workerRunning: false,
        next: 'Inspect the failing command in /fusion log. Give corrected instructions with fusion_rework or explain the blocker. Do not repeat the same command.',
      })
      this.#saveRuntime(taskId, { ...runtime, incompleteRounds: (runtime.incompleteRounds ?? 0) + 1,
        validation: { briefRevision: runtime.briefRevision, at: this.#now(), status: 'needs-decision', payload: text } })
      return text
    }
    // A provider limit is not missing work: the task waits in WAITING_BUDGET until /fusion recover clears it.
    if (failure && isQuotaFailure(failure.message)) {
      if (!state.control.budgetBlocked) this.#append(taskId, 'budget/blocked', { reason: 'Sidekick provider reported exhausted quota' })
      const text = JSON.stringify({
        status: 'needs-decision', reasonCode: 'worker-quota-exhausted', reason: 'The Sidekick provider reported exhausted quota, so its round ended without a report.',
        childId: state.acceptedChild, workerRunning: false,
        next: 'Do not retry feedback, request takeover or claim completion. Explain that the Sidekick model needs attention and that progress is retained; /fusion recover switches the Sidekick model or continues after quota is restored.',
      })
      this.#saveRuntime(taskId, { ...this.#runtime(taskId), validation: { briefRevision: runtime.briefRevision, at: this.#now(), status: 'needs-decision', payload: text } })
      return text
    }
    this.#saveRuntime(taskId, {
      ...runtime, incompleteRounds: (runtime.incompleteRounds ?? 0) + 1,
      ...(stepStop ? { workerStepStop: { workOrderId: order.id, requests: spent, limit } } : {}),
    })
    const text = JSON.stringify({
      status: 'needs-decision', reason: 'Sidekick ended without submitting a report',
      reasonCode: stepStop ? 'worker-step-limit' : 'workflow-incomplete', failureCode: stepStop ? 'worker-step-limit' : 'WORKFLOW_INCOMPLETE',
      childId: state.acceptedChild, workerRunning: false, ...(stepStop ? { requests: spent, limit } : {}),
      next: stepStop
        ? 'No further Sidekick request can be admitted for this work order. fusion_takeover is unlocked if you can finish it yourself within the frozen allowedPaths; otherwise explain the incomplete work and await a user decision. Existing files and evidence are retained. This is not a provider outage or quota limit.'
        : 'The Sidekick stopped without a report; its turn is incomplete. This is WORKFLOW_INCOMPLETE, not a provider outage or quota limit: do not describe the Sidekick as unavailable. Send specific feedback with fusion_rework, or explain and await a user decision.',
    })
    this.#saveRuntime(taskId, { ...this.#runtime(taskId), validation: { briefRevision: runtime.briefRevision, at: this.#now(), status: 'needs-decision', payload: text } })
    return text
  }

  #validateExploration(taskId: TaskId, state: TaskState, order: WorkOrder, runtime: RuntimeRecord): string {
    const report = runtime.explorationSubmitted
    const base = this.#base(runtime)
    if (!report || report.workOrderId !== order.id || report.snapshot !== order.baseSnapshot) throw new Error('Exploration report is missing or is not bound to the frozen baseline')
    if (report.status === 'completed') {
      const cited = citedEvidenceChanged(runtime.root, base, report)
      if (cited) throw new Error(`Cited exploration evidence changed: ${cited}. Frozen baseline ${order.baseSnapshot}. Submit blocked or needs-decision to record the drift.`)
      if (!report.sources.length && !scopeDirectoryEmpty(runtime.root)) throw new Error('A completed exploration requires 1–12 source ranges')
    }
    this.#store.transact(taskId, state.seq, persisted => ({
      events: [this.#event(taskId, state, 'exploration/recorded', { report })],
      outbox: persisted.outbox.map(row => row.operationId === order.operationId ? { ...row, state: 'acknowledged', resultDigest: digestOf(report) } : row),
    }))
    const complete = report.status === 'completed'
    const text = JSON.stringify({
      status: complete ? 'exploration-ready' : 'exploration-blocked', report, verification: 'unverified',
      excerpts: report.sources.map(source => ({ ...source, text: Buffer.from(this.#store.readArtifact(taskId, source.excerpt.id)).toString('utf8') })),
      next: complete
        ? 'Use these source findings to make your own plan, then fusion_delegate. For missing facts use fusion_rework; for a read-only question use fusion_finish_direct. Exploration does not complete implementation.'
        : 'Exploration did not finish. If specific feedback can resolve the blocker, use fusion_rework with the same Sidekick. Otherwise explain the blocker and end this turn to await the missing input. No Sidekick is still running; fusion_wait will not retry it. Do not call fusion_finish_direct, fusion_review_result or fusion_delegate on this incomplete report.',
    })
    this.#saveRuntime(taskId, { ...runtime, validation: { briefRevision: runtime.briefRevision, at: this.#now(), status: complete ? 'exploration-ready' : 'exploration-blocked', payload: text } })
    return text
  }

  /* ------------------------------------------------------------------ review */

  review(args: ReviewArgs): string {
    // A recorded sign-off replays by evidence before any open-task or phase guard: an identical
    // retry after COMPLETED — or after a restart — returns its stored result, and a conflicting
    // decision on the same evidence is refused rather than overwriting the conclusion.
    if (args.candidateEvidenceRef !== undefined) {
      for (const id of this.#store.taskIds().reverse()) {
        const prior = this.#store.readDocument(`lead-resolution:${id}:${args.candidateEvidenceRef}`)?.value as {
          requestId: string; ticketId: string; candidateEvidenceRef: string; requestDigest: string; result: string
        } | undefined
        if (!prior || prior.candidateEvidenceRef !== args.candidateEvidenceRef) continue
        const ticket = this.#state(id).activeReviewTicket
        if (!ticket || ticket.id !== prior.ticketId || ticket.requestId !== prior.requestId) continue
        if (prior.requestDigest !== digestOf(args)) throw new Error('A conflicting sign-off is already recorded for this candidate evidence.')
        return prior.result
      }
    }
    const taskId = this.#requireOpen()
    const state = this.#state(taskId)
    if (state.phase !== 'REVIEWING') throw new Error('Wait for the current Sidekick report and its checks before recording a review: call fusion_wait.')
    if (!substantiveReview(args.reason)) throw new Error('Record what you checked: name the requirements, evidence or diff parts behind this decision (at least a sentence). A stub such as "placeholder" is not a review.')
    const runtime = this.#runtime(taskId)
    const candidateRound = runtime.validation !== undefined && runtime.validation.briefRevision === runtime.briefRevision
      && !runtime.submitted && (runtime.validation.status === 'candidate-review-ready' || runtime.validation.status === 'rework-required')
    // The sign-off ref binds the Lead's verdict to the exact candidate evidence fusion_wait returned.
    if (args.candidateEvidenceRef !== undefined) {
      if (!candidateRound) throw new Error('candidateEvidenceRef belongs to a candidate-review-ready round; this round has a worker report — call fusion_review_result without it.')
      if (args.candidateEvidenceRef !== runtime.validation?.evidenceRef) throw new Error(`Stale candidate evidence ${JSON.stringify(args.candidateEvidenceRef)}: this ref does not name the current candidate's audit. Call fusion_wait to audit the candidate the workspace holds now, then sign that evidence.`)
    } else if (candidateRound) {
      throw new Error(`This round ended without a worker report and was audited as a candidate: sign it with candidateEvidenceRef ${JSON.stringify(runtime.validation?.evidenceRef)} from fusion_wait.`)
    }
    const ticket = state.activeReviewTicket
    if (!ticket || !runtime.validation || runtime.validation.ticketId !== ticket.id) throw new Error('No validated report is bound to this review; call fusion_wait to validate the current report first.')
    const base = this.#base(runtime)
    const snapshot = this.#snapshot(runtime)
    assertCurrentSubject(this.#state(taskId), ticket, snapshot.id)
    if (args.decision === 'accept') {
      if (runtime.verification !== 'verified') throw new Error(`Acceptance checks do not prove completion: ${(runtime.verificationReasons ?? []).join('; ')}`)
      const unresolved = state.validatedReport?.unresolved ?? []
      if (unresolved.length) throw new Error(`The Sidekick reported unresolved items; send a rework instead: ${JSON.stringify(unresolved)}`)
      this.#assertRequirementVerdicts(taskId, runtime, args.requirements ?? [])
      const audit = runtime.validation.audit
      if (audit && (!audit.complete || audit.scopeViolations.length || audit.definitionChanged.length)) {
        throw new Error('The change audit is incomplete or lists changes outside the frozen scope; send a rework.')
      }
      if (runtime.changeBase && state.currentWorkOrder?.mode !== 'text') {
        // A file the Lead wrote itself is the Lead's change; the Sidekick is not answerable for it.
        const lead = new Set(runtime.leadEdits ?? [])
        const unnamed = rewrittenTests(this.#store, taskId, runtime.root, runtime.changeBase, changedPaths(base, snapshot).filter(path => !lead.has(path)))
          .filter(item => !args.reason.includes(item.path))
        if (unnamed.length) throw new Error(`Existing tests lost or changed original lines: ${JSON.stringify(unnamed)}. Confirm each change keeps the old expectation (or is required by the user), and name each file in the accept reason; otherwise send a rework.`)
      }
    }
    const classification = classifyReview({
      executionPath: 'fusion_auto', finishReason: reviewFinishReason(args.finishReason),
      rawText: JSON.stringify({ decision: args.decision, reason: args.reason }),
      parsed: { schemaVersion: 1, decision: args.decision, reason: args.reason },
    })
    appendCapturedReviewResult(this.#store, taskId, ticket, {
      requestId: ticket.requestId, terminalEvidenceRef: runtime.validation.evidenceRef ?? ticket.id, classification,
    })
    const reviewRow = this.#store.outbox(taskId).find(row => row.requestId === ticket.requestId)
    if (reviewRow) this.#store.advanceOutbox(taskId, reviewRow.operationId, reviewRow.state, 'acknowledged')
    // Fail closed: only a complete, successfully terminated accept completes the task.
    if (classification.decision === 'approve') this.#append(taskId, 'task/completed', { snapshot: snapshot.id, verification: 'verified', ...(candidateRound ? { author: 'lead' } : {}) })
    const result = JSON.stringify({ decision: classification.decision, taskId, phase: this.#state(taskId).phase, verification: this.#state(taskId).verification,
      ...(classification.decision === 'REVIEW_INCOMPLETE' ? { reasons: classification.reasons, next: 'The review was not recorded: it was cut off or malformed. The task now waits for a user decision; explain the report and ask how to proceed.' } : {}) })
    if (candidateRound) {
      // The Lead's sign-off, bound to this evidence, is the conclusion: an identical retry replays
      // it, a conflicting one on the same candidate is refused before any guard touches it.
      const key = `lead-resolution:${taskId}:${runtime.validation.evidenceRef}`
      this.#store.writeDocument(key, 0, {
        schemaVersion: 1, author: 'lead', taskId, ticketId: ticket.id, requestId: ticket.requestId, requestDigest: digestOf(args),
        candidateEvidenceRef: runtime.validation.evidenceRef,
        argsDecision: args.decision, decision: classification.decision, reason: args.reason, at: this.#now(), result,
      })
    }
    return result
  }

  /** Every frozen user requirement needs a met verdict with concrete evidence; spans absent from the diff must be addressed. */
  #assertRequirementVerdicts(taskId: TaskId, runtime: RuntimeRecord, verdicts: readonly { index: number; met: boolean; evidence: string }[]): void {
    const state = this.#state(taskId)
    const order = state.currentWorkOrder!
    const requirements = order.constraints.filter(item => item.provenance === 'user')
    if (!requirements.length) return
    const byIndex = new Map(verdicts.map(verdict => [verdict.index, verdict]))
    const problems = requirements.flatMap((item, i) => {
      const verdict = byIndex.get(i + 1)
      if (!verdict) return [`${i + 1}: no verdict`]
      if (!verdict.met) return [`${i + 1}: marked not met`]
      if (verdict.evidence.trim().length < 12) return [`${i + 1}: evidence must name the file/line or test that satisfies it`]
      return []
    })
    if (order.mode !== 'text' && runtime.confine !== false) {
      const changes = changedPaths(this.#base(runtime), this.#snapshot(runtime))
      for (const { requirement, span } of missingLiteralSpans(runtime.root, requirements, changes)) {
        if (!byIndex.get(requirement)?.evidence.includes(span)) problems.push(`${requirement}: literal \`${span}\` occurs in no changed file; quote it in the evidence where the candidate satisfies it, or send a rework`)
      }
    }
    if (problems.length) {
      throw new Error(`Accept needs one met verdict per user requirement ({index, met, evidence}). Unresolved: ${problems.join('; ')}. `
        + `Requirements: ${JSON.stringify(requirements.map((item, i) => ({ index: i + 1, text: item.text })))}`)
    }
  }

  /* ------------------------------------------------------------------ rework */

  rework(args: ReworkArgs): string {
    const taskId = this.#requireOpen()
    let state = this.#state(taskId)
    const order = state.currentWorkOrder
    if (!order || !state.acceptedChild) throw new Error('No Sidekick has been started for this task: call fusion_delegate, then task.')
    if (!args.feedback.trim()) throw new Error('Specific Lead-authored feedback is required')
    if (this.#validations.has(taskId)) throw new Error('Acceptance checks are running. Call fusion_wait before changing the brief.')
    let runtime = this.#runtime(taskId)
    // After a restart the task waits in RECOVERING because its Sidekick is gone: feedback is the
    // reconciliation and starts a replacement on the same work order. Any other gate needs the user.
    const restart = state.control.recovering && Boolean(runtime.restartNeeded)
    if (state.control.mode !== 'running' || state.control.budgetBlocked || (state.control.recovering && !restart)) {
      throw new Error(`The task is ${state.phase} (control ${state.control.mode}${state.control.budgetBlocked ? ', budget blocked' : ''}${state.control.recovering ? ', recovering' : ''}); use /fusion recover before sending feedback.`)
    }
    if (restart) {
      this.#append(taskId, 'recovery/reconciled', { snapshot: this.#base(runtime).id, evidenceRef: `fusion-rework:${this.#id()}` })
      state = this.#state(taskId)
    }
    if (runtime.frozenRework?.claimedBy) throw new Error('The previous feedback is still being delivered. Call fusion_wait before sending more feedback.')
    if (runtime.pendingDispatch) throw new Error('The frozen work order has not been dispatched yet: call task with the arguments fusion_rework returned.')
    this.#assertWorkerCapacity(taskId)
    // A report-bearing round or an audited candidate gets a correction; nothing else has evidence to correct.
    const feedbackKind = runtime.submitted || (runtime.validation && runtime.validation.briefRevision === runtime.briefRevision && (runtime.validation.status === 'rework-required' || runtime.validation.status === 'candidate-review-ready')) ? 'rework' : 'continuation'
    const followUps = this.#selectFollowUps(taskId, args.followUps)
    let feedback = args.feedback.trim()
    if (args.addAllowedPaths?.length) { feedback = this.#expandScope(taskId, feedback, args.addAllowedPaths); runtime = this.#runtime(taskId) }
    if (args.checks) { feedback = this.#amendAcceptance(taskId, feedback, args.checks); runtime = this.#runtime(taskId) }
    state = this.#state(taskId)
    const current = state.currentWorkOrder!
    const briefRevision = runtime.briefRevision + 1
    const header = briefHeader({
      order: current, root: runtime.root, dir: this.#dir, briefRevision, spentSteps: readSteps(this.#dir, current.id), sandbox: runtime.sandbox,
    })
    const record: RuntimeRecord = {
      ...runtime, briefRevision, submitted: undefined, explorationSubmitted: undefined, verification: undefined, verificationReasons: undefined,
      validation: undefined, frozenRework: undefined, awaiting: undefined, takeover: false,
      reworkRounds: runtime.reworkRounds + (feedbackKind === 'rework' ? 1 : 0),
      continuationRounds: runtime.continuationRounds + (feedbackKind === 'continuation' ? 1 : 0),
    }
    const agent = current.mode === 'implement' ? SIDEKICK_AGENT : EXPLORER_AGENT
    const name = current.mode === 'implement' ? SIDEKICK_NAME : EXPLORER_NAME
    const feedbackSection = `Lead feedback (brief revision ${briefRevision}; it refines the current stage, the frozen work order stays in force):\n${feedback}`
    if (runtime.restartNeeded) {
      // A replacement Sidekick needs the whole brief, with the current header on its first line.
      const original = this.#handoffBrief(taskId, current)
      const text = original === undefined
        ? buildReworkText(header, feedback)
        : `${JSON.stringify(header)}${original.slice(original.indexOf('\n'))}\n\n${feedbackSection}\n`
      this.#store.putArtifact(taskId, Buffer.from(text), 'text/plain')
      record.pendingDispatch = { brief: text, agent, name, token: `rework:${briefRevision}`, workOrderId: current.id, briefRevision, followUps }
      this.#saveRuntime(taskId, record)
      return JSON.stringify({
        status: 'dispatch', reason: 'The previous Sidekick is no longer resident; a replacement continues the same work order, rounds and feedback.',
        taskId, workOrderId: current.id, briefRevision, task: { agent, name, task: `rework:${briefRevision}` },
        next: 'Call task exactly once with these arguments, unchanged: Fusion substitutes the frozen work order and this feedback for the task token. Then call fusion_wait.',
      })
    }
    const text = buildReworkText(header, feedback)
    this.#store.putArtifact(taskId, Buffer.from(text), 'text/plain')
    this.#store.writeDocument(`worker-delivery:${taskId}:${briefRevision}`, 0, {
      schemaVersion: 1, taskId, childId: state.acceptedChild, workOrderId: current.id, briefRevision, feedbackKind, at: this.#now(),
    })
    const child = state.acceptedChild
    if (!child) throw new FusionError(EVENT_CONFLICT, 'rework without a bound Sidekick')
    const token = `fusion-rework:${briefRevision}`
    record.frozenRework = { agentId: child, text, token, followUps }
    this.#saveRuntime(taskId, record)
    return JSON.stringify({
      status: 'rework', feedbackKind, briefRevision, reworkRounds: record.reworkRounds,
      write: { path: `agent://${child}`, content: token },
      next: 'Call write once with exactly these arguments: Fusion replaces the token with the frozen feedback and addresses the same Sidekick. Then call fusion_wait for its new report and checks.',
    })
  }

  /** Queued requests that arrived while this work order was running, for the Lead to choose explicitly. */
  #queuedFollowUps(taskId: TaskId): { taskId: TaskId; title: string }[] {
    return this.tasks().flatMap(candidate => {
      if (candidate.taskId === taskId || candidate.currentWorkOrder || TERMINAL_PHASES.has(candidate.phase)) return []
      const index = this.#taskIndex(candidate.taskId)
      return index.duringTaskId === taskId ? [{ taskId: candidate.taskId, title: index.title }] : []
    })
  }

  #selectFollowUps(taskId: TaskId, requested: readonly string[] | undefined): string[] {
    const selected = [...new Set((requested ?? []).map(id => id.trim()).filter(Boolean))]
    if (!selected.length) return []
    const queued = new Set(this.#queuedFollowUps(taskId).map(item => item.taskId as string))
    const unknown = selected.filter(id => !queued.has(id))
    if (unknown.length) throw new Error(`Unknown or already handled follow-up: ${unknown.join(', ')}. Use the taskId values returned by fusion_wait.`)
    return selected
  }

  /** Delivery, not freezing, retires exactly the requests the Lead said this rework handled. */
  #consumeFollowUps(taskId: TaskId, followUps: readonly string[]): void {
    for (const id of followUps) {
      const candidate = this.#store.load(TaskId(id))
      if (!candidate || candidate.currentWorkOrder || TERMINAL_PHASES.has(candidate.phase)) continue
      if (this.#taskIndex(candidate.taskId).duringTaskId !== taskId) continue
      this.#append(candidate.taskId, 'task/cancelled', { reason: `Handled by the delivered fusion_rework on ${taskId}` })
    }
  }

  /** Already allowed (for example a retry after a later step failed): nothing to record. */
  #expandScope(taskId: TaskId, feedback: string, paths: readonly string[]): string {
    const state = this.#state(taskId)
    const order = state.currentWorkOrder!
    const runtime = this.#runtime(taskId)
    if (order.mode !== 'implement') throw new Error('This assignment has no workspace scope to expand')
    if (!runtime.submitted) throw new Error('Add allowedPaths only after the current Sidekick report, while the Sidekick is quiescent')
    for (const path of paths) workspacePath(runtime.root, path.trim())
    const added = [...new Set(paths.map(path => path.trim()).filter(Boolean))].filter(path => !order.allowedPaths.includes(path))
    if (!added.length) return feedback
    const allowedPaths = [...order.allowedPaths, ...added]
    if (runtime.sandbox === 'bwrap') this.#recordPrecreated(taskId, precreateAllowedPaths(runtime.root, added))
    let { changeBase, ...rest } = runtime
    if (changeBase) {
      const known = changeBase.contents
      // Under confinement the delegation base holds the allowed paths only, so the added paths
      // are frozen now, while the Sidekick is quiescent, under the delegation base's id.
      const scoped = runtime.scope ? snapshotWorkspace(runtime.root, { kind: 'paths', paths: added }) : undefined
      const fresh = scoped
        ? { ...scoped, id: this.#base(runtime).id }
        : { ...this.#base(runtime), entries: this.#base(runtime).entries.filter(entry => !Object.hasOwn(known, entry.path)) }
      let extra: ChangeBase
      try { extra = captureChangeBase(this.#store, taskId, fresh, added) } catch (error) {
        throw new Error(`Files under the added paths already differ from the delegation base, so their original bytes cannot be recorded: ${(error as Error).message}. Inspect those changes before widening the scope.`)
      }
      if (scoped) {
        // The delegation base does not hold these paths: keep their pre-edit entries beside the
        // bytes, so the manifest can still diff them.
        extra = { ...extra, entries: Object.fromEntries(scoped.entries.filter(entry => pathAllowed(entry.path, added)).map(entry => [entry.path, entry])) }
      }
      changeBase = {
        ...changeBase, contents: { ...known, ...extra.contents },
        ...(extra.entries ? { entries: { ...(changeBase.entries ?? {}), ...extra.entries } } : {}),
      }
    }
    this.#store.writeDocument(`scope-expansion:${taskId}:${this.#id()}`, 0, { schemaVersion: 1, taskId, workOrderId: order.id, reason: feedback, before: order.allowedPaths, added, at: this.#now() })
    this.#append(taskId, 'work-order/scope-expanded', { workOrderId: order.id, allowedPaths, added, reason: feedback })
    this.#saveRuntime(taskId, { ...rest, ...(changeBase ? { changeBase } : {}), ...(runtime.scope ? { scope: [...new Set([...runtime.scope, ...added])] } : {}) })
    return `${feedback}\n\nThe Lead added these paths to the frozen allowedPaths: ${JSON.stringify(added)}. You may now change: ${JSON.stringify(allowedPaths)}`
  }

  /** The freeze stops the Sidekick from weakening acceptance; the Lead owns acceptance and may correct a broken check. */
  #amendAcceptance(taskId: TaskId, feedback: string, definitions: readonly LooseCheck[]): string {
    const state = this.#state(taskId)
    const order = state.currentWorkOrder!
    const runtime = this.#runtime(taskId)
    if (order.mode !== 'implement') throw new Error('This assignment has no workspace acceptance checks to amend')
    if (!runtime.submitted) throw new Error('Amend acceptance checks only after the current Sidekick report, while the Sidekick is quiescent')
    const protectedPaths = [...new Set(runtime.checks.flatMap(check => check.definition.definitionPaths))]
    const kept = new Set(definitions.flatMap(definition => definition.definitionPaths))
    const dropped = protectedPaths.filter(path => !kept.has(path))
    if (dropped.length) throw new Error(`Amended checks must keep every protected definition path: ${JSON.stringify(dropped)}`)
    const current = this.#snapshot(runtime)
    const digest = (entries: readonly { path: string; digest: string }[], path: string) => entries.find(entry => entry.path === path)?.digest
    const changed = protectedPaths.filter(path => digest(this.#base(runtime).entries, path) !== digest(current.entries, path))
    if (changed.length) throw new Error(`Protected acceptance files changed since delegation; amendment refused: ${JSON.stringify(changed)}`)
    // A baseline describes the untouched workspace, which no longer exists: amendments keep the frozen one by id.
    const checks = freezeChecks(order, runtime.root, normalizeChecks(definitions)).map(check => {
      if (!check.definition.baseline) return check
      const prior = runtime.checks.find(item => item.definition.id === check.definition.id && item.plan.allowedFailures)
      if (!prior) throw new Error(`Check ${check.definition.id}: a baseline can only be measured at delegation, on the untouched workspace; amend it without baseline or keep its id`)
      return { ...check, plan: { ...check.plan, allowedFailures: prior.plan.allowedFailures } }
    })
    const acceptance = checks.map(check => ({
      id: check.definition.id, description: check.definition.description, mandatory: true,
      verificationKind: check.plan.kind, planId: check.plan.id, planDigest: digestOf(check.plan),
    }))
    this.#store.writeDocument(`acceptance-amendment:${taskId}:${this.#id()}`, 0, {
      schemaVersion: 1, taskId, workOrderId: order.id, reason: feedback,
      before: runtime.checks.map(check => check.definition), after: checks.map(check => check.definition), at: this.#now(),
    })
    this.#append(taskId, 'work-order/acceptance-amended', { workOrderId: order.id, acceptance, reason: feedback })
    // A new protected definition path joins the scope, so a later change to it is still seen.
    this.#saveRuntime(taskId, { ...runtime, checks, ...(runtime.scope ? { scope: [...new Set([...runtime.scope, ...checks.flatMap(check => check.definition.definitionPaths)])] } : {}) })
    return `${feedback}\n\nThe Lead amended the frozen acceptance commands. The runtime will verify your next report with:\n${JSON.stringify(definitions)}`
  }

  #assertWorkerCapacity(taskId: TaskId): void {
    const order = this.#state(taskId).currentWorkOrder
    if (!order) return
    const requests = readSteps(this.#dir, order.id)
    const limit = order.policy.maxWorkerSteps
    if (requests < limit) return
    const runtime = this.#tryRuntime(taskId)
    if (runtime && runtime.workerStepStop?.workOrderId !== order.id) this.#saveRuntime(taskId, { ...runtime, workerStepStop: { workOrderId: order.id, requests, limit } })
    throw new Error(`worker-step-limit: the Sidekick used ${requests} of ${limit} model requests for this work order, so no further request can be admitted. Do not retry fusion_rework or claim completion: call fusion_takeover if you can finish it within the frozen allowedPaths, otherwise explain the incomplete work and await a user decision. Existing files and evidence are retained; this is not a provider outage or quota limit.`)
  }

  /* ------------------------------------------------------------------ takeover */

  async takeover(args: { reason: string; stopChild: (childId: string) => Promise<void> }): Promise<string> {
    const taskId = this.#requireOpen()
    const state = this.#state(taskId)
    if (!args.reason.trim()) throw new Error('Takeover reason required')
    const order = state.currentWorkOrder
    const escalation = this.#escalation(taskId)
    if (!escalation || !order) {
      throw new Error('FUSION_LEAD_READ_ONLY: the runtime has not unlocked takeover for this work order. It unlocks after two rework rounds with the checks still failing, the Sidekick step limit, or a Sidekick that repeatedly ends without a report.')
    }
    if (order.mode === 'text') throw new Error('Use fusion_rework to revise the text report')
    if (order.mode === 'explore') throw new Error('Exploration cannot grant a writer; send the implementation plan with fusion_delegate first')
    const runtime = this.#runtime(taskId)
    const stalled = escalation === 'worker-step-limit' || escalation === 'worker-stalled'
    if (!runtime.submitted && !stalled && !runtime.takeover) throw new Error('Lead takeover waits for the current Sidekick report; use fusion_rework on the same Sidekick')
    if (state.acceptedChild) await args.stopChild(state.acceptedChild)
    const leadSubmissions = (runtime.leadSubmissions ?? 0) + 1
    this.#saveRuntime(taskId, {
      ...runtime, takeover: true, submitted: undefined, explorationSubmitted: undefined, verification: undefined, verificationReasons: undefined,
      validation: undefined, frozenRework: undefined, pendingDispatch: undefined, awaiting: undefined, escalation, leadSubmissions,
    })
    const key = `lead-takeover:${taskId}:${order.id}`
    const prior = this.#store.readDocument(key)
    this.#store.writeDocument(key, prior?.revision ?? 0, {
      schemaVersion: 1, taskId, workOrderId: order.id, reason: escalation, reworkRounds: runtime.reworkRounds, leadSubmissions, at: this.#now(), note: args.reason,
    })
    return `Lead owns the write lease (takeover ${leadSubmissions} of ${MAX_LEAD_SUBMISSIONS}, reason: ${escalation}). Correct the work inside the frozen allowedPaths, then call fusion_submit_result: the same frozen checks and audit run, you are read-only again, and the result waits for fusion_review_result.`
  }

  /** Why the runtime unlocks takeover, judged from objective task state only. */
  #escalation(taskId: TaskId): string | undefined {
    const state = this.#store.load(taskId)
    const runtime = this.#tryRuntime(taskId)
    const order = state?.currentWorkOrder
    if (!state || !runtime || !order || order.mode !== 'implement' || state.control.mode === 'completed') return undefined
    if (runtime.takeover) return (runtime.leadSubmissions ?? 0) < MAX_LEAD_SUBMISSIONS ? runtime.escalation : undefined
    if (runtime.workerStepStop?.workOrderId === order.id) return 'worker-step-limit'
    if ((runtime.incompleteRounds ?? 0) >= 2) return 'worker-stalled'
    if (runtime.submitted && state.reviewResult?.decision === 'rework' && runtime.reworkRounds >= ESCALATE_AFTER_REWORKS && runtime.verification !== 'verified') return 'checks-still-failing'
    return undefined
  }

  /** Lead submission during a takeover: same report shape, same frozen checks, then read-only again. */
  async submitResult(args: { summary: string; status: WorkerReport['status']; unresolved: readonly string[] }, signal?: AbortSignal): Promise<string> {
    const taskId = this.#requireOpen()
    const runtime = this.#runtime(taskId)
    if (!runtime.takeover || !this.#state(taskId).currentWorkOrder) throw new Error('Lead submission requires takeover of an existing work order')
    if (args.summary.length > 16_000 || args.unresolved.length > 30) throw new Error('Report is too large')
    this.#saveRuntime(taskId, { ...runtime, submitted: { summary: args.summary, unresolved: [...args.unresolved], status: args.status }, incompleteRounds: 0 })
    const payload = await this.validate(taskId, signal)
    this.#saveRuntime(taskId, { ...this.#runtime(taskId), takeover: false })
    return payload
  }

  /* ------------------------------------------------------------------ reading, direct work, turn rules */

  readEvidence(taskId: TaskId, id: string, offset = 0, limit = 24_000): string {
    const page = (bytes: Uint8Array): string => JSON.stringify({ id, ...evidencePage(bytes, offset, limit) })
    if (this.#store.artifacts(taskId).some(artifact => artifact.id === id)) return page(this.#store.readArtifact(taskId, id))
    for (const key of this.#store.listDocumentIds(`check-invocation:${taskId}:`)) {
      const value = this.#store.readDocument(key)?.value as { receipt?: { id?: string } } | undefined
      if (value?.receipt?.id === id) return page(Buffer.from(JSON.stringify(value)))
    }
    throw new Error(`Unknown evidence id ${JSON.stringify(id)}: use an artifact, receipt or report id from fusion_wait or fusion_read_state.`)
  }

  /** The task from durable storage, for restoring constraints after compaction. */
  readState(taskId: TaskId, offset = 0, limit = 24_000): string {
    const state = this.#state(taskId)
    const runtime = this.#tryRuntime(taskId)
    const order = state.currentWorkOrder
    const report = state.validatedReport
    const facts = {
      taskId, phase: state.phase, intent: state.intent, control: state.control, verification: state.verification,
      review: state.reviewResult?.decision, childId: state.acceptedChild,
      ...(order ? { workOrder: {
        id: order.id, revision: order.revision, mode: order.mode ?? 'implement', goal: order.goal, constraints: order.constraints,
        allowedPaths: order.allowedPaths, forbiddenActions: order.forbiddenActions, policy: order.policy,
        acceptance: order.acceptance.map(item => ({ id: item.id, description: item.description, kind: item.verificationKind })),
      } } : {}),
      ...(runtime ? { rounds: {
        reworkRounds: runtime.reworkRounds, continuationRounds: runtime.continuationRounds, briefRevision: runtime.briefRevision,
        sidekickRequests: order ? readSteps(this.#dir, order.id) : 0, sidekickStepLimit: order?.policy.maxWorkerSteps,
        takeover: Boolean(runtime.takeover), escalation: runtime.escalation, pendingDispatch: Boolean(runtime.pendingDispatch), frozenRework: Boolean(runtime.frozenRework),
        checks: runtime.checks.map(check => check.definition), ignoredPathChanges: runtime.validation?.audit?.ignoredPathChanges ?? [],
      } } : {}),
      ...(report ? { report: { workOrderId: report.workOrderId, revision: report.revision, status: report.status, summary: report.summary, unresolved: report.unresolved, coverage: report.coverage, snapshot: report.snapshot, changeManifest: report.changeManifest.id, ...(report.author ? { author: report.author } : {}) } } : {}),
      ...(state.exploration ? { exploration: { status: state.exploration.status, summary: state.exploration.summary, sources: state.exploration.sources } } : {}),
      ...(runtime?.validation ? { lastResult: { status: runtime.validation.status, briefRevision: runtime.validation.briefRevision, ticketId: runtime.validation.ticketId, evidenceRef: runtime.validation.evidenceRef } } : {}),
    }
    return JSON.stringify({ source: 'fusion_read_state', ...evidencePage(Buffer.from(JSON.stringify(facts)), offset, limit) })
  }

  /**
   * The check runner of one work order. A confined Sidekick's acceptance command runs with the
   * same write scope the Sidekick had: what it may write is what the snapshots cover, plus the
   * task's scratch directory and the dependency caches. A check that writes elsewhere fails with
   * a read-only filesystem instead of changing a file nobody looks at.
   */
  #checkExec(root: string, allowedPaths: readonly string[], workOrderId: string, sandboxed: boolean): CheckExec {
    const scratch = scratchDir(this.#dir, workOrderId)
    prepareScratch(scratch)
    const exec = sandboxed
      ? (command: string): string => confinedCommand({ root, allowedPaths, scratch, overlays: writableOverlays(root, scratch, this.#id(), allowedPaths) }, command)
      : (command: string): string => command
    return async (command, options) => {
      // The worker may have advanced the log in another process. Resume from disk and
      // display a distinct check row with the same command summary as a bash call.
      const id = `check-${this.#id()}`
      const at = this.#now()
      const number = Math.max(0, ...readActivity(this.#dir, workOrderId, 200).map(entry => entry.number ?? 0)) + 1
      recordActivityStart(this.#dir, workOrderId, { number, at, id, tool: 'check' }, 'bash', { command })
      const started = Date.now()
      const result = await this.#exec(exec(command), options)
      recordActivityEnd(this.#dir, workOrderId, { id, at: this.#now(), durationMs: Date.now() - started },
        'bash', result.killed || result.exitCode !== 0, `${result.stdout ?? ''}\n${result.stderr ?? ''}`)
      return result
    }
  }

  finishDirect(root: string): string {
    const taskId = this.#requireOpen()
    const state = this.#state(taskId)
    if (state.currentWorkOrder?.mode === 'explore' && state.exploration?.status !== 'completed') {
      throw new Error('Exploration is incomplete. Use fusion_rework with specific feedback. Explain the blocker and end this turn if missing input is required; do not record completion.')
    }
    const explored = state.currentWorkOrder?.mode === 'explore' && state.phase === 'PLANNING'
      && state.exploration?.workOrderId === state.currentWorkOrder.id && state.exploration.status === 'completed'
    if (!explored && (state.currentWorkOrder || state.intent !== 'DIRECT')) throw new Error('Use the bound report and review flow for delegated work')
    let snapshot: SnapshotId
    if (explored) {
      const runtime = this.#runtime(taskId)
      const cited = citedEvidenceChanged(runtime.root, this.#base(runtime), state.exploration!)
      if (cited) throw new Error(`Cited exploration evidence changed: ${cited}. Frozen baseline ${state.exploration!.snapshot}.`)
      if (!state.exploration!.sources.length && !scopeDirectoryEmpty(runtime.root)) throw new Error('A completed exploration requires 1–12 source ranges')
      // The cited files decide a read-only answer; an unrelated snapshot failure falls back to the baseline.
      try { snapshot = snapshotWorkspace(runtime.root).id } catch { snapshot = state.exploration!.snapshot }
      if (state.intent !== 'DIRECT') this.#append(taskId, 'intent/chosen', { intent: 'DIRECT' })
    } else {
      // Nothing was delegated and the Lead holds no write tool, so a directory that cannot be
      // snapshotted (too many entries, an unreadable file) hides no change of ours.
      try { snapshot = snapshotWorkspace(root).id } catch { snapshot = SnapshotId(`conversation:${digestOf({ taskId, seq: state.seq })}`) }
    }
    this.#append(taskId, 'task/completed', { snapshot, verification: 'unverified' })
    return 'Direct task recorded; describe the checks you actually ran and any remaining uncertainty.'
  }

  /** A direct answer that leaves no work open completes its task as unverified. */
  onTurnEnd(args: { userTexts: readonly string[]; assistantText: string }): void {
    const state = this.openTask()
    if (!state) return
    if (state.currentWorkOrder || state.control.mode !== 'running' || state.intent === 'DELEGATE') return
    const runtime = this.#tryRuntime(state.taskId)
    if (runtime?.pendingDispatch) return
    if (directTurnLeavesWorkOpen(args.userTexts, args.assistantText)) return
    try {
      if (state.intent !== 'DIRECT') this.#append(state.taskId, 'intent/chosen', { intent: 'DIRECT' })
      this.#append(state.taskId, 'task/completed', { snapshot: SnapshotId(`conversation:${digestOf({ taskId: state.taskId, seq: state.seq })}`), verification: 'unverified' })
    } catch { /* a concurrent change already completed it */ }
  }

  /**
   * The turn-stopping rule: what the Lead still owes before the turn may end. Each reason is
   * enforced once per durable milestone; the second time the task is recorded as failed and
   * the turn ends, rather than looping.
   */
  onSessionStop(args: { userTexts: readonly string[]; assistantText: string }): string | undefined {
    const state = this.openTask()
    const runtime = state ? this.#tryRuntime(state.taskId) : undefined
    let instruction: string | undefined
    if (state?.control.recovering || state?.control.budgetBlocked) return undefined
    if (state) {
      if (runtime?.frozenRework) instruction = 'The rework has not been sent: call write with the arguments fusion_rework returned, then call fusion_wait.'
      else if (runtime?.pendingDispatch) instruction = 'The work order is frozen but the Sidekick was not started: call task with the arguments fusion_delegate returned, then call fusion_wait.'
      else if (state.phase === 'REVIEWING') instruction = runtime?.validation?.status === 'candidate-review-ready'
        ? 'The Sidekick ended without a report; its candidate passed the frozen checks and has not been signed. Inspect the evidence and call fusion_review_result with candidateEvidenceRef — your verdict, not an automatic accept.'
        : 'The current Sidekick report has not been reviewed. Inspect its evidence and call fusion_review_result; failed checks cannot be accepted. Use needs-decision for a genuine missing user decision.'
      else if (state.phase === 'REWORK') instruction = 'Your review requires a correction. Send the specific feedback to the same Sidekick through fusion_rework, then call fusion_wait and review its new report; do not end the turn before that.'
      else if (runtime?.awaiting && !runtime.validation) instruction = 'The Sidekick is still working. Call fusion_wait and stay in this turn: it blocks until the round settles or the user writes to you. Do not end the turn and do not poll.'
      else if (runtime?.takeover) instruction = 'You hold the takeover: finish the correction and call fusion_submit_result, then record fusion_review_result.'
    }
    if (!instruction && !state?.currentWorkOrder && directTurnLeavesWorkOpen(args.userTexts, args.assistantText)) {
      instruction = 'The user asked for a workspace change and no work order was frozen. Delegate it through fusion_delegate, then task; or explain concretely why no change is needed.'
    }
    if (!instruction) return undefined
    const milestone = digestOf({
      task: state?.taskId, order: state?.currentWorkOrder?.id, revision: state?.currentWorkOrder?.revision,
      brief: runtime?.briefRevision, submitted: Boolean(runtime?.submitted), takeover: Boolean(runtime?.takeover),
      phase: state?.phase, report: state?.validatedReport, review: state?.reviewResult,
      pendingDispatch: Boolean(runtime?.pendingDispatch), frozenRework: Boolean(runtime?.frozenRework), instruction,
    })
    const key = `workflow-stop:${milestone}`
    if (!this.#store.readDocument(key)) {
      this.#store.writeDocument(key, 0, { schemaVersion: 1, at: this.#now(), instruction })
      return instruction
    }
    if (state) this.#append(state.taskId, 'task/failed', { reason: `WORKFLOW_INCOMPLETE: ${instruction}` })
    return undefined
  }

  /**
   * The process restarted with a live task whose Sidekick was mid-round: that Sidekick is gone.
   * The task waits in RECOVERING until the user reconciles it through /fusion recover.
   */
  onSessionStart(): void {
    const state = this.openTask()
    const runtime = state ? this.#tryRuntime(state.taskId) : undefined
    if (!state || !runtime || state.control.mode !== 'running') return
    // A restored session cannot receive the old tool result. Preserve the dispatch token
    // behind recovery, or ask for a replacement if the old child was already bound.
    if (runtime.pendingDispatch?.claimedBy) {
      this.#saveRuntime(state.taskId, { ...runtime, pendingDispatch: { ...runtime.pendingDispatch, claimedBy: undefined } })
    } else if (runtime.awaiting || runtime.frozenRework) {
      this.#saveRuntime(state.taskId, { ...runtime, awaiting: undefined, frozenRework: undefined, restartNeeded: true })
    } else return
    if (!state.control.recovering) this.#append(state.taskId, 'recovery/needed', { reason: 'The session was restored during a Sidekick handoff or an unfinished round.' })
  }

  /** /fusion recover: clear the gate that holds the task and let the Lead continue. */
  recover(action: { kind: 'continue' | 'unblock'; note: string }): string {
    const state = this.openTask()
    if (!state) throw new Error('No Fusion task is open.')
    if (!action.note.trim()) throw new Error('Record what you inspected before continuing')
    if (state.control.budgetBlocked) this.#append(state.taskId, 'budget/unblocked', { authorizationId: 'fusion-recover' })
    if (state.control.recovering) {
      const snapshot = this.#currentSnapshotId(state.taskId)
      this.#append(state.taskId, 'recovery/reconciled', { snapshot, evidenceRef: `fusion-recover:${this.#id()}` })
    }
    if (state.outcomeUnknown || state.control.outcomeUnknown) {
      const snapshot = this.#currentSnapshotId(state.taskId)
      this.#append(state.taskId, 'effects/reconciled', { snapshot, evidenceRef: `fusion-recover:${this.#id()}`, quiescent: true })
    }
    return JSON.stringify({ status: 'recovered', phase: this.#state(state.taskId).phase, next: 'Continue the task from its current state: delegate again, or send fusion_rework with specific feedback.' })
  }

  /** A Lead model request of the open task, as a ledger row. */
  recordLeadUsage(usage: Omit<RoleUsageRecord, 'schemaVersion'>): void {
    const state = this.openTask()
    if (!state) return
    try { this.#append(state.taskId, 'worker/usage', { role: 'lead', usage: { schemaVersion: 1, ...usage } }) } catch { /* the task ended first */ }
  }

  /* ------------------------------------------------------------------ internals */

  /** The task ended: drop the empty files pre-created for an allowlist and the task's scratch directory. */
  cleanup(taskId: TaskId): void {
    this.#cleanupPrecreated(taskId)
    rmSync(join(this.#dir, 'scratch'), { recursive: true, force: true })
  }

  /** What the snapshots of an order cover: the allowed paths and the acceptance definitions under confinement, the whole tree otherwise. */
  #scopeFor(confine: boolean, allowedPaths: readonly string[], definitionPaths: readonly string[]): SnapshotScope | undefined {
    return confine ? { kind: 'paths', paths: [...new Set([...allowedPaths, ...definitionPaths])] } : undefined
  }

  #snapshot(runtime: RuntimeRecord): WorkspaceSnapshot {
    if (runtime.mode === 'text') return this.#textBase(runtime.taskId, runtime.briefRevision)
    if (runtime.scope) return snapshotWorkspace(runtime.root, { kind: 'paths', paths: runtime.scope })
    return snapshotWorkspace(runtime.root, { kind: 'tree' })
  }

  #checkScope(runtime: RuntimeRecord): SnapshotScope | undefined {
    if (runtime.scope) return { kind: 'paths', paths: runtime.scope }
    return undefined
  }

  #currentSnapshotId(taskId: TaskId): SnapshotId {
    const runtime = this.#tryRuntime(taskId)
    return runtime ? this.#snapshot(runtime).id : snapshotWorkspace(this.#root).id
  }

  #recordPrecreated(taskId: TaskId, created: readonly string[]): void {
    if (!created.length) return
    const key = `precreated:${taskId}`
    const prior = this.#store.readDocument(key)
    const paths = new Set([...((prior?.value as { paths?: string[] } | undefined)?.paths ?? []), ...created])
    this.#store.writeDocument(key, prior?.revision ?? 0, { schemaVersion: 1, paths: [...paths] })
  }

  #cleanupPrecreated(taskId: TaskId): void {
    const record = this.#store.readDocument(`precreated:${taskId}`)?.value as { paths?: string[] } | undefined
    if (record?.paths?.length) removeUnusedPrecreated(this.#tryRuntime(taskId)?.root ?? this.#root, record.paths)
  }

  #requireOpen(): TaskId {
    const state = this.openTask()
    if (!state) throw new Error('No Fusion task is open for this request.')
    return state.taskId
  }

  #state(taskId: TaskId): TaskState {
    const state = this.#store.load(taskId)
    if (!state) throw new FusionError(EVENT_CONFLICT, `unknown task ${taskId}`)
    return state
  }

  #tryRuntime(taskId: TaskId): RuntimeRecord | undefined {
    return this.#store.readDocument(`runtime:${taskId}`)?.value as RuntimeRecord | undefined
  }

  #runtime(taskId: TaskId): RuntimeRecord {
    const runtime = this.#tryRuntime(taskId)
    if (!runtime) throw new FusionError(EVENT_CONFLICT, 'no work order is frozen for this task')
    return runtime
  }

  #saveRuntime(taskId: TaskId, record: RuntimeRecord): void {
    const id = `runtime:${taskId}`
    this.#store.writeDocument(id, this.#store.readDocument(id)?.revision ?? 0, record)
    this.#notify(taskId)
  }

  #taskIndex(taskId: TaskId): TaskIndex {
    return this.#store.readDocument(`task-index:${taskId}`)?.value as TaskIndex
  }

  #baseDoc(workOrderId: string): string {
    return `base:${workOrderId}`
  }

  #baseRef(workOrderId: string, base: WorkspaceSnapshot): void {
    this.#store.writeDocument(this.#baseDoc(workOrderId), 0, base)
  }

  #base(runtime: RuntimeRecord): WorkspaceSnapshot {
    const base = this.#store.readDocument(runtime.baseRef)?.value as WorkspaceSnapshot | undefined
    if (!base) throw new FusionError(EVENT_CONFLICT, `base snapshot ${runtime.baseRef} is missing`)
    return base
  }

  #textBase(taskId: string, revision?: number): WorkspaceSnapshot {
    const id = SnapshotId(revision === undefined ? `text:${taskId}` : `text:${taskId}:${revision}`)
    return { schemaVersion: 1, root: `text:${this.#parent}`, entries: [], excludedDirectoryNames: [], id }
  }

  #event(taskId: TaskId, state: TaskState, type: FusionEvent['type'], payload: unknown): FusionEvent {
    return {
      schemaVersion: 1, id: this.#id(), taskId: state.taskId, seq: state.seq + 1, revision: state.revision, type,
      createdAt: this.#now(), causeId: 'fusion', payload,
    } as FusionEvent
  }

  #append(taskId: TaskId, type: FusionEvent['type'], payload: unknown): TaskState {
    const state = this.#state(taskId)
    const next = this.#store.append(state.taskId, state.revision, [this.#event(taskId, state, type, payload)])
    if (TERMINAL_PHASES.has(next.phase)) this.#onTerminal?.(taskId)
    return next
  }

  #facts(audit: AuditResult): AuditFacts {
    return {
      complete: audit.complete, ...(audit.failure ? { failure: audit.failure } : {}), changedPaths: audit.changedPaths,
      scopeViolations: audit.scopeViolations, ignoredPathChanges: audit.ignoredPathChanges, definitionChanged: audit.definitionChanged,
      literalSpansMissing: audit.literalSpansMissing, rewrittenTests: audit.rewrittenTests,
    }
  }

  /** The brief the Sidekick was started with, for a replacement that must see the whole order. */
  #handoffBrief(taskId: TaskId, order: WorkOrder): string | undefined {
    const row = this.#store.outbox(taskId).find(item => item.kind === 'native-worker' && item.reservedChild === `fusion-sidekick-${order.id}`)
    if (!row?.payloadRef) return undefined
    try { return Buffer.from(this.#store.readArtifact(taskId, row.payloadRef)).toString('utf8') } catch { return undefined }
  }

  /** The user's hard requirements, quoted verbatim: the Lead cannot paraphrase them. */
  #requirements(mode: WorkMode, raw: readonly string[] | undefined, userTexts: readonly string[], direct = false): string[] {
    if (mode === 'explore' || direct) return []
    const list = [...new Set((raw ?? []).map(text => text.trim()).filter(Boolean))]
    if (!list.length && mode === 'implement') {
      throw new Error('fusion_delegate needs requirements: quote the user\'s hard requirements verbatim (1-20 exact excerpts of the user\'s messages: required behaviour, names, strings, formats, acceptance criteria). They are frozen for the Sidekick and checked one by one in your review.')
    }
    const messages = userTexts.map(normalizeQuote).filter(Boolean)
    // Under four characters a quote is the requirement only when it is the user's whole message ("改", "做啊").
    // As an excerpt of a longer message it says too little of what they asked for.
    const wholeMessage = (text: string): boolean => messages.includes(normalizeQuote(text))
    if (list.length > 20 || list.some(text => text.length > 600 || (text.length < 4 && !wholeMessage(text)))) {
      throw new Error("requirements: 1-20 quotes of up to 600 characters; one under 4 characters must be the user's whole message")
    }
    const haystack = messages.join('\n')
    const missing = list.filter(text => !haystack.includes(normalizeQuote(text)))
    if (missing.length) {
      throw new Error(`requirements must be exact quotes of the user's words; not found verbatim: ${JSON.stringify(missing.slice(0, 3))}. Use the original user request. Synthetic plan approvals and system reminders do not count. Put plan details in the brief or constraints.`)
    }
    return list
  }

  /** Refuse a work order whose acceptance programs this host cannot run, before any Sidekick request. */
  async #preflightPrograms(root: string, definitions: readonly CheckDefinition[]): Promise<void> {
    const programs = [...new Set(definitions.flatMap(definition => checkPrograms(definition.command)))]
    const probe = programs.length ? await probeMissingPrograms(root, programs) : undefined
    if (!probe?.missing.length) return
    const hints = probe.missing.map(name => {
      const found = [...probe.alternatives[name]!.map(item => `${item} on PATH`), ...probe.locations[name]!.map(path => `installed at ${path}, not on PATH`)]
      return found.length ? `${name} (${found.join('; ')})` : name
    })
    throw new Error(`Acceptance commands use programs this host's check shell cannot find: ${hints.join('; ')}. Retry fusion_delegate with commands that exist here, using the absolute path shown when one is installed off PATH.`)
  }

}

