import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FusionEvent } from '../src/core/contracts.js'
import { OperationId, SessionId } from '../src/core/contracts.js'
import { EVENT_CONFLICT, REVISION_CONFLICT } from '../src/core/errors.js'
import { SessionFusionStore } from '../src/store/session-store.js'
import type { EventLog } from '../src/store/session-store.js'
import { created, envelope, expectCode, order, TASK } from './helpers.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

class ArrayLog implements EventLog {
  readonly items: FusionEvent[] = []
  events(): readonly FusionEvent[] { return this.items }
  append(event: FusionEvent): void { this.items.push(event) }
}

const prepared = (seq: number) => envelope('work-order/prepared', seq, { order: order(), reservedChild: SessionId('child-1') })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fusion-session-store-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const log = new ArrayLog()
  const store = new SessionFusionStore(dir, log)
  store.create(created())
  return { dir, log, store }
}

describe('SessionFusionStore', () => {
  it('rebuilds state, outbox, documents and artifacts from the log and the files', () => {
    const { dir, log, store } = fixture()
    const state = store.transact(TASK, 1, () => ({
      events: [prepared(2)],
      outbox: [{ taskId: TASK, operationId: OperationId('op-1'), kind: 'native-worker', state: 'prepared' }],
    }))
    expect(state.phase).toBe('PLANNING')
    const artifact = store.putArtifact(TASK, Buffer.from('evidence'), 'text/plain')
    store.writeDocument('runtime:task-1', 0, { reworkRounds: 1 })

    const reopened = new SessionFusionStore(dir, log)
    expect(reopened.replay(TASK).phase).toBe('PLANNING')
    expect(reopened.load(TASK)?.currentWorkOrder?.id).toBe(order().id)
    expect(reopened.outbox(TASK)).toEqual([{ taskId: TASK, operationId: 'op-1', kind: 'native-worker', state: 'prepared' }])
    expect(reopened.readDocument('runtime:task-1')).toEqual({ revision: 1, value: { reworkRounds: 1 } })
    expect(Buffer.from(reopened.readArtifact(TASK, artifact.id)).toString('utf8')).toBe('evidence')
    expect(reopened.taskIds()).toEqual([TASK])
  })

  it('writes every accepted event to the session log exactly once', () => {
    const { log, store } = fixture()
    store.append(TASK, 1, [prepared(2)])
    store.append(TASK, 1, [prepared(2)])
    expect(log.items.map(event => event.seq)).toEqual([1, 2])
  })

  it('rejects a stale seq, a stale revision and a stale document revision', () => {
    const { store } = fixture()
    expectCode(() => store.transact(TASK, 2, () => ({ events: [] })), EVENT_CONFLICT)
    expectCode(() => store.append(TASK, 2, []), REVISION_CONFLICT)
    store.writeDocument('runtime:task-1', 0, {})
    expectCode(() => store.writeDocument('runtime:task-1', 0, {}), REVISION_CONFLICT)
  })

  it('shows only the events on the current branch', () => {
    const { dir, log, store } = fixture()
    store.append(TASK, 1, [prepared(2)])
    const other = new SessionFusionStore(dir, log)
    other.reload()
    expect(other.load(TASK)?.phase).toBe('PLANNING')
    // A branch that does not contain the work-order event has no task at all.
    const branched = new SessionFusionStore(dir, new ArrayLog())
    expect(branched.load(TASK)).toBeUndefined()
    expect(branched.taskIds()).toEqual([])
  })

  it('keeps artifact bytes content-addressed across reloads', () => {
    const { dir, log, store } = fixture()
    const first = store.putArtifact(TASK, Buffer.from('same'), 'text/plain')
    const second = store.putArtifact(TASK, Buffer.from('same'), 'text/plain')
    expect(second.id).toBe(first.id)
    const reopened = new SessionFusionStore(dir, log)
    expect(reopened.artifacts(TASK)).toHaveLength(1)
    expect(reopened.readArtifacts(TASK, [first.id])).toHaveLength(1)
  })
})
