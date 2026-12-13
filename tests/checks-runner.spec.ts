import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CHECK_SOURCE_MUTATION, collectCheckReceipts, runBaseline, scoreCheckReceipts } from '../src/checks.js'
import type { CheckExec } from '../src/checks.js'
import { digestOf } from '../src/core/digest.js'
import type { WorkOrder, WorkerReport } from '../src/core/contracts.js'
import { definitionDigest, freezeChecks } from '../src/host/checks.js'
import type { CheckDefinition, FrozenCheck } from '../src/host/checks.js'
import { snapshotWorkspace } from '../src/host/workspace.js'
import { created, envelope, order, TASK } from './helpers.js'
import { MemoryFusionStore } from '../src/store/memory-store.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

const TEST: CheckDefinition = { id: 'unit', description: 'unit tests', command: 'run-tests', kind: 'test', parser: 'unittest', definitionPaths: ['tests.txt'] }
const OLD_FAILURE = 'test_add (tests.test_calc.TestCalc.test_add)'
const PASS = '\nRan 3 tests in 0.001s\n\nOK\n'
const fail = (name: string): string => `\nFAIL: ${name}\nRan 3 tests in 0.001s\n\nFAILED (failures=1)\n`

interface Fixture { root: string; store: MemoryFusionStore; work: WorkOrder; checks: FrozenCheck[] }

/** A delegated work order on an untouched workspace: task, frozen checks and their criteria. */
function delegated(definitions: readonly CheckDefinition[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'fusion-checks-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/app.py'), 'def add(a, b):\n    return a - b\n')
  writeFileSync(join(root, 'tests.txt'), 'protected\n')
  const store = new MemoryFusionStore()
  store.create(created())
  store.append(TASK, 1, [envelope('intent/chosen', 2, { intent: 'DELEGATE' })])
  const base = snapshotWorkspace(root)
  const work: WorkOrder = { ...order(), allowedPaths: ['src'], baseSnapshot: base.id }
  const checks = freezeChecks(work, root, definitions)
  work.acceptance = criteria(checks)
  return { root, store, work, checks }
}

function criteria(checks: readonly FrozenCheck[]): WorkOrder['acceptance'] {
  return checks.map(check => ({
    id: check.definition.id, description: check.definition.description, mandatory: true,
    verificationKind: check.plan.kind, planId: check.plan.id, planDigest: digestOf(check.plan),
  }))
}

function candidateReport(store: MemoryFusionStore, work: WorkOrder, root: string): WorkerReport {
  return {
    schemaVersion: 1, workOrderId: work.id, revision: work.revision, status: 'completed', summary: 'fixed', snapshot: snapshotWorkspace(root).id,
    changeManifest: store.putArtifact(TASK, Buffer.from('{}'), 'application/json'), coverage: [], verification: [], unresolved: [], questions: [],
  }
}

type Outcome = { stdout?: string; stderr?: string; exitCode: number | null }

function fakeExec(outputs: Record<string, Outcome>, effect?: () => void): CheckExec {
  return async command => {
    effect?.()
    const out = outputs[command] ?? { stdout: '', exitCode: 0 }
    return { stdout: out.stdout ?? '', stderr: out.stderr ?? '', exitCode: out.exitCode, killed: false }
  }
}

const runChecks = async (input: Parameters<typeof collectCheckReceipts>[0] & { report: WorkerReport }) => {
  const { report, ...collect } = input
  const evidence = await collectCheckReceipts(collect)
  return scoreCheckReceipts({ order: input.order, checks: input.checks, report, evidence, currentSnapshot: evidence.candidate })
}

describe('acceptance check runner', () => {
  it('verifies a candidate whose frozen checks pass and records receipts', async () => {
    const { root, store, work, checks } = delegated([TEST])
    const result = await runChecks({ store, root, order: work, checks, report: candidateReport(store, work, root), exec: fakeExec({ 'run-tests': { stdout: PASS, exitCode: 0 } }) })
    expect(result.verdict).toEqual({ verification: 'verified', reasons: [] })
    expect(result.report.coverage[0]).toMatchObject({ criterionId: 'unit', state: 'satisfied' })
    expect(result.report.coverage[0]!.evidenceIds[0]).toMatch(/^receipt:/)
    expect(result.unrunnable).toEqual([])
    expect(result.receipts[0]!.counts).toEqual({ executed: 3, passed: 3, failed: 0 })
    // The receipt's output and the invocation document are stored evidence.
    expect(store.artifacts(TASK).length).toBeGreaterThan(0)
    expect(store.listDocumentIds(`check-invocation:${TASK}:`)).toHaveLength(1)
  })

  it('reports a failing suite as not satisfied and never as verified', async () => {
    const { root, store, work, checks } = delegated([TEST])
    const result = await runChecks({ store, root, order: work, checks, report: candidateReport(store, work, root),
      exec: fakeExec({ 'run-tests': { stdout: fail(OLD_FAILURE), exitCode: 1 } }) })
    expect(result.report.coverage[0]).toMatchObject({ criterionId: 'unit', state: 'not-satisfied' })
    expect(result.verdict.verification).toBe('partial')
    expect(result.verdict.reasons.join(' ')).toContain('mandatory criterion unit is not satisfied')
  })

  it('flags a command the host cannot execute instead of treating it as a code defect', async () => {
    const { root, store, work, checks } = delegated([{ ...TEST, command: 'no-such-runner --all' }])
    const result = await runChecks({ store, root, order: work, checks, report: candidateReport(store, work, root),
      exec: fakeExec({ 'no-such-runner --all': { stderr: 'bash: no-such-runner: command not found', exitCode: 127 } }) })
    expect(result.unrunnable).toEqual(['unit'])
    expect(result.verdict.verification).toBe('partial')
  })

  it('fails when a check command writes into the source tree', async () => {
    const { root, store, work, checks } = delegated([{ ...TEST, command: 'write-report' }])
    const exec = fakeExec({}, () => { writeFileSync(join(root, 'src/coverage.json'), '{}') })
    await expect(runChecks({ store, root, order: work, checks, report: candidateReport(store, work, root), exec }))
      .rejects.toMatchObject({ code: CHECK_SOURCE_MUTATION, message: expect.stringContaining('changed the source snapshot') })
  })

  it.skipIf(process.platform === 'win32')('fails a protected definition closed when the file is replaced by a FIFO', () => {
    const { root } = delegated([TEST])
    const before = definitionDigest(root, TEST)
    unlinkSync(join(root, 'tests.txt'))
    execFileSync('mkfifo', [join(root, 'tests.txt')])
    expect(definitionDigest(root, TEST)).not.toBe(before)
  })

  it('refuses a definition whose protected file changed since the freeze', async () => {
    const { root, store, work, checks } = delegated([TEST])
    writeFileSync(join(root, 'tests.txt'), 'weakened\n')
    await expect(runChecks({ store, root, order: work, checks, report: candidateReport(store, work, root), exec: fakeExec({}) }))
      .rejects.toThrow(/Frozen acceptance definition changed/)
    expect(definitionDigest(root, TEST)).not.toBe(definitionDigest(root, { ...TEST, command: 'other' }))
  })

  it('freezes baseline failures so only new failures fail the candidate', async () => {
    const { root, store, work, checks } = delegated([{ ...TEST, baseline: 'no-new-failures' }])
    const failing = fakeExec({ 'run-tests': { stdout: fail(OLD_FAILURE), exitCode: 1 } })
    const frozen = await runBaseline({ store, root, order: work, checks, exec: failing })
    expect(frozen[0]!.plan.allowedFailures).toEqual([OLD_FAILURE])
    work.acceptance = criteria(frozen)
    // A baseline that cannot be read refuses the delegation rather than guessing.
    await expect(runBaseline({ store, root, order: work, checks, exec: fakeExec({ 'run-tests': { stdout: 'garbled', exitCode: 1 } }) }))
      .rejects.toThrow(/could not be read/)

    const same = await runChecks({ store, root, order: work, checks: frozen, report: candidateReport(store, work, root), exec: failing })
    expect(same.verdict.verification).toBe('verified')
    expect(same.receipts[0]!.counts).toMatchObject({ failed: 0, knownFailures: [OLD_FAILURE] })
    const NEW_FAILURE = OLD_FAILURE.replace('test_add', 'test_sub')
    // A different candidate is a different batch: the suite runs again and its new failure counts.
    writeFileSync(join(root, 'src/app.py'), 'def add(a, b):\n    return a + b\n')
    const fresh = await runChecks({ store, root, order: work, checks: frozen, report: candidateReport(store, work, root),
      exec: fakeExec({ 'run-tests': { stdout: fail(NEW_FAILURE), exitCode: 1 } }) })
    expect(fresh.verdict.verification).toBe('partial')
    expect(fresh.receipts[0]!.counts).toMatchObject({ failed: 1, newFailures: [NEW_FAILURE] })
  })
})

describe('receipt collection before a report exists', () => {
  it('runs the frozen checks on the candidate and returns real receipts without a report', async () => {
    const { root, store, work, checks } = delegated([TEST, { ...TEST, id: 'failing', command: 'failing-tests' }, { ...TEST, id: 'missing', command: 'not-installed --all' }])
    const candidate = snapshotWorkspace(root).id
    const evidence = await collectCheckReceipts({
      store, root, order: work, checks, exec: fakeExec({
        'run-tests': { stdout: PASS, exitCode: 0 },
        'failing-tests': { stdout: fail(OLD_FAILURE), exitCode: 1 },
        'not-installed --all': { stderr: 'bash: not-installed: command not found', exitCode: 127 },
      }),
      candidate, briefRevision: 0,
    })
    expect(evidence.candidate).toBe(candidate)
    expect(evidence.receipts.map(receipt => receipt.evidence.exitCode)).toEqual([0, 1, 127])
    expect(evidence.unrunnable).toEqual(['missing'])
    // Collection writes receipts, never a report, a submission or a verdict on the task.
    expect(store.listDocumentIds(`check-invocation:${work.taskId}:`)).toHaveLength(3)
    expect(evidence.receipts.every(receipt => receipt.id.startsWith('receipt:'))).toBe(true)
    const state = store.load(work.taskId)!
    expect(state.validatedReport).toBeUndefined()
    expect(state.verification).not.toBe('verified')
    // Scoring the collected evidence against the report keeps the old runChecks semantics.
    const scored = scoreCheckReceipts({ order: work, checks, report: candidateReport(store, work, root), evidence, currentSnapshot: candidate })
    expect(scored.report.coverage.map(item => ({ criterionId: item.criterionId, state: item.state }))).toEqual([
      { criterionId: 'unit', state: 'satisfied' },
      { criterionId: 'failing', state: 'not-satisfied' },
      { criterionId: 'missing', state: 'not-satisfied' },
    ])
    expect(scored.verdict.verification).toBe('partial')
    expect(scored.unrunnable).toEqual(['missing'])
  })
})
