import type { Api, Model } from '@oh-my-pi/pi-ai'
import { FUSION_MODEL, FUSION_PROVIDER, isFusionModel } from './provider.js'

/** The Lead's own tools. Everything absent here is refused by the gate as well as by the active-tool list. */
export const FUSION_TOOLS = [
  'fusion_delegate',
  'fusion_explore',
  'fusion_delegate_text',
  'fusion_wait',
  'fusion_review_result',
  'fusion_rework',
  'fusion_takeover',
  'fusion_submit_result',
  'fusion_read_evidence',
  'fusion_read_state',
  'fusion_finish_direct',
] as const

export const LEAD_TOOLS: readonly string[] = [
  'read', 'grep', 'glob', 'find', 'web_search', 'ask', 'todo', 'wait',
  // Read-only shell override.
  'bash',
  // Only agent://<bound sidekick> with the frozen rework text; the gate enforces it.
  'write',
  // Only with a pending dispatch; the gate rewrites the assignment.
  'task',
  ...FUSION_TOOLS,
]

/** Added to the Lead's whitelist while a Host-unlocked takeover is active. */
export const TAKEOVER_TOOLS: readonly string[] = ['edit', 'write']

/** Added to the Lead's whitelist while an open confined work order declares a scope. */
export const LEAD_EDIT_TOOLS: readonly string[] = ['edit']

/** The one-line reminder after the Lead edits a file itself instead of delegating. */
export const LEAD_EDIT_REMINDER = 'You edited a file directly instead of delegating. Implementation and verification are delegated by default; the Lead edits itself only for a change that is trivially small (one or two turns) or correctness-critical (data analysis and measurement, eval harnesses, data-pipeline configuration).'

export interface NoticeState { announced?: boolean; reminded?: boolean }

/** True exactly once per switch into Fusion; leaving Fusion resets the switch. */
export function takeFusionNotice(state: NoticeState, fusion: boolean): boolean {
  if (!fusion) { state.announced = false; return false }
  if (state.announced) return false
  state.announced = true
  return true
}

/** The reminder copy after the Lead's first direct edit in this session, then undefined. */
export function takeLeadEditReminder(state: NoticeState, edited: boolean): string | undefined {
  if (!edited || state.reminded) return undefined
  state.reminded = true
  return LEAD_EDIT_REMINDER
}

/** A file edit of the Lead's own: every `edit`, and a `write` that is not the rework delivery to an agent. */
export function isLeadFileEdit(toolName: string, path: unknown): boolean {
  if (toolName === 'edit') return true
  return toolName === 'write' && !(typeof path === 'string' && path.startsWith('agent://'))
}

export interface ModelQuery {
  resolve(spec: string): Model<Api> | undefined
  current(): Model<Api> | undefined
}

export interface RoleOverrides {
  lead?: string
  sidekick?: string
}

export interface RoleModels {
  lead?: Model<Api>
  sidekick?: Model<Api>
  leadSpec: string
  sidekickSpec: string
}

function resolveRole(models: ModelQuery, spec: string): Model<Api> | undefined {
  const model = models.resolve(spec)
  // A role that points back at Fusion would recurse through the forwarder.
  return model && !isFusionModel(model) ? model : undefined
}

interface PickedRole {
  model?: Model<Api>
  /** The spec in effect: the override, else the role that resolved, else the untouched primary name. */
  spec: string
}

/**
 * The override wins outright; otherwise the primary role, then the fallback role. An override
 * that does not resolve stays unresolved, so the Lead reports the misconfiguration instead of
 * silently running a different model than the one configured.
 */
function pickRole(models: ModelQuery, override: string | undefined, primary: string, fallback: string): PickedRole {
  if (override) return { model: resolveRole(models, override), spec: override }
  const first = resolveRole(models, primary)
  if (first) return { model: first, spec: primary }
  return { model: resolveRole(models, fallback), spec: fallback }
}

/** lead = override ?? @lead ?? @task; sidekick = override ?? @sidekick ?? @smol. */
export function resolveRoles(models: ModelQuery, overrides: RoleOverrides = {}): RoleModels {
  const lead = pickRole(models, overrides.lead, '@lead', '@task')
  const sidekick = pickRole(models, overrides.sidekick, '@sidekick', '@smol')
  return { lead: lead.model, sidekick: sidekick.model, leadSpec: lead.spec, sidekickSpec: sidekick.spec }
}

/** The stable identity of a resolved role, for change detection between resolutions. */
export function roleIdentity(model: Model<Api> | undefined): string | undefined {
  return model ? `${model.provider}/${model.id}` : undefined
}

/** Two resolutions differ when a role's model identity or the spec in effect changed. */
export function rolesEqual(a: RoleModels, b: RoleModels): boolean {
  return roleIdentity(a.lead) === roleIdentity(b.lead)
    && roleIdentity(a.sidekick) === roleIdentity(b.sidekick)
    && a.leadSpec === b.leadSpec
    && a.sidekickSpec === b.sidekickSpec
}


/** Fusion is active in the main session while the session model is the pseudo-model. */
export function isActive(agent: { kind: string }, models: ModelQuery): boolean {
  return agent.kind === 'main' && isFusionModel(models.current())
}

export { FUSION_MODEL, FUSION_PROVIDER }
