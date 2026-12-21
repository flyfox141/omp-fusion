import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

export function sessionRoot(ctx: ExtensionContext) {
  // Cold revival preserves the shared artifact directory, not the child's session ID.
  return (
    ctx.localProtocolOptions?.getArtifactsDir?.() ??
    ctx.localProtocolOptions?.getSessionId?.() ??
    ctx.sessionManager.getSessionId()
  )
}

interface JobRow {
  id?: string
  type?: string
  status?: string
  agentUrlId?: string
  errorText?: string
}
interface WaitDetails {
  jobs?: JobRow[]
}

function jobKey(job: { id?: string; startTime?: number }, id: string) {
  const jobId = job.id || id
  return job.startTime === undefined ? jobId : jobId + ':' + job.startTime
}

// A successful agent:// write can return before OMP registers the resumed task.
// Let only an immediate wait cross that gap, otherwise it waits for an IRC reply.
const starting = new Map<string, (ctx: ExtensionContext) => void>()
export function registerWake(pi: ExtensionAPI, partner: () => string | undefined) {
  let until = 0
  let registrationUntil = 0
  let release: (() => void) | undefined
  // Active task jobs whose repeated long wait note was already delivered.
  const noted = new Set<string>()
  function reset() {
    until = registrationUntil = 0
    noted.clear()
    release?.()
  }
  pi.on('message_start', ({ message }, ctx) => {
    if (ctx.agent.kind === 'main' && message.role === 'user') noted.clear()
  })
  pi.on('turn_start', (_, ctx) => {
    if (ctx.agent.kind === 'sub' && ctx.agent.name === 'fusion-sidekick')
      starting.get(sessionRoot(ctx))?.(ctx)
  })
  pi.on('tool_result', (event, ctx) => {
    const id = partner()
    if (!id || ctx.agent.kind !== 'main') return
    if (event.toolName === 'write' && event.input.path === 'agent://' + id && !event.isError) {
      until = registrationUntil = Date.now() + 1000
      noted.clear()
    }
    if (event.toolName !== 'wait') return
    const details = event.details as WaitDetails | undefined
    const jobs = Array.isArray(details?.jobs) ? details.jobs : []
    const delivered = jobs.some(
      (job) => job.type === 'task' && (job.agentUrlId ?? job.id) === id && !!job.status && job.status !== 'running',
    )
    if (delivered) {
      noted.clear()
      const budget = jobs.find(
        (job) =>
          job.type === 'task' &&
          (job.agentUrlId ?? job.id) === id &&
          (job.status === 'failed' || job.status === 'cancelled') &&
          typeof job.errorText === 'string' &&
          job.errorText.includes('Soft request budget exceeded'),
      )
      if (budget) {
        return {
          additionalContext:
            'agent://' +
            id +
            ' was cancelled by its soft request budget before the run finished. Inspect history://' +
            id +
            ' and the workspace for its last checkpoint or partial report, then resume from that evidence ' +
            'with a narrower next step instead of assuming completion or resending the same request unchanged.',
        }
      }
    }
    if (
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
    if (
      event.isError ||
      !event.content.some(
        (part) => part.type === 'text' && part.text.startsWith('## Still Running ('),
      )
    )
      return
    const snapshot = ctx.getAsyncJobSnapshot()
    const active = snapshot?.running.filter((job) => job.type === 'task' && job.agentId === id) ?? []
    if (!active.length) return
    const keys = new Set(active.map((job) => jobKey(job, id)))
    for (const key of noted) if (!keys.has(key)) noted.delete(key)
    const matched = active.filter((job) =>
      event.content.some(
        (part) =>
          part.type === 'text' && part.text.includes('\n- `' + (job.id || id) + '` [task]'),
      ),
    )
    if (!matched.length || matched.every((job) => noted.has(jobKey(job, id)))) return
    for (const job of matched) noted.add(jobKey(job, id))
    return {
      additionalContext:
        'agent://' +
        id +
        ' is still working. This wait ended before delivery. Treat intermediate files and failing tests ' +
        'as provisional. Wait for the result before reporting ordinary defects, then check that each ' +
        'still exists. Forward changed requirements or urgent blockers immediately.',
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
