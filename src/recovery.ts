import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { sessionRoot } from './wake.js'
import { bi } from './preferences.js'

const KEY = 'omp-fusion-lite.recovery'
const scripts = [
  /\p{Script=Han}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Arabic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Hebrew}/u,
  /\p{Script=Hangul}/u,
  /\p{Script=Hiragana}/u,
  /\p{Script=Katakana}/u,
  /\p{Script=Georgian}/u,
  /\p{Script=Devanagari}/u,
]
export function corrupted(raw: string) {
  if (raw.length < 256) return false
  const text = raw.replace(/^ *(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^ *\1 *$/gm, '').trim()
  if (text.length < 256) return false
  if (
    text.includes('�') &&
    text.indexOf('�') !== text.lastIndexOf('�') &&
    scripts.filter((re) => re.test(text)).length >= 5
  )
    return true
  // Repeated prose must dominate the answer, so separators and ordinary tables don't count.
  const loop = /(\p{L}[\p{L} ,，]{5,62}[.!?。！？]\s*)\1{15,}/u.exec(text)
  return !!loop && loop[0].length > text.length * 0.85 && new Set(loop[1]).size >= 5
}
type State = { enabled: boolean; retired: string[]; phase: 'idle' | 'ready' | 'retry' | 'halted' }
const initial = (): State => ({ enabled: true, retired: [], phase: 'idle' })
type Owner = { parent: string; finish: (id: string, text: string) => string | undefined }
const owners = new Map<string, Owner>()
export function registerRecovery(
  pi: ExtensionAPI,
  current: () => string | undefined,
  detach: () => void,
  isPending: () => boolean,
) {
  let state = initial(),
    root: string | undefined,
    owner: Owner | undefined
  function save(phase: State['phase'], retire?: string) {
    state = { ...state, phase, retired: retire ? [...state.retired, retire] : state.retired }
    pi.appendEntry(KEY, state)
  }
  function release() {
    if (root && owners.get(root) === owner) owners.delete(root)
    root = undefined
    owner = undefined
  }
  function busy(ctx: ExtensionContext, id?: string) {
    return !!id && ctx.getAsyncJobSnapshot()?.running.some((j) => j.type === 'task' && j.agentId === id)
  }
  function attach(ctx: ExtensionContext, enabled: boolean) {
    release()
    if (!enabled) return
    root = sessionRoot(ctx)
    owner = {
      parent: ctx.agent.id,
      finish(id, text) {
        if (!state.enabled || current() !== id || !text.trim()) return
        if (!corrupted(text)) {
          if (state.phase === 'retry') {
            save('idle')
            ctx.ui.notify(
              bi('助手已恢复，新会话已返回回复', 'Sidekick recovered · fresh reply received'),
              'info',
            )
          }
          return
        }
        const exhausted = state.phase === 'retry' || state.phase === 'halted'
        save(exhausted ? 'halted' : 'ready', id)
        detach()
        ctx.ui.notify(
          bi('检测到助手乱码，已隔离 ' + id, 'Corrupt Sidekick output isolated · ' + id) +
            ' · ' +
            (exhausted
              ? bi('停止重试', 'retry limit reached')
              : bi('检查成果后可重建一次', 'one fresh attempt available')),
          'warning',
        )
        return (
          '[Fusion recovery] Unreadable final reply from ' +
          id +
          ' quarantined. Do not resume it or trust completion. Confirm the writer stopped, inspect the ' +
          'shared files and verify completed work. Never replay completed actions. ' +
          (exhausted
            ? 'Retry exhausted. Do not spawn again. Please take over remaining work or report the blocker.'
            : 'If work remains, use native task once with agent fusion-sidekick and a fresh name ' +
              'SidekickRecovery. Give it only the original requirements and remaining work. ' +
              'Otherwise finish directly.')
        )
      },
    }
    owners.set(root, owner)
  }
  pi.on('assistant_message', ({ message }, ctx) => {
    if (
      ctx.agent.kind !== 'sub' ||
      ctx.agent.name !== 'fusion-sidekick' ||
      message.stopReason !== 'stop' ||
      message.content.some((p) => p.type === 'toolCall')
    )
      return
    const target = owners.get(sessionRoot(ctx))
    if (!target || target.parent !== ctx.agent.parentId) return
    const text = message.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n')
    const notice = target.finish(ctx.agent.id, text)
    if (!notice) return
    pi.appendEntry(KEY + '.original', { text })
    let first = true
    return {
      content: message.content.map((p) => {
        if (p.type !== 'text') return p
        const replacement = first ? notice : ''
        first = false
        return { ...p, text: replacement }
      }),
    }
  })
  function denial(ctx: ExtensionContext) {
    if (state.phase === 'idle') return
    if (state.phase === 'ready')
      return busy(ctx, state.retired.at(-1))
        ? 'Wait for the prior Sidekick to stop before replacing it.'
        : undefined
    return 'One Sidekick recovery attempt already used. Check the current job and take over if stopped.'
  }
  pi.on('tool_call', (event, ctx) => {
    if (!owner || ctx.agent.kind !== 'main') return
    if (event.toolName === 'task' && state.phase !== 'idle') {
      const input = event.input as { agent?: string; tasks?: { agent?: string }[] }
      const tasks = input.tasks ?? [input]
      if (tasks.length && tasks.every((t) => t.agent === 'fusion-sidekick')) {
        const reason = denial(ctx) ?? (tasks.length > 1 ? 'Send only one replacement Sidekick.' : undefined)
        if (reason) return { block: true, reason }
      }
    }
    if (event.toolName !== 'write') return
    if (state.retired.some((id) => event.input.path === 'agent://' + id))
      return {
        block: true,
        reason:
          'Retired Sidekick. Do not wake this context. Check current files and use the active partner or a ' +
          'fresh task if needed.',
      }
  })
  pi.on('message_start', ({ message }, ctx) => {
    if (
      message.role === 'user' &&
      owner &&
      ctx.agent.kind === 'main' &&
      state.phase !== 'idle' &&
      !isPending() &&
      !busy(ctx, current()) &&
      !busy(ctx, state.retired.at(-1))
    )
      save('idle')
  })
  pi.on('session_shutdown', release)
  return {
    restore(data?: unknown) {
      state = data ? (data as State) : initial()
    },
    attach,
    enabled: () => state.enabled,
    retired: (id?: string) => !!id && state.retired.includes(id),
    guard(ctx: ExtensionContext) {
      const reason = denial(ctx)
      if (reason) return { block: true, reason }
    },
    accepted() {
      if (state.phase === 'ready') save('retry')
    },
    restart(ctx: ExtensionContext, pending: boolean) {
      const id = current()
      if (pending || busy(ctx, id) || busy(ctx, state.retired.at(-1)))
        return ctx.ui.notify(
          bi(
            '请先等待助手停止或在 Agent Hub 取消',
            'Wait for Sidekick to stop or cancel it in Agent Hub first.',
          ),
          'warning',
        )
      save('idle', id)
      detach()
      ctx.ui.notify(
        bi('下次派发将使用全新助手，保留已有文件', 'Next dispatch starts a fresh Sidekick. Files preserved.'),
        'info',
      )
    },
    configure(on: boolean) {
      state = { ...state, enabled: on }
      save(state.phase)
    },
  }
}
