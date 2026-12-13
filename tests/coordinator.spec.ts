import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CheckExec } from '../src/checks.js'
import { SessionId, TaskId } from '../src/core/contracts.js'
import { digestOf } from '../src/core/digest.js'
import type { TaskState } from '../src/core/task/state.js'
import { appendActivity } from '../src/activity.js'
import { FusionCoordinator, isQuotaFailure } from '../src/coordinator.js'
import { appendUsage, briefHeader, parseBriefHeader, writeFailure, writeReport, YieldCollector } from '../src/sidekick.js'
import { bwrapAvailable, confinedCommand, shellQuote, sidekickCommand, writableOverlays } from '../src/host/confinement.js'
import { MemoryFusionStore } from '../src/store/memory-store.js'
import { SessionFusionStore } from '../src/store/session-store.js'
import type { FusionEvent } from '../src/core/contracts.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

const USER = 'Fix the `add` function in calc.py so adding 2 and 3 gives 5.'
const BROKEN = 'def add(a, b):\n    return a - b\n'
const FIXED = 'def add(a, b):\n    return a + b\n'
const PASS: Outcome = { stdout: '\nRan 1 test in 0.001s\n\nOK\n', exitCode: 0 }
const FAIL: Outcome = { stdout: '\nFAIL: test_add\nFAILED (failures=1)\n', exitCode: 1 }
const REASON = 'Read the diff of calc.py: add now returns a + b, the unit test covers 2 + 3 and passes on this candidate.'
const VERDICT = [{ index: 1, met: true, evidence: 'calc.py:1 add returns a + b; test_calc.py test_add asserts 5' }]

type Outcome = { stdout?: string; stderr?: string; exitCode: number | null }

interface Harness {
  root: string
  dir: string
  store: MemoryFusionStore | SessionFusionStore
  outcomes: Record<string, Outcome>
  runs: string[]
  cwds: string[]
  co: FusionCoordinator
}

function harness(options: { confine?: boolean; execute?: boolean; log?: ConstructorParameters<typeof SessionFusionStore>[1] } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'fusion-co-'))
  const dir = mkdtempSync(join(tmpdir(), 'fusion-co-dir-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(root, 'calc.py'), BROKEN)
  writeFileSync(join(root, 'test_calc.py'), 'import unittest, calc\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(calc.add(2, 3), 5)\n')
  mkdirSync(join(root, 'outside'))
  writeFileSync(join(root, 'outside/notes.txt'), 'keep\n')
  execFileSync('git', ['init', '-q'], { cwd: root })
  writeFileSync(join(root, '.gitignore'), 'build/\n')
  const store = options.log ? new SessionFusionStore(dir, options.log) : new MemoryFusionStore()
  const outcomes: Harness['outcomes'] = { true: PASS }
  const runs: string[] = []
  const cwds: string[] = []
  // A sandboxed command still stands for the bare one the outcome table is keyed by.
  const bare = (command: string): string => /^bwrap .*'--' 'bash' '-c' '(.*)'$/s.exec(command)?.[1]!.replace(/'\\''/g, "'") ?? command
  const exec: CheckExec = async (command, run) => {
    runs.push(command)
    cwds.push(run.cwd)
    // `execute` runs the command for real, as the host does: the recorded one is what a sandbox gets.
    if (options.execute) {
      const real = spawnSync('bash', ['-c', command], { cwd: run.cwd, encoding: 'utf8' })
      return { stdout: real.stdout ?? '', stderr: real.stderr ?? '', exitCode: real.status, killed: false }
    }
    const out = outcomes[bare(command)] ?? { stdout: '', exitCode: 0 }
    return { stdout: out.stdout ?? '', stderr: out.stderr ?? '', exitCode: out.exitCode, killed: false }
  }
  const co = new FusionCoordinator({
    store, dir, exec, parent: SessionId('parent-1'), root, settleGraceMs: 60,
    routes: { lead: { provider: 'p', model: 'lead' }, sidekick: { provider: 'p', model: 'sidekick' } },
    confine: options.confine,
  })
  return { root, dir, store, outcomes, runs, cwds, co }
}

interface Round { taskId: TaskId; workOrderId: string }

/** The Lead delegates, calls task, and the Sidekick is bound. */
async function start(h: Harness, options: {
  checks?: { command: string; parser: 'unittest' | 'exit-code' }[]
  allowedPaths?: string[]
  /** Overrides the default: confined when allowedPaths is non-empty. */
  confine?: boolean
  /** Runs after the task call has claimed the frozen order and before its result binds the Sidekick. */
  dispatched?: (taskId: TaskId) => void
} = {}): Promise<Round> {
  const task = h.co.ensureTask({ prompt: USER, boundaryEntryId: 'u0' })
  const userTexts = h.co.userTextsFor(task.taskId, [{ id: 'u1', text: USER }], id => (id === 'u1' ? 0 : undefined))
  const out = JSON.parse(await h.co.delegate({
    mode: 'implement', goal: 'Fix add', brief: 'Make add return the sum of its arguments.', allowedPaths: options.allowedPaths ?? ['calc.py'],
    ...(options.confine !== undefined ? { confine: options.confine } : {}),
    checks: options.checks ?? [{ command: 'true', parser: 'unittest' }], requirements: ['adding 2 and 3 gives 5'], userTexts, root: h.root,
  })) as { taskId: string; workOrderId: string; task: { agent: string; name: string; task: string } }
  expect(out.task).toEqual({ agent: 'fusion-sidekick', name: 'Sidekick', task: out.workOrderId })
  // The task call claims the frozen order before its result binds the Sidekick, as the gate has it.
  expect(h.co.claimDispatch(task.taskId, 'call-1')).toBeUndefined()
  options.dispatched?.(task.taskId)
  const gate = h.co.leadGate(task.taskId)
  expect(gate).toMatchObject({ takeover: false, allowedPaths: options.allowedPaths && options.allowedPaths.length === 0 ? ['.'] : (options.allowedPaths ?? ['calc.py']) })
  h.co.onTaskResult(task.taskId, { toolCallId: 'call-1', isError: false, details: { async: { jobId: 'job-1' }, progress: [{ id: 'Kid-1' }] }, text: '' })
  return { taskId: task.taskId, workOrderId: out.workOrderId }
}

/** The Sidekick's round ends: it changed the file and left its structured report. */
function sidekickRound(h: Harness, workOrderId: string, revision: number, options: { fixed?: boolean; report?: boolean; status?: 'completed' | 'blocked' | 'needs-decision'; unresolved?: string[] } = {}): void {
  writeFileSync(join(h.root, 'calc.py'), options.fixed === false ? BROKEN : FIXED)
  if (options.report !== false) writeReport(h.dir, workOrderId, revision, { summary: 'fixed add', status: options.status ?? 'completed', unresolved: options.unresolved ?? [] })
}

/** The Sidekick changed the file, called yield({error}) once, and the host aborted the round. */
function sidekickAbort(h: Harness, r: Round, revision: number, options: { fixed?: boolean; reason?: string } = {}): void {
  const order = h.co.openTask()!.currentWorkOrder!
  const header = briefHeader({ order, root: h.root, dir: h.dir, briefRevision: revision, spentSteps: 1 })
  const yields = new YieldCollector()
  const reason = options.reason ?? 'The tool call failed'
  writeFileSync(join(h.root, 'calc.py'), options.fixed === false ? BROKEN : FIXED)
  yields.call(header, `yield-${revision}`, { error: reason })
  yields.result(header, {
    toolCallId: `yield-${revision}`, input: { error: reason },
    content: [{ type: 'text', text: `Task aborted: ${reason}` }], isError: false,
    details: { status: 'aborted', error: reason },
  })
}

const stateOf = (h: Harness, taskId: Round['taskId']): TaskState => h.store.load(taskId)!

/** The brief the Sidekick was started with, as the outbox still holds it. */
function dispatchBrief(h: Harness, r: Round): string {
  const row = h.store.outbox(r.taskId).find(item => item.kind === 'native-worker')!
  return Buffer.from(h.store.readArtifact(r.taskId, row.payloadRef!)).toString('utf8')
}
const wait = (h: Harness, r: Round): Promise<Record<string, any>> => h.co.wait(r.taskId, undefined, () => 'settled').then(text => JSON.parse(text))

describe('async worker termination', () => {
  it.each(['poll', 'wait'])('honors a cancelled worker in %s even after an early report', async method => {
    const h = harness()
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    if (method === 'poll') await h.co.poll(r.taskId, () => 'cancelled')
    expect(JSON.parse(await h.co.wait(r.taskId, undefined, () => 'cancelled'))).toMatchObject({ status: 'needs-decision', reasonCode: 'worker-cancelled' })
    expect((await wait(h, r)).reasonCode).toBe('worker-cancelled')
    expect(h.runs).toEqual([])
    expect(() => h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).toThrow(/Wait for/)
  })

  it('keeps the running job identity when sending feedback to a busy worker', async () => {
    const h = harness()
    const r = await start(h)
    h.co.rework({ feedback: 'Use addition' })
    h.co.claimReworkDelivery(r.taskId, 'write', 'job-1')
    h.co.onReworkDelivered(r.taskId, 'write')
    expect(h.co.runtime(r.taskId)?.awaiting).toMatchObject({ briefRevision: 1, continuingJobId: 'job-1' })
    expect(await h.co.poll(r.taskId, () => 'running')).toBeUndefined()
    sidekickRound(h, r.workOrderId, 1)
    expect((await wait(h, r)).status).toBe('review-ready')
  })

  it('does not audit the previous files when a same-batch rework delivery fails', async () => {
    const h = harness()
    const r = await start(h)
    h.co.rework({ feedback: 'Change the implementation' })
    h.co.claimReworkDelivery(r.taskId, 'write')
    const waiting = wait(h, r)
    h.co.onReworkDeliveryFailed(r.taskId, 'write')
    expect(await waiting).toMatchObject({ status: 'needs-decision', reasonCode: 'rework-undelivered' })
    expect(h.runs).toEqual([])
    expect(JSON.parse(h.co.rework({ feedback: 'Change the implementation' })).status).toBe('dispatch')
  })

  it('keeps a delayed write error from clearing the round that replaced it', async () => {
    const h = harness()
    const r = await start(h)
    h.co.rework({ feedback: 'Use addition' })
    h.co.claimReworkDelivery(r.taskId, 'write')
    expect(() => h.co.rework({ feedback: 'Overwrite pending feedback' })).toThrow(/being delivered/)
    h.co.onReworkDelivered(r.taskId, 'write')
    h.co.onReworkDeliveryFailed(r.taskId, 'old-write')
    expect(h.co.runtime(r.taskId)?.awaiting?.briefRevision).toBe(1)
    expect(await h.co.poll(r.taskId, () => 'running')).toBeUndefined()
  })

  it('requires reconciliation after a restart between a dispatch claim and its result', async () => {
    const h = harness()
    const task = h.co.ensureTask({ prompt: USER })
    await h.co.delegate({ mode: 'implement', goal: 'Fix add', brief: 'Use addition', allowedPaths: ['calc.py'],
      requirements: ['adding 2 and 3 gives 5'], userTexts: [USER], root: h.root })
    h.co.claimDispatch(task.taskId, 'lost')
    h.co.onSessionStart()
    expect(h.co.claimDispatch(task.taskId, 'retry')).toMatch(/recover/)
    expect(JSON.parse(await h.co.wait(task.taskId, undefined, () => 'unknown')).reasonCode).toBe('control-gate')
    h.co.recover({ kind: 'continue', note: 'No job survived the restart' })
    expect(h.co.claimDispatch(task.taskId, 'retry')).toBeUndefined()
  })

  it('keeps an unobservable job pending without auditing or forcing the Lead into another wait', async () => {
    const h = harness()
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    const result = JSON.parse(await h.co.wait(r.taskId, undefined, () => 'unknown'))
    expect(result).toMatchObject({ status: 'needs-decision', reasonCode: 'worker-state-unknown' })
    expect(h.co.onSessionStop({ userTexts: [USER], assistantText: 'Job state unknown.' })).toBeUndefined()
    expect(h.runs).toEqual([])
    expect(h.co.runtime(r.taskId)?.awaiting?.jobId).toBe('job-1')
    expect((await wait(h, r)).status).toBe('review-ready')
    expect(h.runs).toEqual(['true'])
  })

  it('releases only the denied handoff when omp ends a call without a tool result', async () => {
    const h = harness()
    const task = h.co.ensureTask({ prompt: USER })
    const out = JSON.parse(await h.co.delegate({ mode: 'implement', goal: 'Fix add', brief: 'Use addition', allowedPaths: ['calc.py'],
      requirements: ['adding 2 and 3 gives 5'], userTexts: [USER], root: h.root }))
    h.co.claimDispatch(task.taskId, 'denied')
    const pending = wait(h, out)
    h.co.releaseFailedHandoff('task', 'denied')
    await expect(pending).rejects.toThrow(/not started/)
    expect(h.co.claimDispatch(task.taskId, 'ok')).toBeUndefined()
    h.co.releaseFailedHandoff('task', 'denied')
    expect(h.co.claimDispatch(task.taskId, 'duplicate')).toMatch(/already/)
    h.co.onTaskResult(task.taskId, { toolCallId: 'ok', isError: false, details: { progress: [{ id: 'Kid' }] }, text: '' })
    h.co.rework({ feedback: 'Use addition' })
    h.co.claimReworkDelivery(task.taskId, 'write')
    h.co.releaseFailedHandoff('write', 'write')
    await expect(wait(h, out)).rejects.toThrow(/rework has not been sent/)
    expect(h.co.claimReworkDelivery(task.taskId, 'retry')).toBeUndefined()
    expect(h.co.onReworkDelivered(task.taskId, 'retry')).toBe(true)
    expect(h.runs).toEqual([])
  })

  it('reports an unsent rework after the batch grace period without running checks', async () => {
    const h = harness()
    const r = await start(h)
    h.co.rework({ feedback: 'Use addition' })
    await expect(wait(h, r)).rejects.toThrow(/rework has not been sent/)
    expect(h.runs).toEqual([])
  })

  it('returns recovery gates immediately on repeated waits without restarting validation', async () => {
    const h = harness()
    const r = await start(h)
    h.co.onSessionStart()
    for (let i = 0; i < 2; i++) expect(await wait(h, r)).toMatchObject({ status: 'needs-decision', reasonCode: 'control-gate' })
    expect(h.runs).toEqual([])
  })

  it('explains a repeated-command stop with no report or automatic acceptance', async () => {
    const h = harness()
    const r = await start(h, { checks: [] })
    writeFailure(h.dir, r.taskId, 0, { code: 'NO_PROGRESS', at: new Date().toISOString(), message: 'Repeated shell calls' })
    expect(await wait(h, r)).toMatchObject({ status: 'needs-decision', reasonCode: 'worker-no-progress', reason: 'Repeated shell calls' })
    expect(h.co.runtime(r.taskId)?.submitted).toBeUndefined()
  })

  it.each(['abort', 'report'])('holds poll and wait after an early %s until the host job settles', async delivery => {
    const h = harness({ execute: true })
    const r = await start(h, { checks: [{ command: 'python3 -B -m unittest test_calc', parser: 'unittest' }] })
    if (delivery === 'abort') sidekickAbort(h, r, 0, { fixed: false })
    else sidekickRound(h, r.workOrderId, 0, { fixed: false })

    for (const status of ['running', 'unknown'] as const) {
      expect(await h.co.poll(r.taskId, () => status)).toBeUndefined()
      const controller = new AbortController()
      const waiting = h.co.wait(r.taskId, controller.signal, () => status)
      controller.abort()
      expect(JSON.parse(await waiting).reason).toBe('aborted')
      expect(h.runs).toEqual([])
      expect(h.co.runtime(r.taskId)?.awaiting?.jobId).toBe('job-1')
    }

    const waiting = h.co.wait(r.taskId, undefined, () => 'running')
    writeFileSync(join(h.root, 'calc.py'), FIXED)
    const result = await h.co.poll(r.taskId, () => 'settled')
    expect(await waiting).toBe(result)
    expect(JSON.parse(result!).status).toBe(delivery === 'abort' ? 'candidate-review-ready' : 'review-ready')
    expect(h.runs).toHaveLength(1)
  })
})
describe('a Sidekick round that ends without a report', () => {
  it('requires a real snapshot scope before offering a reportless candidate', async () => {
    const h = harness()
    const r = await start(h, { allowedPaths: [] })
    sidekickAbort(h, r, 0)
    expect(await wait(h, r)).toMatchObject({ status: 'needs-decision', reasonCode: 'workflow-incomplete' })
    expect(stateOf(h, r.taskId).activeReviewTicket).toBeUndefined()
    expect(h.runs).toEqual([])
  })

  it('counts failed reportless rounds once each towards takeover', async () => {
    const h = harness()
    const r = await start(h, { checks: [{ command: 'false', parser: 'unittest' }] })
    sidekickAbort(h, r, 0, { fixed: false })
    expect((await wait(h, r)).status).toBe('rework-required')
    expect((await wait(h, r)).status).toBe('rework-required')
    expect(h.co.leadGate(r.taskId).escalation).toBeUndefined()
    h.co.rework({ feedback: 'Use addition' })
    h.co.claimReworkDelivery(r.taskId, 'write')
    h.co.onReworkDelivered(r.taskId, 'write')
    sidekickAbort(h, r, 1, { fixed: false })
    expect((await wait(h, r)).status).toBe('rework-required')
    expect(h.co.leadGate(r.taskId).escalation).toBe('worker-stalled')
  })

  it('audits an implement candidate whose Sidekick aborted on an error-only yield', async () => {
    const h = harness()
    const r = await start(h)
    sidekickAbort(h, r, 0)
    const payload = await wait(h, r)
    // The candidate verified against the real files the Sidekick left; there is no report to sign.
    expect(payload).toMatchObject({ status: 'candidate-review-ready', workerReport: 'missing' })
    expect(payload.workerOutcome).toMatchObject({ outcome: 'aborted', reason: 'The tool call failed' })
    expect(payload.verification.verification).toBe('verified')
    expect(payload.ticketId).toBeTruthy()
    expect(payload.evidenceRef).toBeTruthy()
    // The candidate accept is held to the same verdict contract as a report-backed review.
    expect(payload.requirements).toEqual([{ index: 1, text: 'adding 2 and 3 gives 5' }])
    expect(payload.reviewContract).toMatch(/one verdict per requirement/)
    expect(readFileSync(join(h.root, 'calc.py'), 'utf8')).toBe(FIXED)
    // The aborted round left a termination record, never a worker report.
    expect(readReportFile(h, r.workOrderId, 0)).toBeUndefined()
  })

  it('requires rework when the aborted candidate fails its frozen checks', async () => {
    const h = harness()
    const r = await start(h, { checks: [{ command: 'false', parser: 'unittest' }] })
    sidekickAbort(h, r, 0, { fixed: false })
    const payload = await wait(h, r)
    expect(payload).toMatchObject({ status: 'rework-required', workerReport: 'missing' })
    expect(payload.verification.verification).toBe('partial')
    // Same tool-facing contract: numbered requirements and the evidence ref a review must name.
    expect(payload.requirements).toEqual([{ index: 1, text: 'adding 2 and 3 gives 5' }])
    expect(payload.reviewContract).toMatch(/one verdict per requirement/)
    expect(payload.ticketId).toBeTruthy()
    // The failed candidate carries evidence: a rework decision on it is a correction, not a bare continuation.
    expect(payload.evidenceRef).toBeTruthy()
    const rework = JSON.parse(h.co.review({
      decision: 'rework', reason: 'The acceptance check fails on this candidate; send the failing command back for a fix.',
      finishReason: 'toolUse', candidateEvidenceRef: payload.evidenceRef,
    }))
    expect(rework.decision).toBe('rework')
    const plan = JSON.parse(h.co.rework({ feedback: 'make the frozen check pass on calc.py' }))
    expect(plan).toMatchObject({ feedbackKind: 'rework', reworkRounds: 1 })
  })

  it('keeps needs-decision when nothing can verify the aborted round', async () => {
    const h = harness()
    const r = await start(h, { checks: [] })
    sidekickAbort(h, r, 0)
    const payload = await wait(h, r)
    expect(payload).toMatchObject({ status: 'needs-decision' })
  })

  it('accepts a verified candidate only with the matching candidateEvidenceRef', async () => {
    const h = harness()
    const r = await start(h)
    sidekickAbort(h, r, 0)
    const payload = await wait(h, r)
    expect(payload).toMatchObject({ status: 'candidate-review-ready' })
    // No ref, a foreign ref, and a ref on a normal round are all refused before a review is recorded.
    expect(() => h.co.review({ decision: 'accept', reason: 'Checked the candidate and the passing checks.', finishReason: 'toolUse' }))
      .toThrow(/candidateEvidenceRef/)
    expect(() => h.co.review({ decision: 'accept', reason: 'Checked the candidate and the passing checks.', finishReason: 'toolUse', candidateEvidenceRef: 'sha256:bogus' }))
      .toThrow(/[Ss]tale candidate evidence/)
    const accept = JSON.parse(h.co.review({
      decision: 'accept', reason: 'Candidate diff fixes add and the frozen unittest check passes; no report exists to contradict it.',
      requirements: [{ index: 1, met: true, evidence: 'calc.py returns the sum; python3 -m unittest passes.' }],
      finishReason: 'toolUse', candidateEvidenceRef: payload.evidenceRef,
    }))
    expect(accept).toMatchObject({ decision: 'approve', phase: 'COMPLETED', verification: 'verified' })
    // The Lead's sign-off, not a Sidekick report, is the recorded conclusion.
    const resolution = h.store.readDocument(`lead-resolution:${r.taskId}:${payload.evidenceRef}`)!.value as Record<string, unknown>
    expect(resolution).toMatchObject({ author: 'lead', candidateEvidenceRef: payload.evidenceRef, decision: 'approve' })
    // The synthetic candidate record stays marked as host-authored, not the Sidekick's report.
    expect(h.store.load(r.taskId)!.validatedReport!.author).toBe('host')
  })

  it('replays an identical sign-off retry after completion, across a restart, and refuses a conflict', async () => {
    const events: FusionEvent[] = []
    const log = { events: () => events, append: (event: FusionEvent) => { events.push(event) } }
    const h = harness({ log, execute: true })
    const r = await start(h, { checks: [{ command: 'python3 -B -m unittest test_calc', parser: 'unittest' }] })
    sidekickAbort(h, r, 0)
    const payload = await wait(h, r)
    const args = {
      decision: 'accept' as const, reason: 'Candidate diff fixes add and the frozen unittest check passes; no report exists to contradict it.',
      requirements: [{ index: 1, met: true, evidence: 'calc.py returns the sum; python3 -m unittest passes.' }],
      finishReason: 'toolUse', candidateEvidenceRef: payload.evidenceRef,
    }
    const first = JSON.parse(h.co.review(args))
    expect(first.phase).toBe('COMPLETED')
    const seqAtCompletion = h.store.load(r.taskId)!.seq

    // The identical retry on the same coordinator replays the stored result; no second completion.
    expect(JSON.parse(h.co.review(args))).toEqual(first)
    expect(h.store.load(r.taskId)!.seq).toBe(seqAtCompletion)

    // A restarted coordinator over the same store replays it too: one completion event, same payload.
    const restarted = new FusionCoordinator({
      store: new SessionFusionStore(h.dir, log), dir: h.dir, exec: () => Promise.reject(new Error('replay must not run checks')), parent: SessionId('parent-1'), root: h.root, settleGraceMs: 60,
      routes: { lead: { provider: 'p', model: 'lead' }, sidekick: { provider: 'p', model: 'sidekick' } },
    })
    expect(JSON.parse(restarted.review(args))).toEqual(first)
    expect(h.store.load(r.taskId)!.seq).toBe(seqAtCompletion)

    // The same evidence with a different decision is a conflict, not a new conclusion.
    expect(() => restarted.review({ ...args, decision: 'rework' })).toThrow(/conflicting sign-off/)
    expect(() => restarted.review({ ...args, reason: 'Different conclusion about the same evidence.' })).toThrow(/conflicting sign-off/)
    expect(() => restarted.review({ ...args, requirements: [] })).toThrow(/conflicting sign-off/)
    expect(events.filter(event => event.type === 'task/completed')).toHaveLength(1)
    expect(h.runs).toHaveLength(1)
  })

  it('re-audits a candidate that changed after validation instead of reusing the verdict', async () => {
    const h = harness()
    const r = await start(h)
    sidekickAbort(h, r, 0)
    const first = await wait(h, r)
    expect(first).toMatchObject({ status: 'candidate-review-ready' })
    // The workspace moved under the verdict: the candidate the Lead would sign no longer exists,
    // so the next wait audits the new snapshot rather than replaying the stored one.
    writeFileSync(join(h.root, 'calc.py'), 'def add(a, b):\n    return a - b\n')
    const next = await wait(h, r)
    expect(next.status).toBe('candidate-review-ready')
    expect(next.evidenceRef).not.toBe(first.evidenceRef)
    expect(next.ticketId).not.toBe(first.ticketId)
  })
})

const readReportFile = (h: Harness, workOrderId: string, revision: number) => {
  const path = join(h.dir, 'reports', `${encodeURIComponent(workOrderId)}-${revision}.json`)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined
}

describe('one acceptance batch per candidate', () => {
  it('runs each frozen command once across concurrent and repeated waits', async () => {
    const h = harness()
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    // Two waits for the same settling round: one validation, one command execution.
    const [first, second] = await Promise.all([wait(h, r), wait(h, r)])
    expect(first.status).toBe('review-ready')
    expect(second).toEqual(first)
    expect(h.runs).toHaveLength(1)
    // A later wait returns the persisted verdict without running anything again.
    expect(await wait(h, r)).toEqual(first)
    expect(h.runs).toHaveLength(1)
  })
})

describe('a Sidekick round in flight', () => {
  it('counts from the task call that starts it until its checks are stored', async () => {
    const h = harness()
    expect(h.co.roundInFlight(TaskId('no-such-task'))).toBe(false)
    const claimed: boolean[] = []
    const r = await start(h, { dispatched: taskId => { claimed.push(h.co.roundInFlight(taskId)) } })
    expect(claimed).toEqual([true])
    expect(h.co.roundInFlight(r.taskId)).toBe(true)
    sidekickRound(h, r.workOrderId, 0)
    await wait(h, r)
    expect(h.co.roundInFlight(r.taskId)).toBe(false)
  })
})

describe.runIf(process.platform === 'linux' && bwrapAvailable())('plain acceptance commands run confined', () => {
  it('runs a plain npx vitest run with the vite caches in task scratch', () => {
    const root = realpathSync(process.cwd())
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-plain-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const command = confinedCommand({
      root, allowedPaths: [], scratch, overlays: writableOverlays(root, scratch, 'probe', []),
    }, `cd ${shellQuote(root)} && npx vitest run tests/activity.spec.ts`)
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: 120_000 })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  }, 150_000)

  it('gives the Sidekick shell the same vite cache stand-ins', () => {
    const root = realpathSync(process.cwd())
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-sidekick-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const command = sidekickCommand({ root, allowedPaths: ['src'], scratch }, 'shell-probe',
      `cd ${shellQuote(root)} && npx vitest run tests/activity.spec.ts`)
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: 120_000 })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  }, 150_000)

  // The root is the project's parent, as it is when a work order reaches this repository from a session opened elsewhere.
  const above = realpathSync(join(process.cwd(), '..'))
  const project = basename(realpathSync(process.cwd()))
  const projectCommand = `cd ${shellQuote(join(above, project))} && npx vitest run tests/activity.spec.ts`

  it('finds the vite caches of a project below the root', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-below-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const command = confinedCommand({
      root: above, allowedPaths: [`${project}/src`], scratch, overlays: writableOverlays(above, scratch, 'probe', [`${project}/src`]),
    }, projectCommand)
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: 120_000 })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  }, 150_000)

  it('keeps the stand-ins writable when the allowed path is the project itself, node_modules included', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-whole-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const command = sidekickCommand({ root: above, allowedPaths: [project], scratch }, 'shell-probe', projectCommand)
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: 120_000 })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  }, 150_000)

  it('prepares the stand-ins for a project that has not run vite yet', () => {
    const root = mkdtempSync(join(tmpdir(), 'fusion-fresh-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const project = join(root, 'proj')
    mkdirSync(join(project, 'node_modules'), { recursive: true })
    mkdirSync(join(project, 'src'))
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-fresh-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const command = sidekickCommand({ root, allowedPaths: ['proj/src'], scratch }, 'fresh-probe',
      `cd ${shellQuote(project)} && mkdir node_modules/.vite-temp/probe && touch node_modules/.vite/probe`)
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    // The writes stayed in the stand-ins: the project keeps empty cache directories.
    expect(readdirSync(join(project, 'node_modules/.vite-temp'))).toEqual([])
    expect(readdirSync(join(project, 'node_modules/.vite'))).toEqual([])
  })
})

describe('Fusion coordinator', () => {
  it('runs delegate → Sidekick → validation → review accept → completed', async () => {
    const h = harness()
    const r = await start(h)
    expect(stateOf(h, r.taskId)).toMatchObject({ phase: 'WORKER_RUNNING', intent: 'DELEGATE', acceptedChild: 'Kid-1' })
    sidekickRound(h, r.workOrderId, 0)

    expect(JSON.parse(h.co.readState(r.taskId)).text).toContain('"phase":"WORKER_RUNNING"')
    const payload = await wait(h, r)
    expect(payload.status).toBe('review-ready')
    expect(payload.verification).toEqual({ verification: 'verified', reasons: [] })
    expect(payload.changedPaths).toEqual(['calc.py'])
    expect(payload.requirements).toEqual([{ index: 1, text: 'adding 2 and 3 gives 5' }])
    expect(payload.ignoredPathChanges).toEqual([])
    expect(payload.ticketId).toEqual(expect.any(String))
    expect(h.store.outbox(r.taskId).map(row => row.state)).toEqual(['result-recorded', 'prepared'])
    expect(stateOf(h, r.taskId).phase).toBe('REVIEWING')
    expect(stateOf(h, r.taskId).verification).toBe('unverified')

    const result = JSON.parse(h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' }))
    expect(result).toMatchObject({ decision: 'approve', phase: 'COMPLETED', verification: 'verified' })
    expect(h.store.outbox(r.taskId).map(row => row.state)).toEqual(['result-recorded', 'acknowledged'])
    // A finished task is closed to every later write.
    expect(() => h.co.rework({ feedback: 'one more thing' })).toThrow(/No Fusion task is open/)
  })

  it('stays blocked while the Sidekick runs and returns on user input with the recorded calls', async () => {
    const h = harness()
    const r = await start(h)
    appendActivity(h.dir, r.workOrderId, { number: 1, at: '2026-01-01T12:00:00.000Z', id: 'c1', tool: 'bash', summary: 'pnpm typecheck' })
    appendActivity(h.dir, r.workOrderId, { id: 'c1', ok: true, durationMs: 3200 })
    const waiting = h.co.wait(r.taskId, undefined, () => 'running')
    const raced = await Promise.race([
      waiting.then(() => 'settled'),
      new Promise(resolve => setTimeout(() => resolve('pending'), 50)),
    ])
    expect(raced).toBe('pending')
    h.co.noteInput()
    const payload = JSON.parse(await waiting)
    expect(payload).toMatchObject({ status: 'interrupted', reason: 'user-input', childId: 'Kid-1' })
    expect(payload.activity).toEqual([{ tool: 'bash', summary: 'pnpm typecheck', state: 'ok', durationMs: 3200 }])
    expect(payload.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(payload.next).toContain('handle their message first')
  })

  it('returns at once when the user submitted input before the wait was called, and once only', async () => {
    const h = harness()
    const r = await start(h)
    h.co.noteInput()
    expect(JSON.parse(await h.co.wait(r.taskId, undefined, () => 'running'))).toMatchObject({ status: 'interrupted', reason: 'user-input' })
    // The same submission must not release the wait that follows, or the Lead would spin.
    const controller = new AbortController()
    const again = h.co.wait(r.taskId, controller.signal, () => 'running')
    const raced = await Promise.race([again.then(() => 'settled'), new Promise(resolve => setTimeout(() => resolve('pending'), 50))])
    expect(raced).toBe('pending')
    controller.abort()
    expect(JSON.parse(await again)).toMatchObject({ reason: 'aborted' })
  })

  it('blocks again once the submitted input reached the Lead', async () => {
    const h = harness()
    const r = await start(h)
    h.co.noteInput()
    h.co.inputDelivered()
    const controller = new AbortController()
    const waiting = h.co.wait(r.taskId, controller.signal, () => 'running')
    const raced = await Promise.race([waiting.then(() => 'settled'), new Promise(resolve => setTimeout(() => resolve('pending'), 50))])
    expect(raced).toBe('pending')
    controller.abort()
    await waiting
  })

  it('returns an interrupted reply when the call is aborted', async () => {
    const h = harness()
    const r = await start(h)
    const controller = new AbortController()
    const waiting = h.co.wait(r.taskId, controller.signal, () => 'running')
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.abort()
    expect(JSON.parse(await waiting)).toMatchObject({ status: 'interrupted', reason: 'aborted' })
  })

  it('returns the validated payload when the round settles', async () => {
    const h = harness()
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    expect(JSON.parse(await h.co.wait(r.taskId, undefined, () => 'settled')).status).toBe('review-ready')
  })

  it('refuses an accept that lacks a requirement verdict, a passing check or a clean report', async () => {
    const h = harness()
    const r = await start(h)
    expect(() => h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).toThrow(/call fusion_wait/)
    sidekickRound(h, r.workOrderId, 0)
    await wait(h, r)
    expect(() => h.co.review({ decision: 'accept', reason: 'placeholder', finishReason: 'toolUse' })).toThrow(/stub|Record what you checked/)
    expect(() => h.co.review({ decision: 'accept', reason: REASON, finishReason: 'toolUse' })).toThrow(/1: no verdict/)
    expect(() => h.co.review({ decision: 'accept', reason: REASON, requirements: [{ index: 1, met: true, evidence: 'x' }], finishReason: 'toolUse' })).toThrow(/evidence must name/)
    expect(() => h.co.review({ decision: 'accept', reason: REASON, requirements: [{ index: 1, met: false, evidence: 'calc.py:1 is wrong' }], finishReason: 'toolUse' })).toThrow(/marked not met/)
    expect(JSON.parse(h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).phase).toBe('COMPLETED')

    // A truncated review is no review: it fails closed and waits for the user.
    const other = harness()
    const second = await start(other)
    sidekickRound(other, second.workOrderId, 0)
    await wait(other, second)
    const cut = JSON.parse(other.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'length' }))
    expect(cut).toMatchObject({ decision: 'REVIEW_INCOMPLETE', phase: 'NEEDS_DECISION' })
    expect(cut.reasons.join(' ')).toContain('finish_reason=length')
    expect(stateOf(other, second.taskId).verification).toBe('unverified')
  })

  it('never accepts while a frozen check fails, and reworks the same Sidekick', async () => {
    const h = harness()
    h.outcomes.true = FAIL
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    const payload = await wait(h, r)
    expect(payload.status).toBe('review-ready')
    expect(payload.verification.verification).toBe('partial')
    expect(payload.failedChecks[0]).toMatchObject({ check: 'check-1', exitCode: 1 })
    expect(payload.failedChecks[0].stdout).toContain('FAIL: test_add')
    expect(() => h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).toThrow(/Acceptance checks do not prove completion/)

    const rework = JSON.parse(h.co.rework({ feedback: 'add subtracts; it must return a + b.' }))
    expect(rework).toMatchObject({ status: 'rework', feedbackKind: 'rework', briefRevision: 1, reworkRounds: 1, write: { path: 'agent://Kid-1', content: 'fusion-rework:1' } })
    expect(h.co.leadGate(r.taskId).takeover).toBe(false)
    // The rework is frozen until the Lead sends exactly the returned token.
    await expect(h.co.wait(r.taskId, undefined, () => 'settled', false)).rejects.toThrow(/rework has not been sent/)
    // A wait issued in the same tool batch as the write waits for the write's result instead of failing.
    const racing = h.co.wait(r.taskId, undefined, () => 'settled')
    expect(h.co.claimReworkDelivery(r.taskId, 'call-2')).toBeUndefined()
    h.co.onReworkDelivered(r.taskId, 'call-2')
    sidekickRound(h, r.workOrderId, 1)
    expect(JSON.parse(await racing).status).toBe('review-ready')
    h.outcomes.true = FAIL
    h.co.review({ decision: 'rework', reason: 'The acceptance check still fails on this candidate, so the work is not done.', finishReason: 'toolUse' })
    JSON.parse(h.co.rework({ feedback: 'still subtracting in one branch' }))
    expect(h.co.claimReworkDelivery(r.taskId, 'call-2')).toBeUndefined()
    h.co.onReworkDelivered(r.taskId, 'call-2')
    expect(stateOf(h, r.taskId)).toMatchObject({ phase: 'WORKER_RUNNING', acceptedChild: 'Kid-1' })

    h.outcomes.true = PASS
    sidekickRound(h, r.workOrderId, 2)
    const second = await wait(h, r)
    expect(second.status).toBe('review-ready')
    expect(second.verification.verification).toBe('verified')
    expect(JSON.parse(h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).phase).toBe('COMPLETED')
  })

  it('reports a bash write outside allowedPaths and accepts it once the Lead widens the scope', async () => {
    const h = harness()
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    writeFileSync(join(h.root, 'outside/notes.txt'), 'changed by bash\n')
    mkdirSync(join(h.root, 'build'))
    writeFileSync(join(h.root, 'build/out.txt'), 'artifact\n')
    const payload = await wait(h, r)
    expect(payload).toMatchObject({ status: 'rework-required', paths: ['outside/notes.txt'], ignoredPathChanges: ['build/out.txt'] })
    expect(stateOf(h, r.taskId).phase).toBe('WORKER_RUNNING')
    expect(() => h.co.review({ decision: 'accept', reason: REASON, finishReason: 'toolUse' })).toThrow(/call fusion_wait/)

    // The bytes under the added path already differ from the base, so they cannot be recorded for a diff.
    expect(() => h.co.rework({ feedback: 'restore notes.txt', addAllowedPaths: ['outside'] })).toThrow(/already differ from the delegation base/)
    writeFileSync(join(h.root, 'outside/notes.txt'), 'keep\n')
    const rework = JSON.parse(h.co.rework({ feedback: 'Change notes.txt as discussed.', addAllowedPaths: ['outside'] }))
    expect(rework.status).toBe('rework')
    expect(h.store.load(r.taskId)!.currentWorkOrder!.allowedPaths).toEqual(['calc.py', 'outside'])
    expect(h.co.claimReworkDelivery(r.taskId, 'call-2')).toBeUndefined()
    h.co.onReworkDelivered(r.taskId, 'call-2')
    writeFileSync(join(h.root, 'outside/notes.txt'), 'changed by bash\n')
    sidekickRound(h, r.workOrderId, 1)
    const second = await wait(h, r)
    expect(second.status).toBe('review-ready')
    expect(second.changedPaths).toEqual(['build/out.txt', 'calc.py', 'outside/notes.txt'])
    expect(second.ignoredPathChanges).toEqual(['build/out.txt'])
  })

  it('treats a command the host cannot run as a check definition problem, not a code defect', async () => {
    const h = harness()
    await expect(start(h, { checks: [{ command: 'fusion-missing-program-xyz', parser: 'unittest' }] })).rejects.toThrow(/cannot find: fusion-missing-program-xyz/)
    h.outcomes['sh true'] = { stderr: 'bash: line 1: nope: command not found', exitCode: 127 }
    const r = await start(h, { checks: [{ command: 'sh true', parser: 'unittest' }] })
    sidekickRound(h, r.workOrderId, 0)
    const payload = await wait(h, r)
    expect(payload.checkDefinitionProblem.checks).toEqual(['check-1'])
  })

  it('blocks a Lead write through any path until the runtime unlocks a takeover', async () => {
    const h = harness()
    h.outcomes.true = FAIL
    const r = await start(h)
    await expect(h.co.takeover({ reason: 'I will fix it myself', stopChild: async () => {} })).rejects.toThrow(/FUSION_LEAD_READ_ONLY/)
    sidekickRound(h, r.workOrderId, 0)
    await wait(h, r)
    await expect(h.co.takeover({ reason: 'I will fix it myself', stopChild: async () => {} })).rejects.toThrow(/FUSION_LEAD_READ_ONLY/)

    // Two rework rounds with the checks still failing unlock it.
    const why = 'The acceptance check still fails on this candidate, so the work is not done.'
    for (const revision of [0, 1]) {
      sidekickRound(h, r.workOrderId, revision)
      expect((await wait(h, r)).verification.verification).toBe('partial')
      h.co.review({ decision: 'rework', reason: why, finishReason: 'toolUse' })
      h.co.rework({ feedback: `correction ${revision}` })
      expect(h.co.claimReworkDelivery(r.taskId, `call-${revision + 2}`)).toBeUndefined()
      h.co.onReworkDelivered(r.taskId, `call-${revision + 2}`)
    }
    sidekickRound(h, r.workOrderId, 2, { fixed: false })
    expect((await wait(h, r)).verification.verification).toBe('partial')
    h.co.review({ decision: 'rework', reason: why, finishReason: 'toolUse' })
    expect(stateOf(h, r.taskId).reviewResult?.decision).toBe('rework')
    await expect(h.co.submitResult({ summary: 'mine', status: 'completed', unresolved: [] })).rejects.toThrow(/requires takeover/)
    const lease = await h.co.takeover({ reason: 'Two rework rounds left the check failing.', stopChild: async () => {} })
    expect(lease).toContain('checks-still-failing')
    expect(h.co.leadGate(r.taskId)).toMatchObject({ takeover: true, allowedPaths: ['calc.py'], escalation: 'checks-still-failing' })
    await expect(h.co.wait(r.taskId, undefined, () => 'settled')).rejects.toThrow(/takeover must submit/)

    // The Lead's correction goes through the same frozen checks; afterwards it is read-only again.
    h.outcomes.true = PASS
    writeFileSync(join(h.root, 'calc.py'), FIXED)
    const payload = JSON.parse(await h.co.submitResult({ summary: 'Lead corrected add.', status: 'completed', unresolved: [] }))
    expect(payload.status).toBe('review-ready')
    expect(h.co.leadGate(r.taskId).takeover).toBe(false)
    // The validated record credits the Lead's submission, not a Sidekick report.
    expect(h.store.load(r.taskId)!.validatedReport!.author).toBe('lead')
    expect(JSON.parse(h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).phase).toBe('COMPLETED')
  })

  it("takes a quote under four characters only when it is the user's whole message", async () => {
    const whole = harness()
    whole.co.ensureTask({ prompt: '做啊', boundaryEntryId: 'u0' })
    await whole.co.delegate({ mode: 'implement', goal: 'g', brief: 'b', allowedPaths: ['calc.py'], requirements: ['做啊'], userTexts: ['做啊'], root: whole.root })
    expect(whole.co.openTask()?.currentWorkOrder?.constraints.map(item => item.text)).toContain('做啊')

    // The same two characters as an excerpt of a longer message say too little of what the user asked for.
    const excerpt = harness()
    excerpt.co.ensureTask({ prompt: '做啊，把步骤显示在会话里', boundaryEntryId: 'u0' })
    await expect(excerpt.co.delegate({ mode: 'implement', goal: 'g', brief: 'b', allowedPaths: ['calc.py'], requirements: ['做啊'],
      userTexts: ['做啊，把步骤显示在会话里'], root: excerpt.root })).rejects.toThrow(/whole message/)

    // The Lead's own wording is still refused, whatever its length.
    const paraphrased = harness()
    paraphrased.co.ensureTask({ prompt: USER, boundaryEntryId: 'u0' })
    await expect(paraphrased.co.delegate({ mode: 'implement', goal: 'g', brief: 'b', allowedPaths: ['calc.py'], requirements: ['make the add function work'],
      userTexts: [USER], root: paraphrased.root })).rejects.toThrow(/not found verbatim/)
  })

  it('dispatches a frozen work order only once', async () => {
    const h = harness()
    const task = h.co.ensureTask({ prompt: USER, boundaryEntryId: 'u0' })
    await h.co.delegate({ mode: 'implement', goal: 'g', brief: 'b', allowedPaths: ['calc.py'], requirements: ['adding 2 and 3 gives 5'], userTexts: [USER], root: h.root })
    expect(h.co.leadGate(task.taskId).takeover).toBe(false)
    expect(h.co.claimDispatch(task.taskId, 'call-a'), 'the first task call claims the dispatch').toBeUndefined()
    expect(h.co.claimDispatch(task.taskId, 'call-b'), 'a second task call would start a second Sidekick').toMatch(/already being dispatched/)
    // A dispatch the host refused leaves nothing running: the claim is released and the same call can be retried.
    expect(h.co.onTaskResult(task.taskId, { toolCallId: 'call-a', isError: true, details: {}, text: 'Missing context' })).toMatch(/Call task again .*Missing context/)
    expect(stateOf(h, task.taskId).phase).toBe('PLANNING')
    expect(h.co.claimDispatch(task.taskId, 'call-c')).toBeUndefined()
    expect(() => h.co.rework({ feedback: 'go on' })).toThrow(/No Sidekick has been started/)
  })

  it('unlocks takeover when the Sidekick repeatedly ends without a report, and restarts a missing Sidekick', async () => {
    const h = harness()
    // No frozen checks: an unreported round has nothing to audit, so it stays WORKFLOW_INCOMPLETE.
    const r = await start(h, { checks: [] })
    // The Sidekick ended before its report was persisted.
    expect(await h.co.poll(r.taskId, () => 'running'), 'still running').toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 20))
    const first = JSON.parse((await h.co.poll(r.taskId, () => 'settled'))!)
    expect(first).toMatchObject({ status: 'needs-decision', reasonCode: 'workflow-incomplete' })
    expect(stateOf(h, r.taskId).phase).toBe('WORKER_RUNNING')

    const rework = JSON.parse(h.co.rework({ feedback: 'You ended without a report: finish the change and report.' }))
    // No report and nothing audited yet: still a continuation, not a correction.
    expect(rework.feedbackKind).toBe('continuation')
    // The Sidekick is gone (omp restarted or recycled it): the write is refused by the host.
    expect(h.co.claimReworkDelivery(r.taskId, 'write-1')).toBeUndefined()
    expect(h.co.onReworkDeliveryFailed(r.taskId, 'write-1')).toContain('no longer resident')
    const restart = JSON.parse(h.co.rework({ feedback: 'You ended without a report: finish the change and report.' }))
    expect(restart).toMatchObject({ status: 'dispatch', task: { agent: 'fusion-sidekick', task: 'rework:2' } })
    const brief = h.store.readDocument(`runtime:${r.taskId}`)!.value as { pendingDispatch: { brief: string } }
    expect(brief.pendingDispatch.brief.split('\n')[0]).toContain('"briefRevision":2')
    expect(brief.pendingDispatch.brief).toContain('Make add return the sum of its arguments.')
    expect(brief.pendingDispatch.brief).toContain('You ended without a report: finish the change and report.')
    expect(h.co.claimDispatch(r.taskId, 'call-9')).toBeUndefined()
    h.co.onTaskResult(r.taskId, { toolCallId: 'call-9', isError: false, details: { progress: [{ id: 'Kid-2' }] }, text: '' })
    expect(stateOf(h, r.taskId).acceptedChild).toBe('Kid-2')

    const second = JSON.parse(await h.co.wait(r.taskId, undefined, () => 'settled'))
    expect(second.reasonCode).toBe('workflow-incomplete')
    expect(() => h.co.rework({ feedback: 'again' })).not.toThrow()
    const lease = await h.co.takeover({ reason: 'The Sidekick twice ended without a report.', stopChild: async () => {} })
    expect(lease).toContain('worker-stalled')
  })

  it('reads evidence by artifact and receipt id and pages long state', async () => {
    const h = harness()
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    const payload = await wait(h, r)
    const page = (id: string, offset = 0, limit = 24_000) => JSON.parse(h.co.readEvidence(r.taskId, id, offset, limit))
    expect(page(payload.report.changeManifest.id).text).toContain('"changes":["calc.py"]')
    expect(page(payload.report.coverage[0].evidenceIds[0]).text).toContain('"receipt"')
    const state = JSON.parse(h.co.readState(r.taskId, 0, 200))
    expect(state.truncated).toBe(true)
    expect(JSON.parse(h.co.readState(r.taskId, state.nextOffset)).offset).toBe(state.nextOffset)
    expect(() => h.co.readEvidence(r.taskId, 'not-an-id')).toThrow(/Unknown evidence id/)
    expect(() => h.co.readEvidence(r.taskId, payload.report.changeManifest.id, 0, 1)).toThrow(/2 to 24000/)
  })

  it('enforces the turn-stopping rules once per milestone, then records the failure', async () => {
    const h = harness()
    const r = await start(h)
    const stop = { userTexts: [USER], assistantText: 'I will inspect the code and delegate the fix.' }
    // A frozen work order that was never dispatched may not be abandoned.
    const fresh = harness()
    const task = fresh.co.ensureTask({ prompt: USER, boundaryEntryId: 'u0' })
    await fresh.co.delegate({ mode: 'implement', goal: 'g', brief: 'b', allowedPaths: ['calc.py'], requirements: ['adding 2 and 3 gives 5'], userTexts: [USER], root: fresh.root })
    expect(fresh.co.onSessionStop(stop)).toMatch(/Sidekick was not started/)

    expect(h.co.onSessionStop(stop), 'the Sidekick is still running').toMatch(/fusion_wait/)
    sidekickRound(h, r.workOrderId, 0)
    await wait(h, r)
    expect(h.co.onSessionStop(stop)).toMatch(/fusion_review_result/)
    expect(h.co.onSessionStop(stop), 'the same milestone is not enforced twice').toBeUndefined()
    expect(stateOf(h, r.taskId)).toMatchObject({ phase: 'FAILED', control: { mode: 'failed' } })

    // A review that asks for a correction must be followed by the rework.
    const other = harness()
    const second = await start(other)
    sidekickRound(other, second.workOrderId, 0)
    await wait(other, second)
    other.co.review({ decision: 'rework', reason: 'The summary claims a fix but the test still names the old behaviour.', finishReason: 'toolUse' })
    expect(other.co.onSessionStop(stop)).toMatch(/fusion_rework/)
    const plan = JSON.parse(other.co.rework({ feedback: 'Fix the named behaviour.' }))
    expect(other.co.onSessionStop(stop), 'a frozen rework counts as a new milestone').toMatch(/rework has not been sent/)
  })

  it('closes a direct answer as unverified and blocks a turn that leaves requested work open', async () => {
    const h = harness()
    const task = h.co.ensureTask({ prompt: 'What does the add function do?', boundaryEntryId: 'u0' })
    expect(h.co.userTextsFor(task.taskId, [{ id: 'u1', text: 'What does the add function do?' }], id => (id === 'u1' ? 1 : 0))).toEqual(['What does the add function do?'])
    h.co.onTurnEnd({ userTexts: ['What does the add function do?'], assistantText: 'It returns the sum of a and b.' })
    expect(stateOf(h, task.taskId)).toMatchObject({ phase: 'COMPLETED', intent: 'DIRECT', verification: 'unverified' })

    const blocked = h.co.ensureTask({ prompt: USER, boundaryEntryId: 'u1' })
    expect(h.co.userTextsFor(blocked.taskId, [{ id: 'u1', text: 'What does the add function do?' }, { id: 'u2', text: USER }], id => (id === 'u1' ? 0 : id === 'u2' ? 2 : 1)))
      .toEqual([USER])
    h.co.onTurnEnd({ userTexts: [USER], assistantText: 'Let me inspect calc.py and fix it.' })
    expect(stateOf(h, blocked.taskId).phase).not.toBe('COMPLETED')
    expect(h.co.onSessionStop({ userTexts: [USER], assistantText: 'Let me inspect calc.py and fix it.' })).toMatch(/no work order was frozen/)
    expect(h.co.onSessionStop({ userTexts: [USER], assistantText: 'The change is already on disk: add returns a + b.' })).toBeUndefined()
    expect(stateOf(h, blocked.taskId).phase).toBe('FAILED')

    // "继续" continues the previous request instead of starting a new one.
    const resumed = h.co.ensureTask({ prompt: '继续', boundaryEntryId: 'u2' })
    expect(h.co.userTextsFor(resumed.taskId, [{ id: 'u2', text: USER }, { id: 'u3', text: '继续' }], id => (id === 'u2' ? 2 : id === 'u3' ? 3 : 0))).toEqual([USER, '继续'])
    expect(() => h.co.finishDirect(h.root)).toThrow(/delegated work/)
    // The carried request still asks for a change, so a turn that only talks about it is blocked.
    expect(h.co.onSessionStop({ userTexts: [USER, '继续'], assistantText: 'add returns a + b already.' })).toMatch(/no work order was frozen/)
  })

  it('delegates a new request even while an earlier work order is still open', async () => {
    const h = harness()
    const first = await start(h)
    // Devin shape: a new request is not forced through fusion_rework on the old task.
    const result = JSON.parse(await h.co.delegate({
      mode: 'implement', goal: 'Create an unrelated file', brief: 'Create other.txt.', allowedPaths: ['other.txt'],
      requirements: ['Create other.txt'], userTexts: ['Create other.txt'], root: h.root,
    }))
    expect(result.status).toBe('dispatch')
    expect(result.taskId).not.toBe(first.taskId)
    expect(result.task.task).toBe(result.workOrderId)
  })

  it('strict mode: a request carries its next work order after the previous one is accepted', async () => {
    const h = harness()
    const users = [{ id: 'u0', text: 'An earlier request.' }, { id: 'u1', text: 'Fix the `add` function in calc.py so adding 2 and 3 gives 5, then delete notes.txt once that is accepted.' }]
    const position = (id: string): number | undefined => (id === 'u0' ? 0 : id === 'u1' ? 1 : undefined)
    const textsOf = (taskId: TaskId): string[] => h.co.userTextsFor(taskId, users, position)
    const first = h.co.ensureTask({ prompt: users[1]!.text, boundaryEntryId: 'u0' })
    const out = JSON.parse(await h.co.delegate({
      mode: 'implement', goal: 'Fix add', brief: 'Make add return the sum of its arguments.', allowedPaths: ['calc.py'],
      checks: [{ command: 'true', parser: 'unittest' }], requirements: ['adding 2 and 3 gives 5'], userTexts: textsOf(first.taskId), root: h.root,
    })) as { workOrderId: string }
    expect(h.co.claimDispatch(first.taskId, 'call-1')).toBeUndefined()
    h.co.onTaskResult(first.taskId, { toolCallId: 'call-1', isError: false, details: { async: { jobId: 'job-1' }, progress: [{ id: 'Kid-1' }] }, text: '' })
    sidekickRound(h, out.workOrderId, 0)
    expect((await wait(h, { taskId: first.taskId, workOrderId: out.workOrderId })).status).toBe('review-ready')
    expect(h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).toContain('"phase":"COMPLETED"')
    expect(h.co.openTask()).toBeUndefined()

    // The same request continues as a new task that keeps the request's boundary.
    const next = h.co.ensureTask({ prompt: users[1]!.text, continueFrom: first.taskId })
    expect(next.taskId).not.toBe(first.taskId)
    expect(h.store.readDocument(`task-index:${next.taskId}`)?.value).toMatchObject({ afterEntryId: 'u0', continuesTaskId: first.taskId })
    expect(textsOf(next.taskId)).toEqual(textsOf(first.taskId))
    const second = JSON.parse(await h.co.delegate({
      mode: 'implement', goal: 'Delete notes', brief: 'Delete outside/notes.txt.', allowedPaths: ['outside/notes.txt'],
      checks: [{ command: 'true', parser: 'unittest' }], requirements: ['delete notes.txt'], userTexts: textsOf(next.taskId), root: h.root,
    }))
    expect(second.status).toBe('dispatch')
    expect(h.co.openTask()?.taskId).toBe(next.taskId)
  })

  it('records the workflow in the order policy, so strict and direct orders do not share a digest', async () => {
    const h = harness()
    const freeze = async (workflow: 'direct' | 'strict') => {
      const result = JSON.parse(await h.co.delegate({
        mode: 'implement', goal: `Goal of the ${workflow} order`, brief: `Brief of the ${workflow} order.`, direct: true,
        requirements: [], userTexts: ['Do the work.'], root: h.root, workflow,
      })) as { taskId: TaskId }
      const policy = h.store.load(result.taskId)?.currentWorkOrder?.policy
      return { workflow: policy?.workflow, digest: digestOf(policy) }
    }
    const direct = await freeze('direct')
    const strict = await freeze('strict')
    expect(direct.workflow).toBe('direct')
    expect(strict.workflow).toBe('strict')
    expect(strict.digest).not.toBe(direct.digest)
  })

  it('accepts a Lead-authored direct brief without frozen user requirements', async () => {
    const h = harness()
    const brief = `Implement the requested change with the Lead's own brief. ${'Detail the contract, the allowed paths and the verification steps. '.repeat(12)}`
    expect(brief.length).toBeGreaterThan(600)
    const result = JSON.parse(await h.co.delegate({
      mode: 'implement', goal: 'Direct dispatch', brief, direct: true,
      requirements: [], userTexts: [brief], root: h.root,
    }))
    expect(result.status).toBe('dispatch')
    expect(h.co.runtime(result.taskId)?.pendingDispatch?.brief).toContain(brief)
  })

  it('opens the request that interrupted a running work order as the next task after the accept', async () => {
    const h = harness()
    const first = await start(h)
    h.co.noteInput()
    expect(JSON.parse(await h.co.wait(first.taskId, undefined, () => 'running'))).toMatchObject({ status: 'interrupted', reason: 'user-input' })

    // A bare continuation still addresses the running order; an independent prompt does not join it.
    expect(h.co.ensureTask({ prompt: '继续', boundaryEntryId: 'u1' }).taskId).toBe(first.taskId)
    // The queued prompt reaches before_agent_start while the frozen order is still open.
    const next = h.co.ensureTask({ prompt: '换回原生图标', boundaryEntryId: 'u1' })
    expect(next.taskId).not.toBe(first.taskId)
    expect(h.co.openTask()?.taskId).toBe(first.taskId)

    // Steering sent to the same Sidekick consumes the queued request; it must not reopen after the accept.
    h.co.rework({ feedback: 'Apply the icon correction in this work order.', followUps: [next.taskId] })
    expect(h.co.claimReworkDelivery(first.taskId, 'call-rework')).toBeUndefined()
    h.co.onReworkDelivered(first.taskId, 'call-rework')
    expect(stateOf(h, next.taskId).phase).toBe('CANCELLED')
    expect(h.co.openTask()?.taskId).toBe(first.taskId)

    // A separate request the delivered rework did not select stays queued.
    const later = h.co.ensureTask({ prompt: 'Create second.txt as a separate task', boundaryEntryId: 'u2' })
    expect(later.taskId).not.toBe(first.taskId)
    expect(later.taskId).not.toBe(next.taskId)

    sidekickRound(h, first.workOrderId, 1)
    expect((await wait(h, first)).status).toBe('review-ready')
    h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })
    expect(h.co.openTask()?.taskId).toBe(later.taskId)
    expect(h.co.userTextsFor(later.taskId, [{ id: 'u1', text: USER }, { id: 'u2', text: '换回原生图标' }, { id: 'u3', text: 'Create second.txt as a separate task' }], id => id === 'u1' ? 0 : id === 'u2' ? 2 : 3)).toEqual(['Create second.txt as a separate task'])
    await expect(h.co.delegate({
      mode: 'implement', goal: 'Create second.txt', brief: 'Create second.txt.', allowedPaths: ['calc.py'],
      requirements: ['Create second.txt as a separate task'], userTexts: ['Create second.txt as a separate task'], root: h.root,
    })).resolves.toContain('"status":"dispatch"')
  })

  it('lists follow-ups on interruption and retires only those the delivered rework explicitly handles', async () => {
    const h = harness()
    const first = await start(h)
    const steering = h.co.ensureTask({ prompt: 'Use the native icon in this work order', boundaryEntryId: 'u1' })
    const independent = h.co.ensureTask({ prompt: 'Create second.txt as a separate task', boundaryEntryId: 'u2' })
    h.co.noteInput()
    const interrupted = JSON.parse(await h.co.wait(first.taskId, undefined, () => 'settled'))
    h.co.inputDelivered()
    expect(interrupted).toMatchObject({ status: 'interrupted', reason: 'user-input' })
    expect(interrupted.followUps).toEqual([
      { taskId: steering.taskId, title: 'Use the native icon in this work order' },
      { taskId: independent.taskId, title: 'Create second.txt as a separate task' },
    ])

    // Freezing the feedback must not consume either request yet.
    h.co.rework({ feedback: 'Apply the icon correction in this work order.', followUps: [steering.taskId] } as never)
    expect(stateOf(h, steering.taskId).phase).toBe('PLANNING')
    expect(stateOf(h, independent.taskId).phase).toBe('PLANNING')
    expect(h.co.claimReworkDelivery(first.taskId, 'call-r1')).toBeUndefined()
    h.co.onReworkDelivered(first.taskId, 'call-r1')
    expect(stateOf(h, steering.taskId).phase).toBe('CANCELLED')
    expect(stateOf(h, independent.taskId).phase).toBe('PLANNING')

    // Omitting followUps is deliberately conservative: even a delivered rework consumes nothing.
    h.co.rework({ feedback: 'Continue the frozen order; no queued request is handled here.' })
    expect(h.co.claimReworkDelivery(first.taskId, 'call-r2')).toBeUndefined()
    h.co.onReworkDelivered(first.taskId, 'call-r2')
    expect(stateOf(h, independent.taskId).phase).toBe('PLANNING')
    sidekickRound(h, first.workOrderId, 2)
    expect((await wait(h, first)).status).toBe('review-ready')
    h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })
    expect(h.co.openTask()?.taskId).toBe(independent.taskId)
    expect(h.co.userTextsFor(independent.taskId, [
      { id: 'u1', text: USER },
      { id: 'u2', text: 'Use the native icon in this work order' },
      { id: 'u3', text: 'Create second.txt as a separate task' },
    ], id => id === 'u1' ? 0 : id === 'u2' ? 1 : 2)).toEqual(['Create second.txt as a separate task'])
    await expect(h.co.delegate({
      mode: 'implement', goal: 'Create second.txt', brief: 'Create second.txt.', allowedPaths: ['calc.py'],
      requirements: ['Create second.txt as a separate task'], userTexts: ['Create second.txt as a separate task'], root: h.root,
    })).resolves.toContain('"status":"dispatch"')
  })

  it('keeps selected follow-ups queued on failed delivery and retires them only when a replacement accepts the rework', async () => {
    const h = harness()
    const first = await start(h)
    const steering = h.co.ensureTask({ prompt: 'Use the native icon in this work order', boundaryEntryId: 'u1' })
    const independent = h.co.ensureTask({ prompt: 'Create second.txt as a separate task', boundaryEntryId: 'u2' })
    h.co.rework({ feedback: 'Apply the icon correction in this work order.', followUps: [steering.taskId] } as never)
    expect(h.co.claimReworkDelivery(first.taskId, 'write-1')).toBeUndefined()
    h.co.onReworkDeliveryFailed(first.taskId, 'write-1')
    expect(stateOf(h, steering.taskId).phase).toBe('PLANNING')
    expect(stateOf(h, independent.taskId).phase).toBe('PLANNING')

    const restart = JSON.parse(h.co.rework({ feedback: 'Apply the icon correction in this work order.', followUps: [steering.taskId] } as never))
    expect(restart.status).toBe('dispatch')
    expect(stateOf(h, steering.taskId).phase).toBe('PLANNING')
    // A stale result is ignored both before and after the replacement task call claims the dispatch.
    h.co.onTaskResult(first.taskId, { toolCallId: 'call-r1', isError: false, details: { async: { jobId: 'job-stale' }, progress: [{ id: 'Kid-stale' }] }, text: '' })
    expect(stateOf(h, steering.taskId).phase).toBe('PLANNING')
    expect(h.co.runtime(first.taskId)?.pendingDispatch).toBeDefined()
    expect(h.co.claimDispatch(first.taskId, 'call-r2')).toBeUndefined()
    h.co.onTaskResult(first.taskId, { toolCallId: 'call-r1', isError: false, details: { async: { jobId: 'job-stale' }, progress: [{ id: 'Kid-stale' }] }, text: '' })
    expect(stateOf(h, steering.taskId).phase).toBe('PLANNING')
    expect(h.co.runtime(first.taskId)?.pendingDispatch).toBeDefined()
    h.co.onTaskResult(first.taskId, { toolCallId: 'call-r2', isError: false, details: { async: { jobId: 'job-2' }, progress: [{ id: 'Kid-2' }] }, text: '' })
    expect(stateOf(h, steering.taskId).phase).toBe('CANCELLED')
    expect(stateOf(h, independent.taskId).phase).toBe('PLANNING')
    // The failed delivery was brief revision 1; the replacement carries revision 2.
    sidekickRound(h, first.workOrderId, 2)
    const payload = await wait(h, first)
    expect(payload.status, JSON.stringify(payload)).toBe('review-ready')
    h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })
    expect(h.co.openTask()?.taskId).toBe(independent.taskId)
  })

  it('creates the interrupting request at input time and reuses it when the prompt is delivered', async () => {
    const h = harness()
    const first = await start(h)
    // The input event precedes before_agent_start. The wait must already be able to name the new task.
    h.co.noteInput({ prompt: 'Use the native icon in this work order', boundaryEntryId: 'u1' } as never)
    const interrupted = JSON.parse(await h.co.wait(first.taskId, undefined, () => 'settled'))
    expect(interrupted.followUps).toHaveLength(1)
    const steering = interrupted.followUps[0]
    expect(steering.title).toBe('Use the native icon in this work order')
    const delivered = h.co.ensureTask({ prompt: 'Use the native icon in this work order', boundaryEntryId: 'u1', delivery: true })
    expect(delivered.taskId).toBe(steering.taskId)
    expect(h.co.openTask()?.taskId).toBe(first.taskId)
  })

  it('reuses an interrupting prompt when a wait result changes the branch tail before delivery', async () => {
    const h = harness()
    const first = await start(h)
    h.co.noteInput({ prompt: 'Create second.txt as a separate follow-up', boundaryEntryId: 'wait-start' })
    const queued = h.co.tasks().at(-1)
    const delivered = h.co.ensureTask({ prompt: 'Create second.txt as a separate follow-up', boundaryEntryId: 'wait-result', delivery: true })
    expect(delivered.taskId).toBe(queued?.taskId)
    expect(h.co.tasks().filter(state => state.taskId === delivered.taskId)).toHaveLength(1)
    const users = [
      { id: 'older', text: 'an older unrelated request' },
      { id: 'current', text: 'Create second.txt as a separate follow-up' },
    ]
    expect(h.co.userTextsFor(delivered.taskId, users, id => id === 'older' ? 0 : id === 'wait-result' ? 1 : 2))
      .toEqual(['Create second.txt as a separate follow-up'])
  })

  it('does not merge different prompts that share the first 80 characters, but deduplicates an exact redelivery', async () => {
    const h = harness()
    await start(h)
    const prefix = 'Create the follow-up report with every requirement preserved verbatim: '
    const firstPrompt = `${prefix}${'A'.repeat(100)}`
    const secondPrompt = `${prefix}${'B'.repeat(100)}`
    const first = h.co.ensureTask({ prompt: firstPrompt, boundaryEntryId: 'input-1' })
    const second = h.co.ensureTask({ prompt: secondPrompt, boundaryEntryId: 'input-2' })
    expect(second.taskId).not.toBe(first.taskId)
    expect(h.co.ensureTask({ prompt: secondPrompt, boundaryEntryId: 'delivery-2', delivery: true }).taskId).toBe(second.taskId)
    expect(h.co.tasks().filter(state => state.taskId === second.taskId)).toHaveLength(1)
  })

  it('treats two independent sends of identical text as separate tasks', async () => {
    const h = harness()
    await start(h)
    const prompt = 'Create the same follow-up twice'
    const first = h.co.ensureTask({ prompt, boundaryEntryId: 'input-1', delivery: false })
    const delivered = h.co.ensureTask({ prompt, boundaryEntryId: 'delivery-1', delivery: true })
    expect(delivered.taskId).toBe(first.taskId)
    const second = h.co.ensureTask({ prompt, boundaryEntryId: 'input-2', delivery: false })
    expect(second.taskId).not.toBe(first.taskId)
    expect(h.co.ensureTask({ prompt, boundaryEntryId: 'delivery-2', delivery: true }).taskId).toBe(second.taskId)
  })

  it('ignores a stale repeated delivery instead of consuming the next frozen rework', async () => {
    const h = harness()
    const first = await start(h)
    const steering = h.co.ensureTask({ prompt: 'Use the native icon in this work order', boundaryEntryId: 'u1' })
    const independent = h.co.ensureTask({ prompt: 'Create second.txt as a separate task', boundaryEntryId: 'u2' })
    const claim = (id: string) => (h.co as unknown as { claimReworkDelivery?: (taskId: TaskId, toolCallId: string) => string | undefined }).claimReworkDelivery?.(first.taskId, id)
    h.co.rework({ feedback: 'Apply the icon correction.', followUps: [steering.taskId] } as never)
    expect(claim('write-1')).toBeUndefined()
    h.co.onReworkDelivered(first.taskId, 'write-1')
    expect(stateOf(h, steering.taskId).phase).toBe('CANCELLED')

    h.co.rework({ feedback: 'Now create the independent file too.', followUps: [independent.taskId] } as never)
    expect(claim('write-2')).toBeUndefined()
    // Neither a stale failure nor a stale success may acknowledge write-2.
    h.co.onReworkDeliveryFailed(first.taskId, 'write-1' as never)
    expect(h.co.runtime(first.taskId)?.frozenRework).toBeDefined()
    expect(h.co.onReworkDelivered(first.taskId, 'write-1')).toBe(false)
    expect(stateOf(h, independent.taskId).phase).toBe('PLANNING')
    expect(h.co.runtime(first.taskId)?.frozenRework).toBeDefined()
    expect(h.co.onReworkDelivered(first.taskId, 'write-2')).toBe(true)
    expect(stateOf(h, independent.taskId).phase).toBe('CANCELLED')
  })

  it('reviews the submitted text revision without a workspace snapshot', async () => {
    const h = harness()
    const task = h.co.ensureTask({ prompt: 'Summarize the given excerpt.' })
    const order = JSON.parse(await h.co.delegate({ mode: 'text', goal: 'Summarize', brief: 'Summarize the excerpt.', userTexts: ['Summarize the given excerpt.'], root: h.root }))
    h.co.claimDispatch(task.taskId, 'start')
    h.co.onTaskResult(task.taskId, { toolCallId: 'start', isError: false, details: { progress: [{ id: 'Writer' }] }, text: '' })
    writeReport(h.dir, order.workOrderId, 0, { summary: 'The report discusses budget forecasts.', status: 'completed', unresolved: [] })
    expect(await wait(h, order)).toMatchObject({ status: 'review-ready', automatedChecks: 0 })
    expect(JSON.parse(h.co.review({ decision: 'accept', reason: 'I checked the summary against the budget forecasts in the supplied excerpt.', finishReason: 'toolUse' })).phase).toBe('COMPLETED')
    expect(h.runs).toEqual([])
  })

  it('finishes a read-only exploration with source-backed findings', async () => {
    const h = harness()
    const task = h.co.ensureTask({ prompt: 'Where is addition implemented?', boundaryEntryId: 'u0' })
    const out = JSON.parse(await h.co.delegate({ mode: 'explore', goal: 'find addition', brief: 'Locate the function that adds two numbers.', userTexts: ['Where is addition implemented?'], root: h.root }))
    expect(out.task).toMatchObject({ agent: 'fusion-explorer', name: 'Explorer' })
    expect(h.co.claimDispatch(task.taskId, 'call-1')).toBeUndefined()
    h.co.onTaskResult(task.taskId, { toolCallId: 'call-1', isError: false, details: { async: { jobId: 'job-1' }, progress: [{ id: 'Kid-1' }] }, text: '' })
    expect(h.co.leadGate(task.taskId).allowedPaths).toEqual([])
    appendUsage(h.dir, task.taskId, { role: 'worker', requests: 1, provider: 'p', model: 'worker', input: 12, output: 8, cacheRead: 0, usd: null, at: '2026-01-01T00:00:00Z' })
    writeReport(h.dir, out.workOrderId, 0, { summary: 'add lives in calc.py', status: 'completed', unresolved: [], sources: [{ path: 'calc.py', startLine: 1, endLine: 2 }] })
    const payload = await wait(h, { taskId: task.taskId, workOrderId: out.workOrderId })
    expect(payload.status).toBe('exploration-ready')
    expect(payload.excerpts[0]).toMatchObject({ path: 'calc.py', startLine: 1, text: BROKEN.trimEnd() })
    expect(stateOf(h, task.taskId)).toMatchObject({ phase: 'PLANNING', exploration: { status: 'completed' } })
    expect(h.co.finishDirect(h.root)).toContain('Direct task recorded')
    expect(stateOf(h, task.taskId).phase).toBe('COMPLETED')
  })

  it('waits for a dispatch issued in the same tool batch and hands the result over only once', async () => {
    const h = harness()
    const task = h.co.ensureTask({ prompt: USER, boundaryEntryId: 'u0' })
    const out = JSON.parse(await h.co.delegate({ mode: 'implement', goal: 'g', brief: 'b', allowedPaths: ['calc.py'], requirements: ['adding 2 and 3 gives 5'], userTexts: [USER], root: h.root }))
    // fusion_wait ran in the same batch as task: its result has not landed yet.
    const waiting = h.co.wait(task.taskId, undefined, () => 'settled')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(h.co.claimDispatch(task.taskId, 'call-1')).toBeUndefined()
    h.co.onTaskResult(task.taskId, { toolCallId: 'call-1', isError: false, details: { progress: [{ id: 'Kid-1' }] }, text: '' })
    sidekickRound(h, out.workOrderId, 0)
    const payload = JSON.parse(await waiting)
    expect(payload.status).toBe('review-ready')
  })

  it('holds a quota-exhausted Sidekick in WAITING_BUDGET until /fusion recover clears it', async () => {
    const h = harness()
    const r = await start(h)
    writeFailure(h.dir, r.taskId, 0, { message: 'insufficient_quota: Your credit balance is too low', at: 'now' })
    const payload = await wait(h, r)
    expect(payload).toMatchObject({ status: 'needs-decision', reasonCode: 'worker-quota-exhausted' })
    expect(stateOf(h, r.taskId)).toMatchObject({ phase: 'WAITING_BUDGET', control: { budgetBlocked: true } })
    expect(() => h.co.rework({ feedback: 'try again' })).toThrow(/budget blocked.*fusion recover/)
    expect(() => h.co.recover({ kind: 'continue', note: '' })).toThrow(/Record what you inspected/)
    expect(JSON.parse(h.co.recover({ kind: 'unblock', note: 'Quota restored; no Sidekick job is running.' }))).toMatchObject({ status: 'recovered', phase: 'WORKER_RUNNING' })
    h.co.rework({ feedback: 'Quota is back: finish and report.' })
    expect(isQuotaFailure('rate limit exceeded, retry later')).toBe(false)
  })

  it('moves a task restored mid-round to RECOVERING, and fusion_rework then starts a replacement', async () => {
    const h = harness()
    const r = await start(h)
    h.co.onSessionStart()
    expect(stateOf(h, r.taskId)).toMatchObject({ phase: 'RECOVERING', control: { recovering: true } })
    const restart = JSON.parse(h.co.rework({ feedback: 'The process restarted: continue the frozen work order.' }))
    expect(restart).toMatchObject({ status: 'dispatch', task: { agent: 'fusion-sidekick', task: 'rework:1' } })
    expect(stateOf(h, r.taskId).control.recovering).toBe(false)
    // A finished task is left alone by a restart.
    sidekickRound(h, r.workOrderId, 1)
    expect(h.co.claimDispatch(r.taskId, 'call-2')).toBeUndefined()
    h.co.onTaskResult(r.taskId, { toolCallId: 'call-2', isError: false, details: { progress: [{ id: 'Kid-2' }] }, text: '' })
    expect((await wait(h, r)).status).toBe('review-ready')
    h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })
    expect(() => h.co.onSessionStart()).not.toThrow()
    expect(stateOf(h, r.taskId).phase).toBe('COMPLETED')
  })
})

describe('confinement mode', () => {
  it('confines every order to the workspace, narrows it to a declared scope, and has no opt-out', async () => {
    const h = harness({ confine: true })
    const confined = await start(h)
    expect(h.co.runtime(confined.taskId)).toMatchObject({ confine: true, sandbox: 'bwrap' })
    expect(JSON.parse(dispatchBrief(h, confined).split('\n')[0]!)).toMatchObject({ sandbox: 'bwrap' })
    // The parsed header exposes the mode, true when the field is absent; the brief carries the sandbox rule.
    expect(parseBriefHeader(dispatchBrief(h, confined))?.confine).toBe(true)

    // There is no opt-out any more: an explicit confine: false still yields a confined order.
    const plain = harness({ confine: true })
    const open = await start(plain, { confine: false })
    expect(plain.co.runtime(open.taskId)).toMatchObject({ confine: true, sandbox: 'bwrap' })
    expect(parseBriefHeader(dispatchBrief(plain, open))?.confine).toBe(true)
    expect(dispatchBrief(plain, open)).toContain('Shell confinement: every command')

    // No declared scope means the whole workspace, not an unrestricted order.
    const bare = harness({ confine: true })
    const openBare = await start(bare, { allowedPaths: [] })
    expect(bare.co.runtime(openBare.taskId)).toMatchObject({ confine: true, scope: [] })
    expect(parseBriefHeader(dispatchBrief(bare, openBare))?.confine).toBe(true)
    expect(dispatchBrief(bare, openBare)).toContain('Shell confinement: every command')
  })

  it('keeps the whole-tree audit for a declared scope where the host cannot confine', async () => {
    // The dependency `confine: false` is this host: bubblewrap is not available.
    const h = harness()
    const r = await start(h)
    expect(h.co.runtime(r.taskId)).toMatchObject({ confine: true })
    expect(h.co.runtime(r.taskId)).not.toHaveProperty('sandbox')
    sidekickRound(h, r.workOrderId, 0)
    // One in-scope change and one outside the declared scope.
    writeFileSync(join(h.root, 'outside/notes.txt'), 'changed\n')
    const payload = await wait(h, r)
    // Before this work order the fallback already audited the whole tree; this pins it: a declared
    // scope without bubblewrap still runs auditCandidate and reports the outside path.
    expect(payload.status).toBe('rework-required')
    expect(payload.changedPaths).toEqual(['calc.py', 'outside/notes.txt'])
    expect(payload.paths).toEqual(['outside/notes.txt'])
    expect(payload.ignoredPathChanges).toEqual([])
    expect(() => h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' })).toThrow()
  })

  it('takes no baseline for an order without a declared scope, so a huge workspace stays dispatchable', async () => {
    const h = harness({ confine: true })
    const r = await start(h, { allowedPaths: [], checks: [{ command: 'echo checked', parser: 'exit-code' }] })
    // The sandbox still confines the Sidekick to the workspace, but nothing is snapshotted.
    expect(h.co.runtime(r.taskId)).toMatchObject({ scope: [], sandbox: 'bwrap' })
    sidekickRound(h, r.workOrderId, 0)
    // A change inside the workspace is neither audited nor a violation: the whole workspace was in scope.
    writeFileSync(join(h.root, 'notes.txt'), 'added\n')
    const payload = await wait(h, r)
    expect(payload).toMatchObject({ status: 'review-ready', changedPaths: [], ignoredPathChanges: [] })
    expect(h.runs.some(command => command.startsWith('bwrap '))).toBe(true)
    expect(new Set(h.cwds)).toEqual(new Set([h.root]))
  })

  it("attributes the Lead's own edit in the change manifest", async () => {
    const h = harness({ confine: true })
    const r = await start(h)
    h.co.noteLeadEdit(r.taskId, 'write', { path: join(h.root, 'calc.py'), content: FIXED })
    sidekickRound(h, r.workOrderId, 0)
    const payload = await wait(h, r)
    expect(payload.status).toBe('review-ready')
    const manifest = JSON.parse(Buffer.from(h.store.readArtifact(r.taskId, payload.report.changeManifest.id)).toString('utf8')) as { diffs: { path: string; author?: string }[] }
    expect(manifest.diffs.find(diff => diff.path === 'calc.py')).toMatchObject({ author: 'lead' })
  })

  it('takes the root of an exploration, not only an implementation', async () => {
    const h = harness({ confine: true })
    const project = mkdtempSync(join(tmpdir(), 'fusion-explore-root-'))
    cleanup.push(() => rmSync(project, { recursive: true, force: true }))
    writeFileSync(join(project, 'calc.py'), BROKEN)
    const task = h.co.ensureTask({ prompt: 'Where is addition implemented?', boundaryEntryId: 'u0' })
    const out = JSON.parse(await h.co.delegate({ mode: 'explore', goal: 'find addition', brief: 'Locate the function that adds two numbers.', userTexts: ['Where is addition implemented?'], root: project }))
    expect(h.co.runtime(task.taskId)).toMatchObject({ confine: false, root: project })
    const header = JSON.parse(dispatchBrief(h, { taskId: task.taskId, workOrderId: out.workOrderId }).split('\n')[0]!) as { root: string }
    expect(header.root).toBe(project)
  })
})

describe('confined Sidekick', () => {
  it('pre-creates a missing allowed path, snapshots the scope only, and removes an unused one when the task ends', async () => {
    const h = harness({ confine: true })
    const r = await start(h, { allowedPaths: ['calc.py', 'helpers/new.py'] })
    // The sandbox binds exactly this path, so it has to exist before the Sidekick starts.
    expect(statSync(join(h.root, 'helpers/new.py')).size).toBe(0)
    const runtime = h.co.runtime(r.taskId)!
    expect(runtime).toMatchObject({ sandbox: 'bwrap', scope: ['calc.py', 'helpers/new.py'] })
    const brief = dispatchBrief(h, r)
    const header = JSON.parse(brief.split('\n')[0]!)
    expect(header).toMatchObject({ sandbox: 'bwrap', scratch: join(h.dir, 'scratch', encodeURIComponent(r.workOrderId)) })
    expect(existsSync(header.scratch)).toBe(true)
    expect(brief).toContain('Shell confinement:')
    const base = h.store.readDocument(`base:${r.workOrderId}`)!.value as { entries: { path: string }[] }
    expect(base.entries.map(entry => entry.path)).toEqual(['calc.py', 'helpers/new.py'])

    sidekickRound(h, r.workOrderId, 0)
    expect(await wait(h, r)).toMatchObject({ status: 'review-ready', changedPaths: ['calc.py'] })
    JSON.parse(h.co.review({ decision: 'accept', reason: REASON, requirements: VERDICT, finishReason: 'toolUse' }))
    h.co.cleanup(r.taskId)
    // The file the Sidekick never wrote is gone; the workspace outside the scope is untouched.
    expect(existsSync(join(h.root, 'helpers/new.py'))).toBe(false)
    expect(readFileSync(join(h.root, 'outside/notes.txt'), 'utf8')).toBe('keep\n')
    expect(existsSync(header.scratch)).toBe(false)
  })

  it('freezes the original bytes of a path the Lead adds while the Sidekick is quiescent', async () => {
    const h = harness({ confine: true })
    writeFileSync(join(h.root, 'extra.py'), 'value = 1\n')
    const r = await start(h)
    sidekickRound(h, r.workOrderId, 0)
    expect((await wait(h, r)).status).toBe('review-ready')

    JSON.parse(h.co.rework({ feedback: 'Also set value = 2 in extra.py.', addAllowedPaths: ['extra.py'] }))
    expect(h.co.runtime(r.taskId)!.scope).toEqual(['calc.py', 'extra.py'])
    expect(h.co.claimReworkDelivery(r.taskId, 'call-2')).toBeUndefined()
    h.co.onReworkDelivered(r.taskId, 'call-2')
    writeFileSync(join(h.root, 'extra.py'), 'value = 2\n')
    sidekickRound(h, r.workOrderId, 1)
    const second = await wait(h, r)
    expect(second).toMatchObject({ status: 'review-ready', changedPaths: ['calc.py', 'extra.py'] })
    const manifest = JSON.parse(Buffer.from(h.store.readArtifact(r.taskId, second.report.changeManifest.id)).toString('utf8'))
    const diff = (manifest.diffs as { path: string; status: string; before: { content: { id: string } }; patch: { id: string } }[]).find(item => item.path === 'extra.py')!
    expect(diff.status).toBe('text')
    expect(Buffer.from(h.store.readArtifact(r.taskId, diff.before.content.id)).toString()).toBe('value = 1\n')
    expect(Buffer.from(h.store.readArtifact(r.taskId, diff.patch.id)).toString()).toContain('+value = 2')
  })

  it('keeps the whole-tree audit where the host cannot confine a shell', async () => {
    const h = harness()
    const r = await start(h)
    const runtime = h.co.runtime(r.taskId)!
    expect(runtime).not.toHaveProperty('scope')
    expect(JSON.parse(dispatchBrief(h, r).split('\n')[0]!)).not.toHaveProperty('sandbox')
  })

  it('takes the root from the call: the Lead gate and the brief header follow it', async () => {
    const h = harness({ confine: true })
    const project = mkdtempSync(join(tmpdir(), 'fusion-project-'))
    cleanup.push(() => rmSync(project, { recursive: true, force: true }))
    writeFileSync(join(project, 'calc.py'), BROKEN)
    const task = h.co.ensureTask({ prompt: USER, boundaryEntryId: 'u0' })
    const out = JSON.parse(await h.co.delegate({
      mode: 'implement', goal: 'Fix add', brief: 'Make add return the sum of its arguments.', allowedPaths: ['calc.py'],
      requirements: ['adding 2 and 3 gives 5'], userTexts: h.co.userTextsFor(task.taskId, [{ id: 'u1', text: USER }], id => (id === 'u1' ? 0 : undefined)),
      root: project,
    })) as { workOrderId: string }
    expect(h.co.leadGate(task.taskId).root).toBe(project)
    const header = JSON.parse(dispatchBrief(h, { taskId: task.taskId, workOrderId: out.workOrderId }).split('\n')[0]!) as { root: string; allowedPaths: string[] }
    expect(header).toMatchObject({ root: project, allowedPaths: ['calc.py'] })
    expect(h.co.runtime(task.taskId)).toMatchObject({ root: project })
  })

  it('hands its acceptance command to the sandbox with the Sidekick\'s write scope', async () => {
    const h = harness({ confine: true })
    const r = await start(h, { checks: [{ command: 'echo checked', parser: 'exit-code' }] })
    sidekickRound(h, r.workOrderId, 0)
    expect((await wait(h, r)).status).toBe('review-ready')
    const command = h.runs.find(item => item.startsWith('bwrap '))!
    expect(command).toContain(`'--bind-try' '${h.root}/calc.py' '${h.root}/calc.py'`)
    // Temporary files go to the task's scratch directory and the shell starts in the root.
    const scratch = command.indexOf(`'--setenv' 'TMPDIR' '${join(h.dir, 'scratch', encodeURIComponent(r.workOrderId))}'`)
    expect(scratch).toBeGreaterThan(0)
    expect(command.indexOf(`'--chdir' '${h.root}'`)).toBeGreaterThan(scratch)
    expect(command).toMatch(/'--' 'bash' '-c' 'echo checked'$/)
    // Without confinement the host's own runner gets the bare command.
    const plain = harness()
    const q = await start(plain, { checks: [{ command: 'echo checked', parser: 'exit-code' }] })
    sidekickRound(plain, q.workOrderId, 0)
    expect((await wait(plain, q)).status).toBe('review-ready')
    expect(plain.runs).toContain('echo checked')
  })

  it.skipIf(!bwrapAvailable())('an acceptance command cannot write outside the allowed paths', async () => {
    const h = harness({ confine: true, execute: true })
    const r = await start(h, { checks: [{ command: 'echo changed > outside/notes.txt', parser: 'exit-code' }] })
    sidekickRound(h, r.workOrderId, 0)
    const payload = await wait(h, r)
    expect(payload.verification.verification).not.toBe('verified')
    expect(readFileSync(join(h.root, 'outside/notes.txt'), 'utf8')).toBe('keep\n')
  })
})
