import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectCheckReceipts } from '../src/checks.js'
import type { CheckExec } from '../src/checks.js'
import { digestOf } from '../src/core/digest.js'
import type { FusionEvent, WorkOrder } from '../src/core/contracts.js'
import { freezeChecks } from '../src/host/checks.js'
import type { CheckDefinition, FrozenCheck } from '../src/host/checks.js'
import { snapshotWorkspace } from '../src/host/workspace.js'
import { SessionFusionStore } from '../src/store/session-store.js'
import { MemoryFusionStore } from '../src/store/memory-store.js'
import { created, envelope, order, TASK } from './helpers.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

const TEST: CheckDefinition = { id: 'unit', description: 'unit tests', command: 'run-tests', kind: 'test', parser: 'unittest', definitionPaths: [] }
const PASS = '\nRan 3 tests in 0.001s\n\nOK\n'

function tempWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'fusion-batch-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/app.py'), 'def add(a, b):\n    return a - b\n')
  return root
}

const batchOrder = (work: WorkOrder, checks: readonly FrozenCheck[]): WorkOrder => ({
  ...work,
  acceptance: checks.map(check => ({
    id: check.definition.id, description: check.definition.description, mandatory: true,
    verificationKind: check.plan.kind, planId: check.plan.id, planDigest: digestOf(check.plan),
  })),
})

const countingExec = (calls: string[]): CheckExec => async command => {
  calls.push(command)
  return { stdout: PASS, stderr: '', exitCode: 0, killed: false }
}

describe('candidate acceptance batch', () => {
  it('runs each frozen command once per candidate, even across stores and repeated collections', async () => {
    const root = tempWorkspace()
    const dir = mkdtempSync(join(tmpdir(), 'fusion-batch-store-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const events: FusionEvent[] = []
    const log = { events: () => events, append: (event: FusionEvent) => { events.push(event) } }
    const first = new SessionFusionStore(dir, log)
    first.create(created())
    first.append(TASK, 1, [envelope('intent/chosen', 2, { intent: 'DELEGATE' })])
    const base = snapshotWorkspace(root)
    const work = batchOrder({ ...order(), baseSnapshot: base.id }, freezeChecks(order(), root, [TEST]))
    const frozen = freezeChecks(work, root, [TEST])
    const candidate = snapshotWorkspace(root).id

    // A second store on the same directory is a restarted process: same persisted truth.
    const calls: string[] = []
    const input = { root, order: work, checks: frozen, exec: countingExec(calls), candidate, briefRevision: 0 }
    const collected = await collectCheckReceipts({ store: first, ...input })
    expect(collected.receipts).toHaveLength(1)
    expect(calls).toEqual(['run-tests'])

    const second = new SessionFusionStore(dir, log)
    const again = await collectCheckReceipts({ store: second, ...input })
    expect(again.receipts).toHaveLength(1)
    // The completed receipt is reused, not re-executed.
    expect(calls).toEqual(['run-tests'])
    expect(again.receipts[0]!.id).toBe(collected.receipts[0]!.id)

    // A different candidate is a different batch: the command runs once more.
    writeFileSync(join(root, 'src/app.py'), 'def add(a, b):\n    return a + b\n')
    const moved = await collectCheckReceipts({ store: second, ...input, candidate: snapshotWorkspace(root).id })
    expect(moved.receipts).toHaveLength(1)
    expect(calls).toEqual(['run-tests', 'run-tests'])
    expect(moved.receipts[0]!.id).not.toBe(collected.receipts[0]!.id)
  })

  it('refuses to re-run an invocation whose terminal outcome was lost to a crash', async () => {
    const root = tempWorkspace()
    const store = new MemoryFusionStore()
    store.create(created())
    store.append(TASK, 1, [envelope('intent/chosen', 2, { intent: 'DELEGATE' })])
    const work = batchOrder(order(), freezeChecks(order(), root, [TEST]))
    const frozen = freezeChecks(work, root, [TEST])
    const candidate = snapshotWorkspace(root).id
    const calls: string[] = []
    // Crash between "started" and terminal evidence: the exec never returns.
    const dying: CheckExec = () => new Promise(() => { /* never settles: the process is killed here */ })
    let rejectTimeout!: (error: Error) => void
    const timer = setTimeout(() => rejectTimeout(new Error('simulated crash')), 20)
    const crashed = new Promise<never>((_resolve, reject) => { rejectTimeout = reject })
    await expect(Promise.race([
      collectCheckReceipts({ store, root, order: work, checks: frozen, exec: dying, candidate, briefRevision: 0 }),
      crashed,
    ])).rejects.toThrow('simulated crash')
    clearTimeout(timer)

    // The restarted collection sees the persisted "started" and must not launch the command again.
    const recovered = collectCheckReceipts({ store, root, order: work, checks: frozen, exec: countingExec(calls), candidate, briefRevision: 0 })
    await expect(recovered).rejects.toThrow(/outcome is unknown|did not reach a terminal/)
    expect(calls).toEqual([])
  })

  it('exclusively claims a batch run so a second process cannot start the same command', () => {
    const store = new MemoryFusionStore()
    expect(store.claimCheckRun('batch-1')).toBe(true)
    expect(store.claimCheckRun('batch-1')).toBe(false)
    expect(store.claimCheckRun('batch-2')).toBe(true)
  })

  it('claims a batch on disk so another SessionFusionStore cannot run it twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fusion-claims-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const events: FusionEvent[] = []
    const log = { events: () => events, append: (event: FusionEvent) => { events.push(event) } }
    const a = new SessionFusionStore(dir, log)
    const b = new SessionFusionStore(dir, log)
    expect(a.claimCheckRun('digest-1')).toBe(true)
    // The second store learns the claim from disk, not from a shared map.
    expect(b.claimCheckRun('digest-1')).toBe(false)
    expect(b.claimCheckRun('digest-2')).toBe(true)
    expect(a.claimCheckRun('digest-2')).toBe(false)
  })
})
