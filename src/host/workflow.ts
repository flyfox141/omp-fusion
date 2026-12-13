import type { Role } from '../core/contracts.js'

export interface ProgressWindow {
  schemaVersion: 1
  milestone: string
  recent: string[]
  tinyRead?: { path: string; count: number }
}
export interface ProgressObservation {
  milestone: string
  fingerprint?: string
  tinyPath?: string
  role: Role
}

/** Results, not model explanations, drive this bounded and persistable detector. */
export function advanceProgress(previous: ProgressWindow | undefined, observation: ProgressObservation): { window: ProgressWindow; stalled: boolean } {
  const prior = previous?.milestone === observation.milestone ? previous : undefined
  const recent = [...(prior?.recent ?? []), observation.fingerprint ?? ''].slice(-8)
  const tinyRead = observation.tinyPath ? { path: observation.tinyPath,
    count: prior?.tinyRead?.path === observation.tinyPath ? prior.tinyRead.count + 1 : 1 } : undefined
  return { window: { schemaVersion: 1, milestone: observation.milestone, recent, ...(tinyRead ? { tinyRead } : {}) },
    stalled: Boolean(observation.fingerprint && recent.filter(item => item === observation.fingerprint).length >= 3
      || tinyRead && tinyRead.count >= (observation.role === 'lead' ? 12 : 32)) }
}

