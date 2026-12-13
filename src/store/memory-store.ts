import type { ArtifactRef, FusionEvent, OutboxRow, OutboxState, TaskId } from '../core/contracts.js'
import { ArtifactId } from '../core/contracts.js'
import { sha256Hex } from '../core/digest.js'
import { EVENT_CONFLICT, FusionError, REVISION_CONFLICT } from '../core/errors.js'
import { reduce, reduceAll } from '../core/task/reducer.js'
import type { PersistedTask, TaskState } from '../core/task/state.js'
import type { ArtifactRecord, FusionDocument, FusionStore } from '../core/task/store.js'

interface TaskRow {
  persisted: PersistedTask
  artifacts: ArtifactRecord[]
  bytes: Map<string, Uint8Array>
}

/** In-memory FusionStore with the reference FileFusionStore's semantics. */
export class MemoryFusionStore implements FusionStore {
  readonly #tasks = new Map<TaskId, TaskRow>()
  readonly #documents = new Map<string, FusionDocument>()

  taskIds(): TaskId[] {
    return [...this.#tasks.keys()]
  }

  load(taskId: TaskId): TaskState | undefined {
    return this.#tasks.get(taskId)?.persisted.state
  }

  replay(taskId: TaskId): TaskState {
    return reduceAll(this.#require(taskId).persisted.events)
  }

  create(event: Extract<FusionEvent, { type: 'task/created' }>): TaskState {
    if (this.load(event.taskId)) throw new FusionError(EVENT_CONFLICT, 'task exists')
    const state = reduce(undefined, event)
    this.#tasks.set(event.taskId, { persisted: { state, events: [event], outbox: [] }, artifacts: [], bytes: new Map() })
    return this.#require(event.taskId).persisted.state
  }

  transact(
    taskId: TaskId,
    expectedSeq: number,
    mutate: (current: PersistedTask) => { events?: readonly FusionEvent[]; outbox?: readonly OutboxRow[] },
  ): TaskState {
    const row = this.#require(taskId)
    if (row.persisted.state.seq !== expectedSeq) {
      throw new FusionError(EVENT_CONFLICT, `expected seq ${expectedSeq}, have ${row.persisted.state.seq}`)
    }
    const patch = mutate(row.persisted)
    row.persisted = this.#apply(row.persisted, patch.events ?? [], patch.outbox ?? row.persisted.outbox)
    return row.persisted.state
  }

  append(taskId: TaskId, expectedRevision: number, events: readonly FusionEvent[]): TaskState {
    const row = this.#require(taskId)
    if (row.persisted.state.revision !== expectedRevision) {
      throw new FusionError(REVISION_CONFLICT, `expected revision ${expectedRevision}, have ${row.persisted.state.revision}`)
    }
    row.persisted = this.#apply(row.persisted, events, row.persisted.outbox)
    return row.persisted.state
  }

  putArtifact(taskId: TaskId, bytes: Uint8Array, mediaType: string): ArtifactRef {
    return this.putArtifacts(taskId, [{ bytes, mediaType }])[0]!
  }

  putArtifacts(taskId: TaskId, items: readonly { bytes: Uint8Array; mediaType: string }[]): ArtifactRef[] {
    const row = this.#require(taskId)
    return items.map(({ bytes, mediaType }) => {
      const digest = sha256Hex(bytes)
      const record: ArtifactRecord = {
        id: ArtifactId(digest), digest, ownerTaskId: taskId, mediaType, bytes: bytes.byteLength, storageRef: `memory:${digest}`,
      }
      row.bytes.set(digest, bytes)
      row.artifacts = [...row.artifacts.filter(item => item.digest !== digest), record]
      return record
    })
  }

  readArtifact(taskId: TaskId, id: string): Uint8Array {
    return this.readArtifacts(taskId, [id])[0]!
  }

  readArtifacts(taskId: TaskId, ids: readonly string[]): Uint8Array[] {
    const row = this.#require(taskId)
    return ids.map(id => {
      const bytes = row.bytes.get(id)
      if (!bytes) throw new FusionError(EVENT_CONFLICT, `unknown artifact ${id}`)
      return bytes
    })
  }

  prepareOutbox(row: OutboxRow): OutboxRow {
    const task = this.#require(row.taskId)
    const existing = task.persisted.outbox.find(item => item.operationId === row.operationId)
    if (existing) return existing
    task.persisted = { ...task.persisted, outbox: [...task.persisted.outbox, { ...row, state: 'prepared' }] }
    return this.outbox(row.taskId).find(item => item.operationId === row.operationId)!
  }

  advanceOutbox(taskId: TaskId, operationId: string, from: OutboxState, to: OutboxState, patch: Partial<OutboxRow> = {}): OutboxRow {
    const task = this.#require(taskId)
    const next = task.persisted.outbox.map(row => {
      if (row.operationId !== operationId) return row
      if (row.state !== from) throw new FusionError(EVENT_CONFLICT, `outbox ${operationId} is ${row.state}, not ${from}`)
      return { ...row, ...patch, state: to }
    })
    if (!next.some(row => row.operationId === operationId)) throw new FusionError(EVENT_CONFLICT, `outbox ${operationId} missing`)
    task.persisted = { ...task.persisted, outbox: next }
    return this.outbox(taskId).find(row => row.operationId === operationId)!
  }

  outbox(taskId: TaskId): readonly OutboxRow[] {
    return this.#require(taskId).persisted.outbox
  }

  artifacts(taskId: TaskId): readonly ArtifactRecord[] {
    return this.#require(taskId).artifacts
  }

  readDocument(id: string): FusionDocument | undefined {
    return this.#documents.get(id)
  }

  writeDocument(id: string, expectedRevision: number, value: unknown): number {
    return this.writeDocuments([{ id, expectedRevision, value }])[0]!
  }

  writeDocuments(rows: readonly { id: string; expectedRevision: number; value: unknown }[]): number[] {
    return rows.map(({ id, expectedRevision, value }) => {
      const prior = this.#documents.get(id)?.revision ?? 0
      if (prior !== expectedRevision) throw new FusionError(REVISION_CONFLICT, `document ${id} is at revision ${prior}, not ${expectedRevision}`)
      const revision = prior + 1
      this.#documents.set(id, { revision, value })
      return revision
    })
  }

  readonly #checkClaims = new Set<string>()

  claimCheckRun(key: string): boolean {
    if (this.#checkClaims.has(key)) return false
    this.#checkClaims.add(key)
    return true
  }

  listDocumentIds(prefix: string): string[] {
    return [...this.#documents.keys()].filter(id => id.startsWith(prefix)).sort()
  }

  #apply(persisted: PersistedTask, events: readonly FusionEvent[], outbox: readonly OutboxRow[]): PersistedTask {
    let state = persisted.state
    const nextEvents = [...persisted.events]
    for (const event of events) {
      if (state.appliedEventIds.includes(event.id)) continue
      state = reduce(state, event)
      nextEvents.push(event)
    }
    return { state, events: nextEvents, outbox }
  }

  #require(taskId: TaskId): TaskRow {
    const row = this.#tasks.get(taskId)
    if (!row) throw new FusionError(EVENT_CONFLICT, `unknown task ${taskId}`)
    return row
  }
}
