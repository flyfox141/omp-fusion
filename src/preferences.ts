import { getAgentDir } from '@oh-my-pi/pi-coding-agent'
import { readFileSync, mkdirSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export type Language = 'en' | 'zh'
type Preferences = { lead?: string; sidekick?: string; language?: Language }
let language: Language = 'en'
export function bi(zh: string, en: string) {
  return language === 'zh' ? zh : en
}
function read(): Preferences {
  try {
    const value = JSON.parse(readFileSync(join(getAgentDir(), 'fusion.json'), 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new SyntaxError('Expected an object')
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}
export function load(): Preferences | undefined {
  let settings: Preferences
  try {
    settings = read()
  } catch {
    language = 'en'
    return undefined
  }
  language = settings.language === 'zh' ? 'zh' : 'en'
  return settings
}
export function save(patch: Preferences) {
  const agent = getAgentDir(),
    file = join(agent, 'fusion.json'),
    tmp = file + '.' + randomUUID() + '.tmp'
  const next = { ...read(), ...patch }
  mkdirSync(agent, { recursive: true })
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
  if (patch.language) language = patch.language
}
