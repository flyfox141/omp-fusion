import { describe, expect, it } from 'vitest'
import { OperationId, SessionId, TaskId } from '../src/core/contracts.js'
import { EVENT_CONFLICT, REVISION_CONFLICT } from '../src/core/errors.js'
import { MemoryFusionStore } from '../src/store/memory-store.js'
import { created, envelope, expectCode, order, TASK } from './helpers.js'

const prepared = (seq: number) => envelope('work-order/prepared', seq, { order: order(), reservedChild: SessionId('child-1') })

describe('MemoryFusionStore', () => {
  it('rejects a stale seq on transact and a stale revision on append', () => {
    const store = new MemoryFusionStore()
    store.create(created())
    expectCode(() => store.transact(TASK, 2, () => ({ events: [] })), EVENT_CONFLICT)
    expectCode(() => store.append(TASK, 2, []), REVISION_CONFLICT)
    const state = store.transact(TASK, 1, () => ({ events: [prepared(2)] }))
    expect(state.phase).toBe('PLANNING')
    expect(state.currentWorkOrder?.id).toBe(order().id)
  })

  it('skips an event id that was already applied', () => {
    const store = new MemoryFusionStore()
    store.create(created())
    store.append(TASK, 1, [prepared(2)])
    const state = store.append(TASK, 1, [prepared(2)])
    expect(state.seq).toBe(2)
    expect(store.replay(TASK).seq).toBe(2)
  })

  it('stores artifacts by content digest and refuses an unknown id', () => {
    const store = new MemoryFusionStore()
    store.create(created())
    const ref = store.putArtifact(TASK, Buffer.from('hello'), 'text/plain')
    expect(ref.id).toBe(ref.digest)
    expect(Buffer.from(store.readArtifact(TASK, ref.id)).toString('utf8')).toBe('hello')
    expect(store.putArtifact(TASK, Buffer.from('hello'), 'text/plain').id).toBe(ref.id)
    expect(store.artifacts(TASK)).toHaveLength(1)
    expectCode(() => store.readArtifact(TASK, 'missing'), EVENT_CONFLICT)
  })

  it('moves an outbox row through its states exactly once', () => {
    const store = new MemoryFusionStore()
    store.create(created())
    const row = { taskId: TASK, operationId: OperationId('op-1'), kind: 'native-worker', state: 'prepared' as const }
    store.prepareOutbox(row)
    expect(store.prepareOutbox(row).state).toBe('prepared')
    expect(store.outbox(TASK)).toHaveLength(1)
    expect(store.advanceOutbox(TASK, 'op-1', 'prepared', 'dispatched').state).toBe('dispatched')
    expectCode(() => store.advanceOutbox(TASK, 'op-1', 'prepared', 'accepted'), EVENT_CONFLICT)
    expectCode(() => store.advanceOutbox(TASK, 'op-2', 'prepared', 'accepted'), EVENT_CONFLICT)
  })

  it('versions documents and lists them by prefix', () => {
    const store = new MemoryFusionStore()
    expect(store.writeDocument('runtime:task-1', 0, { a: 1 })).toBe(1)
    expect(store.writeDocument('runtime:task-1', 1, { a: 2 })).toBe(2)
    expect(store.readDocument('runtime:task-1')).toEqual({ revision: 2, value: { a: 2 } })
    expectCode(() => store.writeDocument('runtime:task-1', 1, { a: 3 }), REVISION_CONFLICT)
    store.writeDocument('check-invocation:task-1:1', 0, {})
    expect(store.listDocumentIds('runtime:')).toEqual(['runtime:task-1'])
    expect(store.listDocumentIds('check-invocation:task-1:')).toEqual(['check-invocation:task-1:1'])
  })

  it('refuses to create the same task twice and reports unknown tasks', () => {
    const store = new MemoryFusionStore()
    store.create(created())
    expectCode(() => store.create(created()), EVENT_CONFLICT)
    expect(store.load(TaskId('other'))).toBeUndefined()
    expectCode(() => store.replay(TaskId('other')), EVENT_CONFLICT)
  })
})
