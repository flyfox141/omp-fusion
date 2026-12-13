import type { ArtifactRef, FusionEvent, OutboxRow, OutboxState, TaskId } from '../contracts.js'
import type { PersistedTask, TaskState } from './state.js'

export interface ArtifactRecord extends ArtifactRef {
  readonly storageRef: string
}

export interface FusionDocument {
  readonly revision: number
  readonly value: unknown
}

/**
 * The port every consumer of task state uses: the reducer, the review producer
 * and the host layer. The reference ships two implementations (file snapshot and
 * SQLite); this port keeps the interface and supplies an in-memory and a
 * session-backed implementation.
 */
export interface FusionStore {
  /** Every task with events on the current branch, in creation order. */
  taskIds(): TaskId[]
  load(taskId: TaskId): TaskState | undefined
  replay(taskId: TaskId): TaskState
  create(event: Extract<FusionEvent, { type: 'task/created' }>): TaskState
  transact(
    taskId: TaskId,
    expectedSeq: number,
    mutate: (current: PersistedTask) => { events?: readonly FusionEvent[]; outbox?: readonly OutboxRow[] },
  ): TaskState
  append(taskId: TaskId, expectedRevision: number, events: readonly FusionEvent[]): TaskState
  putArtifact(taskId: TaskId, bytes: Uint8Array, mediaType: string): ArtifactRef
  putArtifacts(taskId: TaskId, items: readonly { bytes: Uint8Array; mediaType: string }[]): ArtifactRef[]
  readArtifact(taskId: TaskId, id: string): Uint8Array
  readArtifacts(taskId: TaskId, ids: readonly string[]): Uint8Array[]
  prepareOutbox(row: OutboxRow): OutboxRow
  advanceOutbox(taskId: TaskId, operationId: string, from: OutboxState, to: OutboxState, patch?: Partial<OutboxRow>): OutboxRow
  outbox(taskId: TaskId): readonly OutboxRow[]
  artifacts(taskId: TaskId): readonly ArtifactRecord[]
  readDocument(id: string): FusionDocument | undefined
  writeDocument(id: string, expectedRevision: number, value: unknown): number
  writeDocuments(rows: readonly { id: string; expectedRevision: number; value: unknown }[]): number[]
  listDocumentIds(prefix: string): string[]
  /**
   * Exclusive first claim of one deterministic acceptance-command invocation. Returns false when
   * another process already holds it; a false return only means the claim exists, and the caller
   * must read the invocation's persisted evidence rather than launching the command again. A
   * claim is never released and never deleted: without terminal evidence the run is recovering.
   */
  claimCheckRun(key: string): boolean
}
