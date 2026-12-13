import { randomUUID } from 'node:crypto'
import { ArtifactId, OperationId, SessionId, SnapshotId } from './core/contracts.js'
import type { ToolEvidence, WorkOrder, WorkerReport } from './core/contracts.js'
import { digestOf } from './core/digest.js'
import { evaluateReport } from './core/evidence/gate.js'
import type { EvidenceVerdict } from './core/evidence/gate.js'
import { assertPlannedCheck, memoryVerificationRegistry } from './core/evidence/receipts.js'
import type { CheckPlan, PlannedReceipt } from './core/evidence/receipts.js'
import type { CheckDefinition, FrozenCheck } from './host/checks.js'
import { snapshotWorkspace } from './host/workspace.js'
import type { SnapshotScope } from './host/workspace.js'
import type { FusionStore } from './core/task/store.js'
import { BASELINE_OUTPUT, checkCommandUnavailable, definitionDigest, parseTestCounts, parseTestFailures } from './host/checks.js'
/**
 * Runs one acceptance command. The host implementation is `bash -lc <command>` through the
 * extension API; tests inject a fake.
 */
export type CheckExec = (command: string, options: { cwd: string; timeoutMs: number; signal?: AbortSignal }) =>
  Promise<{ stdout: string; stderr: string; exitCode: number | null; killed: boolean }>

/** The process a check is recorded under; it is not the Lead and not the Sidekick. */
export const CHECK_ACTOR = SessionId('fusion-host')
export const CHECK_SOURCE_MUTATION = 'CHECK_SOURCE_MUTATION'
/** Another process holds the invocation's claim and has not persisted its terminal evidence yet. */
export const CHECK_RUN_IN_PROGRESS = 'CHECK_RUN_IN_PROGRESS'
/** The invocation was claimed and started but never reached a persisted terminal outcome. */
export const CHECK_RUN_INCOMPLETE = 'CHECK_RUN_INCOMPLETE'
/** Persisted evidence exists but describes a different candidate than the one under review. */
export const CHECK_RUN_STALE = 'CHECK_RUN_STALE'

/** Text of a stored artifact. */
export function artifactText(store: FusionStore, taskId: WorkOrder['taskId'], id: string): string {
  return Buffer.from(store.readArtifact(taskId, id)).toString('utf8')
}

interface CheckRun {
  key: string
  evidence: ToolEvidence
  text: string
  before: ReturnType<typeof snapshotWorkspace>
  after: ReturnType<typeof snapshotWorkspace>
}

async function invokeCheck(input: {
  store: FusionStore
  root: string
  order: WorkOrder
  exec: CheckExec
  signal?: AbortSignal
  /** Called with the evidence when the command has no definite terminal outcome. */
  uncertain?(evidence: ToolEvidence): void
  /** What the before/after snapshots cover; a whole-tree snapshot when omitted. */
  scope?: SnapshotScope
  /** Deterministic invocation identity of a claimed batch; random for one-off runs. */
  key?: string
  callId?: string
}, check: FrozenCheck): Promise<CheckRun> {
  const { store, root, order, exec, signal } = input
  if (definitionDigest(root, check.definition) !== check.plan.definitionDigest) throw new Error(`Frozen acceptance definition changed: ${check.definition.id}`)
  const before = snapshotWorkspace(root, input.scope)
  const startedAt = new Date().toISOString()
  const callId = input.callId ?? `fusion-check-${randomUUID()}`
  const operationId = OperationId(callId)
  const empty = store.putArtifact(order.taskId, Buffer.from(''), 'text/plain')
  const started: ToolEvidence = {
    schemaVersion: 1, taskId: order.taskId, operationId, actor: CHECK_ACTOR, nativeToolCallId: callId,
    argvDigest: check.plan.argvDigest, cwdDigest: check.plan.cwdDigest, inputSnapshot: before.id,
    exitCode: null, startedAt, endedAt: null, stdout: empty, stderr: empty, state: 'started',
  }
  const key = input.key ?? `check-invocation:${order.taskId}:${callId}`
  store.writeDocument(key, 0, { check, evidence: started })
  const timeoutMs = (check.definition.timeoutSeconds ?? order.policy.commandMaxSeconds) * 1000
  let stdout = '', stderr = '', exitCode: number | null = null, killed = false
  try {
    const result = await exec(check.definition.command, { cwd: root, timeoutMs, signal })
    stdout = result.stdout
    stderr = result.stderr
    exitCode = result.killed ? null : result.exitCode
    killed = result.killed
  } catch (error) {
    // The process did not report a terminal status: its effects are unknown.
    const evidence: ToolEvidence = {
      ...started, state: 'outcome-unknown', endedAt: new Date().toISOString(),
      stderr: store.putArtifact(order.taskId, Buffer.from(String(error)), 'text/plain'),
    }
    store.writeDocument(key, 1, { check, evidence })
    input.uncertain?.(evidence)
    throw error
  }
  const after = snapshotWorkspace(root, input.scope)
  const completed = !killed && !signal?.aborted && typeof exitCode === 'number'
  const evidence: ToolEvidence = {
    ...started, outputSnapshot: after.id, exitCode: completed ? exitCode : null, endedAt: new Date().toISOString(),
    stdout: store.putArtifact(order.taskId, Buffer.from(stdout), 'text/plain'),
    stderr: store.putArtifact(order.taskId, Buffer.from(stderr), 'text/plain'),
    state: completed ? 'completed' : signal?.aborted ? 'cancelled' : 'outcome-unknown',
  }
  store.writeDocument(key, 1, { check, evidence })
  return { key, evidence, text: `${stdout}\n${stderr}`, before, after }
}

/** Counts for a receipt; a baseline-relative check discounts failures frozen from the untouched workspace. */
function receiptCounts(check: FrozenCheck, text: string): PlannedReceipt['counts'] {
  const allowed = check.plan.allowedFailures
  if (!allowed) return parseTestCounts(check.definition.parser, text)
  const parsed = parseTestFailures(check.definition.parser, text)
  if (!parsed) return undefined
  const known = parsed.failedIds.filter(id => allowed.includes(id))
  const fresh = parsed.failedIds.filter(id => !allowed.includes(id))
  return {
    executed: parsed.passed + fresh.length, passed: parsed.passed, failed: fresh.length,
    ...(known.length ? { knownFailures: known } : {}), ...(fresh.length ? { newFailures: fresh } : {}),
  }
}

/**
 * Runs every baseline-relative check on the untouched workspace before the Sidekick starts and
 * freezes the failing test ids into its plan. An unreadable baseline refuses the delegation.
 */
export async function runBaseline(input: {
  store: FusionStore
  root: string
  order: WorkOrder
  checks: readonly FrozenCheck[]
  exec: CheckExec
  signal?: AbortSignal
  scope?: SnapshotScope
}): Promise<FrozenCheck[]> {
  const out: FrozenCheck[] = []
  for (const check of input.checks) {
    if (check.definition.baseline !== 'no-new-failures') { out.push(check); continue }
    input.signal?.throwIfAborted()
    const run = await invokeCheck(input, check)
    if (run.evidence.state === 'outcome-unknown') throw new Error('Baseline command outcome is unknown; inspect the recorded effects before delegating')
    if (run.before.id !== run.after.id) throw new Error(`Baseline run of ${check.definition.id} changed the source snapshot; use a command that does not write source files`)
    const parsed = run.evidence.state === 'completed' ? parseTestFailures(check.definition.parser, run.text) : undefined
    if (!parsed) {
      throw new Error(`Baseline run of ${check.definition.id} could not be read (exit ${run.evidence.exitCode}, state ${run.evidence.state}). `
        + `It needs a completed run with ${BASELINE_OUTPUT[check.definition.parser as keyof typeof BASELINE_OUTPUT]}. Retry fusion_delegate with a runnable command, or drop baseline to require every test to pass. `
        + `Output tail: ${run.text.slice(-600)}`)
    }
    out.push({ definition: check.definition, plan: { ...check.plan, allowedFailures: parsed.failedIds } })
  }
  return out
}

export interface CheckOutcome {
  report: WorkerReport
  receipts: PlannedReceipt[]
  verdict: EvidenceVerdict
  /** Definition ids whose command could not execute on this host (exit 126/127, program not found). */
  unrunnable: string[]
}

/** What the frozen commands did to the candidate, before any report is scored against it. */
export interface CandidateCheckEvidence {
  /** The snapshot every invocation bound its input and output to; the candidate under review. */
  candidate: SnapshotId
  receipts: PlannedReceipt[]
  /** One coverage entry per frozen check, ready for a WorkerReport. */
  coverage: WorkerReport['coverage']
  /** Definition ids whose command could not execute on this host (exit 126/127, program not found). */
  unrunnable: string[]
}

/**
 * Runs the frozen checks on the candidate and collects their receipts — no report is needed and
 * none is written. Every invocation binds its snapshots to `candidate`, and the whole batch is
 * re-checked against it before returning: a workspace that moved under the commands throws
 * `CHECK_SOURCE_MUTATION`, because the receipts would describe another candidate than reviewed.
 */
interface InvocationDocument { check?: FrozenCheck; evidence?: ToolEvidence; receipt?: PlannedReceipt }

export async function collectCheckReceipts(input: {
  store: FusionStore
  root: string
  order: WorkOrder
  checks: readonly FrozenCheck[]
  exec: CheckExec
  signal?: AbortSignal
  scope?: SnapshotScope
  uncertain?(evidence: ToolEvidence): void
  /** Brief revision this batch belongs to; part of the deterministic batch key. */
  briefRevision?: number
  /** The candidate snapshot the invocations must bind; defaults to a fresh snapshot. */
  candidate?: SnapshotId
}): Promise<CandidateCheckEvidence> {
  const { store, root, order, checks } = input
  if (order.mode === 'text') {
    if (checks.length) throw new Error('Text assignments cannot run workspace checks')
    if (!input.candidate) throw new Error('Text assignments need a report revision')
    return { candidate: input.candidate, receipts: [], coverage: [], unrunnable: [] }
  }
  const candidate = input.candidate ?? snapshotWorkspace(root, input.scope).id
  // One batch per (task, work order, order and brief revision, candidate, frozen plans): a restart
  // or a second collector recomputes the same invocation keys and settles each one's persisted
  // evidence instead of launching the command again.
  const batch = digestOf({
    taskId: order.taskId, workOrderId: order.id, orderRevision: order.revision,
    briefRevision: input.briefRevision ?? 0, candidate,
    plans: checks.map(check => digestOf(check.plan)),
  })
  const callId = (seq: number): string => `fusion-check-${batch.slice(0, 12)}-${seq}`
  const keyOf = (seq: number): string => `check-invocation:${order.taskId}:${callId(seq)}`
  const settle = (seq: number, prior: InvocationDocument | undefined): PlannedReceipt => {
    const evidence = prior?.evidence
    // Completed evidence that already has its receipt is reused as-is, whatever its exit code.
    if (prior?.receipt && evidence?.state === 'completed' && evidence.inputSnapshot === candidate && evidence.outputSnapshot === candidate) return prior.receipt
    // Completed evidence without its receipt is rebuilt from the persisted artifacts — never re-run.
    if (!prior?.receipt && evidence?.state === 'completed' && evidence.inputSnapshot === candidate && evidence.outputSnapshot === candidate) {
      const text = `${artifactText(store, order.taskId, evidence.stdout.id)}\n${artifactText(store, order.taskId, evidence.stderr.id)}`
      const counts = receiptCounts(checks[seq]!, text)
      const receipt: PlannedReceipt = { id: `receipt:${evidence.nativeToolCallId}`, planDigest: digestOf(checks[seq]!.plan), evidence, ...(counts ? { counts } : {}) }
      store.writeDocument(keyOf(seq), 2, { check: checks[seq], evidence, receipt })
      return receipt
    }
    if (evidence) {
      if (evidence.state === 'completed') throw Object.assign(new Error(`Acceptance command ${checks[seq]!.definition.id} persisted evidence for a different candidate than the one under review`), { code: CHECK_RUN_STALE })
      if (evidence.state !== 'started') input.uncertain?.(evidence)
      throw Object.assign(new Error(`Acceptance command ${checks[seq]!.definition.id} did not reach a terminal outcome; reconcile its recorded effects instead of running it again`), { code: CHECK_RUN_INCOMPLETE })
    }
    throw Object.assign(new Error(`Acceptance command ${checks[seq]!.definition.id} is being run by another process`), { code: CHECK_RUN_IN_PROGRESS })
  }
  const receipts: PlannedReceipt[] = []
  for (const [seq, check] of checks.entries()) {
    input.signal?.throwIfAborted()
    const key = keyOf(seq)
    const prior = store.readDocument(key)?.value as InvocationDocument | undefined
    // The claim is established before exec and kept forever; whoever loses it only settles.
    if (prior || !store.claimCheckRun(`check-claim:${key}`)) {
      receipts.push(settle(seq, prior ?? (store.readDocument(key)?.value as InvocationDocument | undefined)))
      continue
    }
    const run = await invokeCheck({ ...input, key, callId: callId(seq) }, check)
    // The command must have run on the candidate under review and left it untouched.
    if (run.before.id !== candidate || run.after.id !== candidate) {
      throw Object.assign(new Error(`Acceptance command ${check.definition.id} changed the source snapshot or ran off the candidate under review; rework is required`), { code: CHECK_SOURCE_MUTATION })
    }
    const counts = receiptCounts(check, run.text)
    const receipt: PlannedReceipt = { id: `receipt:${run.evidence.nativeToolCallId}`, planDigest: digestOf(check.plan), evidence: run.evidence, ...(counts ? { counts } : {}) }
    store.writeDocument(run.key, 2, { check, evidence: run.evidence, receipt })
    if (run.evidence.state === 'outcome-unknown') {
      input.uncertain?.(run.evidence)
      throw new Error('Acceptance command outcome is unknown; inspect the recorded effects before continuing')
    }
    receipts.push(receipt)
  }
  // Final review: the workspace must still be the candidate the receipts describe.
  if (snapshotWorkspace(root, input.scope).id !== candidate) {
    throw Object.assign(new Error('The workspace changed while the acceptance commands ran; the receipts describe another candidate than the one under review'), { code: CHECK_SOURCE_MUTATION })
  }
  const coverage = checks.map((check, index) => {
    const receipt = receipts[index]!
    let state: 'satisfied' | 'not-satisfied' | 'not-verified' = 'satisfied'
    let explanation = 'The frozen acceptance check passed on this exact candidate.'
    try {
      assertPlannedCheck(order, check.definition.id, check.plan, receipt, candidate)
    } catch (error) {
      state = receipt.evidence.state === 'completed' && receipt.evidence.exitCode !== 0 ? 'not-satisfied' : 'not-verified'
      explanation = `Check does not prove this criterion: ${error instanceof Error ? error.message : String(error)}`
    }
    return { criterionId: check.definition.id, state, evidenceIds: [ArtifactId(receipt.id)], explanation }
  })
  const unrunnable = receipts
    .filter(receipt => receipt.evidence.state === 'completed' && checkCommandUnavailable(receipt.evidence.exitCode, artifactText(store, order.taskId, receipt.evidence.stderr.id)))
    .map(receipt => checks.find(check => digestOf(check.plan) === receipt.planDigest)?.definition.id)
    .filter((id): id is string => Boolean(id))
  return { candidate, receipts, coverage, unrunnable }
}

/**
 * Scores a report against evidence collected on one candidate. Pure computation: it runs no
 * command and writes nothing, so the same receipts can decide a worker report, a missing report
 * on a verified candidate, or a Lead's sign-off on the same snapshot.
 */
export function scoreCheckReceipts(input: {
  order: WorkOrder
  checks: readonly FrozenCheck[]
  report: WorkerReport
  evidence: CandidateCheckEvidence
  currentSnapshot: SnapshotId
}): CheckOutcome {
  const { order, checks, report, evidence, currentSnapshot } = input
  const checked: WorkerReport = {
    ...report,
    verification: evidence.receipts.flatMap(receipt => [receipt.evidence.stdout, receipt.evidence.stderr]),
    coverage: evidence.coverage,
  }
  const registry = memoryVerificationRegistry(checks.map(check => check.plan), evidence.receipts)
  const verdict = evaluateReport(order, checked, [], currentSnapshot, { registry })
  return { report: checked, receipts: evidence.receipts, verdict, unrunnable: evidence.unrunnable }
}
