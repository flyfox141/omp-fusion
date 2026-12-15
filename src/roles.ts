import { settings, type ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { load, save } from './preferences.js'
import { isVirtual } from './provider.js'

const names = ['lead', 'sidekick'] as const
type Pair = Partial<Record<(typeof names)[number], string | undefined>>
export interface ResolvedRole {
  model: NonNullable<ReturnType<ExtensionContext['models']['current']>>
  id: string
  effort?: string
  selector: string
}
const suffix = /:(auto|inherit|off|minimal|low|medium|high|xhigh|max)$/
export function readRoles() {
  return {
    lead: settings.getModelRole('lead') ?? settings.getModelRole('task'),
    sidekick: settings.getModelRole('sidekick') ?? settings.getModelRole('smol'),
  }
}
export function resolveRole(ctx: ExtensionContext, spec?: string): ResolvedRole | undefined {
  if (!spec) return
  const model = ctx.models.resolve(spec)
  if (!model || isVirtual(model)) return
  const id = model.provider + '/' + model.id
  const effort = spec === id ? undefined : suffix.exec(spec)?.[1]
  return { model, id, effort, selector: effort ? id + ':' + effort : id }
}
export async function writeRoles(pair: Pair) {
  for (const name of names) if (name in pair) settings.setModelRole(name, pair[name])
  await settings.flush()
}
export async function migratePair() {
  const previous = load()
  if (!previous?.lead && !previous?.sidekick) return
  const missing: Pair = {}
  for (const name of names)
    if (previous[name] && !settings.getGlobalModelRole(name)) missing[name] = previous[name]
  await writeRoles(missing)
  for (const name of names)
    if (previous[name] && !settings.getGlobalModelRole(name)) throw Error('Role migration failed')
  save({ lead: undefined, sidekick: undefined })
}
