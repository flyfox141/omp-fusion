import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

export function sessionRoot(ctx: ExtensionContext) {
  // Cold revival preserves the shared artifact directory, not the child's session ID.
  return (
    ctx.localProtocolOptions?.getArtifactsDir?.() ??
    ctx.localProtocolOptions?.getSessionId?.() ??
    ctx.sessionManager.getSessionId()
  )
}

// A successful agent:// write can return before OMP registers the resumed task.
// Let only an immediate wait cross that gap, otherwise it waits for an IRC reply.
const starting = new Map<string, (ctx: ExtensionContext) => void>()
export function registerWake(pi: ExtensionAPI, partner: () => string | undefined) {
  let until = 0
  let registrationUntil = 0
  let release: (() => void) | undefined
  function reset() {
    until = registrationUntil = 0
    release?.()
  }
  pi.on('turn_start', (_, ctx) => {
    if (ctx.agent.kind === 'sub' && ctx.agent.name === 'fusion-sidekick')
      starting.get(sessionRoot(ctx))?.(ctx)
  })
  pi.on('tool_result', (event, ctx) => {
    const id = partner()
    if (!id || ctx.agent.kind !== 'main') return
    if (event.toolName === 'write' && event.input.path === 'agent://' + id) {
      if (!event.isError) until = registrationUntil = Date.now() + 1000
    }
    if (
      event.toolName === 'wait' &&
      !event.isError &&
      event.content.some(
        (part) =>
          part.type === 'text' &&
          part.text.startsWith('## Still Running (') &&
          part.text.includes('\n- \x60' + id + '\x60 [task]'),
      ) &&
      ctx.getAsyncJobSnapshot()?.running.some((job) => job.type === 'task' && job.agentId === id)
    ) {
      return {
        additionalContext:
          'agent://' +
          id +
          ' is still working. This wait ended before delivery. Treat intermediate files and failing tests ' +
          'as provisional. Wait for the result before reporting ordinary defects, then check that each ' +
          'still exists. Forward changed requirements or urgent blockers immediately.',
      }
    }
    if (
      event.toolName === 'wait' &&
      event.content.some(
        (part) =>
          part.type === 'text' && part.text.includes('`' + id + '` finished its turn without replying.'),
      )
    ) {
      return {
        additionalContext:
          'The Sidekick task result may arrive separately. Check agent://' +
          id +
          ' and compare it to the current request. If unclear, inspect history://' +
          id +
          ' before retrying. Do not repeat completed edits.',
      }
    }
  })
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName !== 'wait' || ctx.agent.kind !== 'main' || !until) return
    const remaining = until - Date.now(),
      id = partner()
    until = 0
    if (!id || remaining <= 0 || ctx.getAsyncJobSnapshot()?.running.some((job) => job.agentId === id)) return
    const root = sessionRoot(ctx)
    return new Promise<void>((resolve) => {
      const started = (child: ExtensionContext) => {
        if (child.agent.id === id && child.agent.parentId === ctx.agent.id) finish()
      }
      function finish() {
        if (starting.get(root) === started) starting.delete(root)
        ctx.clearTimer(timer)
        release = undefined
        resolve()
      }
      const timer = ctx.setTimeout(finish, remaining)
      release = finish
      starting.set(root, started)
    })
  })
  pi.on('session_clear', reset)
  return { reset, pending: () => Date.now() < registrationUntil }
}
