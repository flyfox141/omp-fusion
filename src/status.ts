import { bi } from './preferences.js'
import { settings, type ExtensionAPI, type ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { sessionRoot } from './wake.js'
import { cells, cut, transcript } from './transcript.js'
export interface RoleRun {
  running?: boolean
  since?: number
}
export interface StatusView {
  models: { lead: string; sidekick: string }
  roles: { lead?: RoleRun; sidekick?: RoleRun }
  spinner: string
  now: number
}
const BOLD = '\x1b[1m',
  DIM = '\x1b[2m',
  GREEN = '\x1b[32m',
  RESET = '\x1b[0m'
// OMP exports the merged settings reader, but not its two TUI setting handles.
export function animationInterval() {
  const raw = (key: string) =>
    settings.rawValue({ segments: ['tui', key], definition: {} } as unknown as Parameters<
      typeof settings.rawValue
    >[0])
  const interval = Number(raw('spinnerInterval') ?? process.env.PI_SPINNER_INTERVAL)
  if (interval === 0 || (Number.isInteger(interval) && interval >= 50)) return interval
  const motion = raw('motion') ?? process.env.PI_MOTION
  return motion === 'none' ? 0 : motion === 'reduced' ? 250 : 80
}
function elapsed(since: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return seconds < 60
    ? seconds + 's'
    : Math.floor(seconds / 60) + 'm' + String(seconds % 60).padStart(2, '0') + 's'
}
export function renderStatus(view: StatusView): string {
  function model(role: 'lead' | 'sidekick') {
    const name = view.models[role].split('/').at(-1)
    const run = view.roles[role]
    if (!run?.running) return DIM + name + RESET
    const frame = view.spinner
    const time = run.since === undefined ? '' : ' ' + DIM + '· ' + elapsed(run.since, view.now) + RESET
    return GREEN + BOLD + frame + RESET + ' ' + GREEN + BOLD + name + RESET + time
  }
  return [model('lead'), model('sidekick')].join(' · ')
}

interface Activity {
  id: string
  tool: string
  summary: string
  start: number
  end?: number
  failed?: boolean
}
interface Panel {
  todo?: { items: string[]; done: number }
  child: string
  since: number
  calls: Activity[]
  count: number
  lastActivity: number
  active: Set<string>
}
// OMP shares the imported module across factories. Child sessions inherit the local:// root.
const panels = new Map<string, (agent: ExtensionContext['agent'], model?: string) => Panel | undefined>()
function childPanel(ctx: ExtensionContext) {
  if (ctx.agent.kind !== 'sub' || ctx.agent.name !== 'fusion-sidekick') return
  const root = sessionRoot(ctx)
  return root ? panels.get(root)?.(ctx.agent) : undefined
}
function panelRows(
  panel: Panel,
  model: string,
  symbols: ExtensionContext['ui']['theme']['symbols'],
  now: number,
  width: number,
) {
  const running = symbols.symbol('status.running')
  const rows = [
    BOLD +
      running +
      ' Sidekick · ' +
      model.split('/').at(-1) +
      RESET +
      DIM +
      ' · ' +
      panel.count +
      bi(' 次调用 · ', panel.count === 1 ? ' call · ' : ' calls · ') +
      elapsed(panel.since, now) +
      RESET,
  ]
  const start = panel.todo ? Math.max(0, panel.calls.length - 2) : 0
  for (let i = start; i < panel.calls.length; i++) {
    const call = panel.calls[i]
    const mark =
      call.end === undefined
        ? '\x1b[36m' + running
        : call.failed
          ? '\x1b[31m' + symbols.symbol('status.error')
          : GREEN + symbols.symbol('status.success')
    const time =
      call.end === undefined
        ? DIM + bi('  执行中 ', '  running ') + elapsed(call.start, now) + RESET
        : DIM + '  ' + ((call.end - call.start) / 1000).toFixed(1) + 's' + RESET
    const head = mark + RESET + ' ' + call.tool.padEnd(8) + ' '
    rows.push(head + cut(call.summary, width - cells(head) - cells(time)) + time)
  }
  const quiet = elapsed(panel.lastActivity, now)
  if (panel.active.size === 0) {
    if (now - panel.lastActivity >= 60000)
      rows.push(
        bi('\x1b[33m暂无新工具活动 ', '\u001b[33mNo new tool activity for ') +
          quiet +
          bi(' · 可查看助手历史确认进度', ' · Check the partner history for progress') +
          RESET,
      )
    else if (panel.count) rows.push(DIM + bi('上次工具活动 ', 'Since last tool activity: ') + quiet + RESET)
  } else if (!panel.calls.some((c) => c.end === undefined))
    rows.push(DIM + bi('仍有工具执行中', 'Tools still running') + RESET)
  return rows.map((row) => (cells(row) <= width ? row : cut(row.replace(/\x1b\[[0-9;]*m/g, ''), width)))
}

export function registerStatus(
  pi: ExtensionAPI,
  partner: () => {
    lead?: string
    selected: string | null
    actual?: string
    id?: string
    statusBar: boolean
    live: boolean
  },
  setActual: (model: string) => void,
) {
  let timer: ReturnType<ExtensionContext['setInterval']> | undefined
  let previous: string | undefined,
    since: number | undefined,
    cadence: number | undefined,
    revision: number | undefined
  const waits = new Set<string>()
  // Local to the worker, including headless runs without a parent wait panel.
  let progress: { summary: string; calls: number; edited: boolean; reminded: boolean } | undefined
  pi.on('agent_end', () => {
    progress = undefined
  })
  pi.on('tool_result', (event, ctx) => {
    if (!progress || event.isError || ctx.agent.kind !== 'sub' || ctx.agent.name !== 'fusion-sidekick') return
    const tool = event.toolName
    if (tool === 'sidekick_todo' || tool === 'wait') return
    if (tool === 'edit' || tool === 'write') {
      if (typeof event.input.path === 'string' && /^agent:\/\//i.test(event.input.path)) return
      progress.edited = true
    }
    // A shell call after edits is a chance to check progress, not proof of completion.
    const checkpoint = tool === 'bash' && progress.edited && !progress.reminded
    if (++progress.calls < 10 && !checkpoint) return
    progress.calls = 0
    progress.reminded = true
    return {
      additionalContext:
        `Fusion: sidekick_todo still shows ${progress.summary}. Update it if a step is complete. ` +
        'Otherwise keep working. Before delivery, reconcile verified steps and report any unfinished work.',
    }
  })
  const z = pi.zod
  pi.registerTool({
    name: 'sidekick_todo',
    label: 'Sidekick Todo',
    hidden: true,
    loadMode: 'essential',
    approval: 'read',
    description:
      'Report your ordered steps (1–5 short items) and number of completed steps. ' +
      'Send the full list on each change. The next item is current.',
    parameters: z.object({ items: z.array(z.string()), done: z.number() }),
    async execute(_id, { items, done }: { items: string[]; done: number }, _signal, _update, ctx) {
      if (ctx.agent.kind !== 'sub' || ctx.agent.name !== 'fusion-sidekick') throw new Error('Sidekick only')
      const steps = items.map((item) => cut(item.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim(), 100))
      if (
        !steps.length ||
        steps.length > 5 ||
        steps.some((item) => !item) ||
        !Number.isInteger(done) ||
        done < 0 ||
        done > steps.length
      )
        throw new Error('Use 1–5 nonempty steps and a valid completed count.')
      const summary = `${done}/${steps.length}`
      progress = done === steps.length ? undefined : { summary, calls: 0, edited: false, reminded: false }
      const live = childPanel(ctx)
      const details = { items: steps, done }
      if (live) live.todo = details
      return { content: [{ type: 'text', text: summary }], details }
    },
  })
  const inline = transcript(pi)
  let anchor: string | undefined,
    docked = false
  let panel: Panel | undefined, root: string | undefined, lastRows: string | undefined
  let lastTodo: Panel['todo']
  let lastTheme: ExtensionContext['ui']['theme'] | undefined
  let owner: ExtensionContext | undefined
  function currentPanel(agent: ExtensionContext['agent'], model?: string) {
    if (!owner || owner.agent.id !== agent.parentId || partner().id !== agent.id) return
    if (model) setActual(model)
    // A parked child can wake after wait has stopped the parent's refresh timer.
    refresh(owner)
    return panel
  }
  function hidePanel(ctx: ExtensionContext) {
    if (!panel) return
    panel = undefined
    lastRows = undefined
    anchor = undefined
    inline.detach(ctx)
    if (docked) ctx.ui.setWidget('fusion-live', undefined)
    docked = false
  }
  function showPanel(ctx: ExtensionContext, id: string, start: number, model: string, now: number) {
    if (!panel || panel.child !== id || panel.since !== start) {
      hidePanel(ctx)
      panel = { child: id, since: start, calls: [], count: 0, lastActivity: start, active: new Set() }
    }
    const wait = Array.from(waits).at(-1)
    if (!wait) {
      if (docked) ctx.ui.setWidget('fusion-live', undefined)
      docked = false
      anchor = undefined
      lastRows = undefined
      return
    }
    const live = panel
    const rows = panelRows(live, model, ctx.ui.theme.symbols, now, 120)
    const text = rows.join('\n')
    if (text === lastRows && anchor === wait && lastTodo === live.todo && lastTheme === ctx.ui.theme) return
    lastTheme = ctx.ui.theme
    lastTodo = live.todo
    anchor = wait
    lastRows = text
    if (inline.display(ctx, wait, live, rows)) {
      if (docked) ctx.ui.setWidget('fusion-live', undefined)
      docked = false
      return
    }
    docked = true
    ctx.ui.setWidget(
      'fusion-live',
      () => ({
        render: (width: number) =>
          inline.widgetRows(ctx, panelRows(live, model, ctx.ui.theme.symbols, now, width), width),
      }),
      { placement: 'aboveEditor' },
    )
  }
  function clear(ctx: ExtensionContext) {
    if (root && panels.get(root) === currentPanel) panels.delete(root)
    root = undefined
    owner = undefined
    hidePanel(ctx)
    if (timer !== undefined) ctx.clearTimer(timer)
    timer = undefined
    if (previous !== undefined) ctx.ui.setStatus('fusion', undefined)
    previous = undefined
    since = undefined
    waits.clear()
    inline.clear(ctx)
  }
  function refresh(ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main' || ctx.mode !== 'tui') return
    const { selected, actual, id, statusBar, live } = partner()
    if (!selected) return clear(ctx)
    if (!root && id) {
      root = sessionRoot(ctx)
      owner = ctx
      panels.set(root, currentPanel)
    }
    const job = id
      ? ctx.getAsyncJobSnapshot()?.running.find((j) => j.type === 'task' && j.agentId === id)
      : undefined
    const working = !!job
    if (cadence === undefined || revision !== settings.revision) {
      revision = settings.revision
      const next = animationInterval()
      if (timer !== undefined && cadence !== next) {
        ctx.clearTimer(timer)
        timer = undefined
      }
      cadence = next
    }
    const now = Date.now()
    const tick = cadence ? Math.floor(now / cadence) : 0
    const { activityFrames } = ctx.ui.theme.symbols
    if (live && job && id) showPanel(ctx, id, job.startTime, actual ?? selected, now)
    else hidePanel(ctx)
    const lead = since !== undefined && waits.size === 0
    const text = !statusBar
      ? undefined
      : renderStatus({
          models: {
            lead: partner().lead ?? ctx.models.current()?.id ?? bi('未知', 'unknown'),
            sidekick: actual ?? selected,
          },
          roles: { lead: { running: lead, since }, sidekick: { running: working, since: job?.startTime } },
          spinner: activityFrames[tick % activityFrames.length],
          now,
        })
    if (text !== previous) ctx.ui.setStatus('fusion', text)
    previous = text
    if ((statusBar && (lead || working)) || (live && working && waits.size)) {
      timer ??= ctx.setInterval(() => refresh(ctx), cadence || 200)
    } else if (timer !== undefined) {
      ctx.clearTimer(timer)
      timer = undefined
    }
  }
  pi.on('turn_start', (_, ctx) => {
    since = Date.now()
    refresh(ctx)
  })
  pi.on('turn_end', (_, ctx) => {
    since = undefined
    refresh(ctx)
  })
  pi.on('tool_execution_start', ({ toolName, args, toolCallId, intent }, ctx) => {
    if (toolName === 'sidekick_todo') return
    if (ctx.agent.kind === 'sub') {
      const live = childPanel(ctx)
      if (!live) return
      const input = args as { path?: unknown; i?: unknown }
      const value = input?.path ?? intent ?? input?.i
      const summary =
        typeof value === 'string'
          ? value
              .slice(0, 240)
              .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
              .trim()
          : ''
      if (live.calls.length === 6) live.calls.shift()
      live.count++
      live.active.add(toolCallId)
      live.lastActivity = Date.now()
      live.calls.push({ tool: toolName, id: toolCallId, summary, start: live.lastActivity })
      return
    }
    if (toolName === 'wait') waits.add(toolCallId)
    refresh(ctx)
  })
  pi.on('tool_execution_end', ({ toolName, toolCallId, isError }, ctx) => {
    if (toolName === 'sidekick_todo') return
    if (ctx.agent.kind === 'sub') {
      const live = childPanel(ctx)
      if (!live) return
      live.active.delete(toolCallId)
      live.lastActivity = Date.now()
      const call = live.calls.find((row) => row.id === toolCallId)
      if (call) {
        call.end = Date.now()
        call.failed = isError
      }
      return
    }
    if (toolName === 'wait') {
      waits.delete(toolCallId)
      inline.finish(ctx, toolCallId, elapsed)
    }
    refresh(ctx)
  })
  pi.on('message_end', ({ message }, ctx) => {
    if (message.role !== 'assistant') return
    if (ctx.agent.kind === 'sub' && ctx.agent.name === 'fusion-sidekick') {
      panels.get(sessionRoot(ctx))?.(ctx.agent, message.provider + '/' + message.model)
    }
  })
  pi.on('session_shutdown', (_, ctx) => clear(ctx))
  return { clear, refresh }
}
