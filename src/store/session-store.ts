import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ArtifactRef, FusionEvent, OutboxRow, OutboxState, TaskId } from '../core/contracts.js'
import { ArtifactId } from '../core/contracts.js'
import { sha256Hex } from '../core/digest.js'
import { EVENT_CONFLICT, FLUSH_FAILED, FusionError, REVISION_CONFLICT } from '../core/errors.js'
import { reduce, reduceAll } from '../core/task/reducer.js'
import type { PersistedTask, TaskState } from '../core/task/state.js'
import type { ArtifactRecord, FusionDocument, FusionStore } from '../core/task/store.js'

export const FUSION_EVENT_ENTRY = 'omp-model-fusion.event'

export interface EventLog {
  /** Fusion events on the current branch, in append order. */
  events(): readonly FusionEvent[]
  /** Persist one event into the session; called only after the reducer accepted it. */
  append(event: FusionEvent): void
}

interface TaskRow {
  persisted: PersistedTask
  artifacts: ArtifactRecord[]
}

function writeAtomic(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, data)
    renameSync(tmp, path)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
    throw new FusionError(FLUSH_FAILED, error instanceof Error ? error.message : 'flush failed')
  }
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return fallback }
}

/**
 * FusionStore whose events live only in the session log (so a branch switch shows
 * exactly that branch's history) and whose outbox, documents and artifacts are
 * files under `dir`. The projection is rebuilt from the log on construction and
 * on `reload()`.
 */
export class SessionFusionStore implements FusionStore {
  #tasks = new Map<TaskId, TaskRow>()
  #documents = new Map<string, FusionDocument>()

  constructor(readonly dir: string, readonly log: EventLog) {
    this.reload()
  }

  reload(): void {
    this.#tasks = new Map()
    this.#documents = new Map()
    const grouped = new Map<TaskId, FusionEvent[]>()
    for (const event of this.log.events()) {
      const list = grouped.get(event.taskId) ?? []
      list.push(event)
      grouped.set(event.taskId, list)
    }
    for (const [taskId, events] of grouped) {
      let state: TaskState
      try { state = reduceAll(events) } catch { continue }
      const taskDir = this.#taskDir(taskId)
      this.#tasks.set(taskId, {
        persisted: { state, events, outbox: readJson<OutboxRow[]>(join(taskDir, 'outbox.json'), []) },
        artifacts: this.#readArtifacts(taskId),
      })
    }
    const docsDir = join(this.dir, 'documents')
    if (existsSync(docsDir)) {
      for (const file of readdirSync(docsDir).filter(name => name.endsWith('.json')).sort()) {
        const doc = readJson<FusionDocument | null>(join(docsDir, file), null)
        if (doc && typeof doc.revision === 'number') this.#documents.set(decodeURIComponent(file.slice(0, -5)), doc)
      }
    }
  }

  /** The events of a task on the current branch, in append order. */
  replayEvents(taskId: TaskId): readonly FusionEvent[] {
    return this.#require(taskId).persisted.events
  }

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
    this.log.append(event)
    this.#tasks.set(event.taskId, { persisted: { state, events: [event], outbox: [] }, artifacts: [] })
    this.#flushOutbox(event.taskId)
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
    this.#flushOutbox(taskId)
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
    const dir = join(this.#taskDir(taskId), 'artifacts')
    mkdirSync(dir, { recursive: true })
    return items.map(({ bytes, mediaType }) => {
      const digest = sha256Hex(bytes)
      const storageRef = join(dir, digest)
      if (!existsSync(storageRef)) writeAtomic(storageRef, bytes)
      const record: ArtifactRecord = { id: ArtifactId(digest), digest, ownerTaskId: taskId, mediaType, bytes: bytes.byteLength, storageRef }
      row.artifacts = [...row.artifacts.filter(item => item.digest !== digest), record]
      this.#flushArtifacts(taskId)
      return record
    })
  }

  readArtifact(taskId: TaskId, id: string): Uint8Array {
    return this.readArtifacts(taskId, [id])[0]!
  }

  readArtifacts(taskId: TaskId, ids: readonly string[]): Uint8Array[] {
    const row = this.#require(taskId)
    return ids.map(id => {
      const record = row.artifacts.find(item => item.id === id)
      if (!record) throw new FusionError(EVENT_CONFLICT, `unknown artifact ${id}`)
      return new Uint8Array(readFileSync(record.storageRef))
    })
  }

  prepareOutbox(row: OutboxRow): OutboxRow {
    const task = this.#require(row.taskId)
    const existing = task.persisted.outbox.find(item => item.operationId === row.operationId)
    if (existing) return existing
    task.persisted = { ...task.persisted, outbox: [...task.persisted.outbox, { ...row, state: 'prepared' }] }
    this.#flushOutbox(row.taskId)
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
    this.#flushOutbox(taskId)
    return this.outbox(taskId).find(row => row.operationId === operationId)!
  }

  outbox(taskId: TaskId): readonly OutboxRow[] {
    return this.#require(taskId).persisted.outbox
  }

  artifacts(taskId: TaskId): readonly ArtifactRecord[] {
    return this.#require(taskId).artifacts
  }

  readDocument(id: string): FusionDocument | undefined {
    const path = join(this.dir, 'documents', `${encodeURIComponent(id)}.json`)
    const onDisk = existsSync(path) ? readJson<FusionDocument | null>(path, null) : null
    const held = this.#documents.get(id)
    // The disk copy is authoritative when it moved past the map: another process wrote the
    // document (a check receipt, a claim record) that this instance has not seen yet.
    if (onDisk && typeof onDisk.revision === 'number' && onDisk.revision > (held?.revision ?? 0)) {
      this.#documents.set(id, onDisk)
      return onDisk
    }
    return held ?? (onDisk && typeof onDisk.revision === 'number' ? onDisk : undefined)
  }

  /** The claim is a file created exactly once; two stores on one directory cannot both hold it. */
  claimCheckRun(key: string): boolean {
    const dir = join(this.dir, 'checks-claims')
    mkdirSync(dir, { recursive: true })
    try {
      writeFileSync(join(dir, `${encodeURIComponent(key)}.json`), `${JSON.stringify({ key, at: new Date().toISOString() })}\n`, { flag: 'wx' })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  }

  writeDocument(id: string, expectedRevision: number, value: unknown): number {
    return this.writeDocuments([{ id, expectedRevision, value }])[0]!
  }

  writeDocuments(rows: readonly { id: string; expectedRevision: number; value: unknown }[]): number[] {
    const dir = join(this.dir, 'documents')
    mkdirSync(dir, { recursive: true })
    return rows.map(({ id, expectedRevision, value }) => {
      const prior = this.#documents.get(id)?.revision ?? 0
      if (prior !== expectedRevision) throw new FusionError(REVISION_CONFLICT, `document ${id} is at revision ${prior}, not ${expectedRevision}`)
      const revision = prior + 1
      this.#documents.set(id, { revision, value })
      writeAtomic(join(dir, `${encodeURIComponent(id)}.json`), `${JSON.stringify({ revision, value })}\n`)
      return revision
    })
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
      this.log.append(event)
      nextEvents.push(event)
    }
    return { state, events: nextEvents, outbox }
  }

  #taskDir(taskId: TaskId): string {
    return join(this.dir, 'tasks', encodeURIComponent(taskId))
  }

  #flushOutbox(taskId: TaskId): void {
    const dir = this.#taskDir(taskId)
    mkdirSync(dir, { recursive: true })
    writeAtomic(join(dir, 'outbox.json'), `${JSON.stringify(this.#require(taskId).persisted.outbox)}\n`)
  }

  #flushArtifacts(taskId: TaskId): void {
    const dir = this.#taskDir(taskId)
    mkdirSync(dir, { recursive: true })
    writeAtomic(join(dir, 'artifacts.json'), `${JSON.stringify(this.#require(taskId).artifacts)}\n`)
  }

  #readArtifacts(taskId: TaskId): ArtifactRecord[] {
    return readJson<ArtifactRecord[]>(join(this.#taskDir(taskId), 'artifacts.json'), [])
  }

  #require(taskId: TaskId): TaskRow {
    const row = this.#tasks.get(taskId)
    if (!row) throw new FusionError(EVENT_CONFLICT, `unknown task ${taskId}`)
    return row
  }
}
