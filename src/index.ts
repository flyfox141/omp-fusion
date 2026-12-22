import { normalize } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { registerKeepalive } from './keepalive.js'
import { bi, load, save } from './preferences.js'
import { completions, help, visibility } from './menu.js'
import { leadGuidance } from './guidance.js'
import { registerStatus } from './status.js'
import { registerWake, sessionRoot } from './wake.js'
import { leadCache, usageReport } from './usage.js'
import { isFusion, isVirtual, registerFusion } from './provider.js'
import { report } from './reports.js'
import { registerRecovery } from './recovery.js'
import { migratePair, readRoles, resolveRole, writeRoles, type ResolvedRole } from './roles.js'

const capabilities = [
  'contextWindow', 'maxTokens', 'maxContextWindow', 'input', 'imageCountBudget', 'imageInputDecoder',
  'snapcompactShape', 'tokenizer', 'supportsTools', 'reasoning', 'thinking', 'promptCache', 'cost',
] as const

interface TaskRow {
  index: number
  agent: string
  id: string
  status?: string
  exitCode?: number
  resolvedModelIdentity?: string
  resolvedModel?: string
}
interface Receipt {
  details?: { progress?: TaskRow[]; results?: TaskRow[]; async?: { jobId: string; jobIds?: string[] } }
}
const CHILD = 'omp-fusion-lite.child'
const UI = 'omp-fusion-lite.ui'
const defaults = { statusBar: true, live: true }
const AGENT = 'fusion-sidekick'
const fastSessions = new Set<string>()
const glm = 'magpie/group/glm-5.4'
type Partner = { id: string; sidekick: string; selector?: string }
const identity = (model: { provider: string; id: string }) => model.provider + '/' + model.id

function textField(value: unknown, field: string) {
  if (!value || typeof value !== 'object') return ''
  const raw = Object.getOwnPropertyDescriptor(value, field)?.value
  return typeof raw === 'string' ? raw : ''
}
// A Sidekick may report to its Lead, but cannot dispatch or wake peers.
function sidekickOverreach(event: { toolName: string; input: unknown }, ctx: ExtensionContext) {
  if (event.toolName === 'task') return true
  if (event.toolName !== 'write') return false
  const path = textField(event.input, 'path').trimStart()
  return /^agent:\/\//i.test(path) && path !== 'agent://' + ctx.agent.parentId
}
const sidekickDenied = () => ({
  block: true,
  reason: bi(
    'Sidekick 不能派发或唤醒其他代理，只能向 Lead 汇报；请把这类工作交给 Lead',
    'A Sidekick cannot dispatch or wake other agents. Report to the Lead and hand such work over.',
  ),
})

const aliasSpec = /^(?:@|pi\/|\*)/
function planningOrMessage(path: unknown, toolName?: string) {
  if (typeof path !== 'string') return false
  // The host validates and cancels the job; Fusion only lets an exact kill write reach it.
  if (toolName === 'write' && /^proc:\/\/[A-Za-z0-9][A-Za-z0-9._-]*\/kill$/.test(path)) return true
  if (/^(agent|local|plan):\/\//i.test(path)) return true
  return /(?:^|\/)docs\/(?:superpowers\/)?(?:plans|specs)\/.+\.md$/i.test(normalize(path))
}

export default function fusion(pi: ExtensionAPI): void {
  load()
  let specs: ReturnType<typeof readRoles> | undefined
  let worker: ResolvedRole | undefined, leadEffort: string | undefined
  let deferred = false
  const publish = registerFusion(pi)
  let lead: ReturnType<ExtensionContext['models']['current']>
  let active = false,
    watch: ReturnType<ExtensionContext['setInterval']> | undefined
  function persist(ctx: ExtensionContext, patch: Parameters<typeof save>[0]) {
    try {
      save(patch)
      return true
    } catch {
      ctx.ui.notify(
        bi(
          '无法保存 fusion.json，请检查文件格式和权限',
          'Cannot save fusion.json. Check the file format and permissions.',
        ),
        'error',
      )
      return false
    }
  }
  let fastRoot: string | undefined
  function nativeThinking() {
    if (fastRoot) fastSessions.delete(fastRoot)
    fastRoot = undefined
  }
  pi.on('before_provider_request', ({ payload }, ctx) => {
    if (ctx.agent.kind !== 'sub' || ctx.agent.name !== AGENT || !fastSessions.has(sessionRoot(ctx))) return
    const model = ctx.models.current(),
      body = payload as { model?: string; tools?: unknown[] }
    if (model && identity(model) === glm && body?.model === model.id && body.tools?.length)
      return { ...body, reasoning_effort: 'none' }
  })
  const keepalive = registerKeepalive(pi, () => lead && identity(lead))
  let selected: string | null = null
  let selectionVersion = 0
  let prefs = defaults
  let child: Partner | undefined
  let detached: Partner | undefined
  const resumable = () => (!child && selected && detached?.sidekick === selected ? detached.id : undefined)
  // Older sessions recorded null on cancellation. Reattach only on a successful native send.
  pi.on('tool_result', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !selected || child || !detached || detached.sidekick !== selected) return
    if (event.toolName !== 'write' || event.isError || event.input.path !== 'agent://' + detached.id) return
    child = detached
    detached = undefined
    pi.appendEntry(CHILD, child)
    bar.refresh(ctx)
  })
  const { reset: resetWake, pending: wakePending } = registerWake(pi, () =>
    selected ? child?.id : undefined,
  )
  let actual: string | undefined
  const pending = new Map<string, { index: number; single: boolean }>()
  const isPending = () => pending.size > 0 || wakePending()
  function writerBusy(ctx: ExtensionContext): boolean {
    const id = child?.id ?? resumable()
    return isPending() || (!!id && !!ctx.getAsyncJobSnapshot()?.running.some((job) => job.agentId === id))
  }
  let background: { call: string; index: number } | undefined
  let provisional: { call: string; previous?: Partner; model?: string } | undefined
  const available = (ctx: ExtensionContext) => ctx.models.list().some((m) => identity(m) === selected)
  function clearPartnerIfChanged() {
    if (child && (child.selector ?? child.sidekick) !== worker?.selector) {
      child = undefined
      detached = undefined
    }
    if (detached && (detached.selector ?? detached.sidekick) !== worker?.selector) detached = undefined
  }
  function refreshSelectedModel(ctx: ExtensionContext) {
    if (!active || !selected || !lead) return
    const target = ctx.models.list().find(isFusion)
    const current = ctx.models.current()
    if (
      target &&
      current &&
      isFusion(current) &&
      capabilities.some((key) => !isDeepStrictEqual(current[key], target[key]))
    )
      void pi.setModel(target).catch(() => ctx.ui.notify('/model fusion/auto', 'warning'))
  }
  function notifyMissing(ctx: ExtensionContext) {
    if (active && !selected)
      ctx.ui.notify(
        bi('请用 /fusion setup 设置可用配对', 'Choose an available pair with /fusion setup.'),
        'warning',
      )
  }

  // Drop in-flight receipts without losing the partner restored from the session journal.
  function clearDispatch() {
    resetWake()
    pending.clear()
    background = undefined
    provisional = undefined
  }

  const recovery = registerRecovery(
    pi,
    () => child?.id ?? resumable(),
    () => {
      child = detached = undefined
      actual = undefined
      clearDispatch()
      pi.appendEntry(CHILD, null)
    },
    isPending,
  )
  // OMP owns the list. Track only whether there is work to review and the last checkpoint.
  let openTodos = false
  let leadCalls = 0
  function observeTodo(details: unknown) {
    const snapshot = details as
      | { op?: string; uncommitted?: string; phases?: { tasks: { status: string }[] }[] }
      | undefined
    if (!snapshot?.phases || snapshot.uncommitted) return
    openTodos = snapshot.phases.some((phase) =>
      phase.tasks.some((task) => task.status === 'pending' || task.status === 'in_progress'),
    )
    if (snapshot.op !== 'view') leadCalls = 0
  }
  pi.on('tool_result', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || event.isError) return
    const { toolName, details } = event
    if (toolName === 'todo') return observeTodo(details)
    if (!openTodos || !isFusion(ctx.models.current())) return
    if (toolName === 'wait') {
      const wait = details as { jobs?: { type: string; status: string }[] } | undefined
      if (!wait?.jobs?.some((job) => job.type === 'task' && job.status === 'completed')) return
    } else if (toolName === 'task') {
      if (!(details as Receipt['details'])?.results?.some((result) => result.exitCode === 0)) return
    } else {
      if (toolName === 'write' && /^agent:\/\//i.test(textField(event.input, 'path'))) return
      if (++leadCalls < 10) return
    }
    leadCalls = 0
    return {
      additionalContext:
        'Fusion: check your open todo against the evidence. Mark verified milestones now, before further ' +
        'delegation or final delivery. Leave unresolved work open. No need to wake the Sidekick.',
    }
  })
  // One nudge per user request. Keep parallel edits in the same model turn together.
  let remind = true
  let redirected = false
  pi.on('message_start', ({ message }, ctx) => {
    if (ctx.agent.kind === 'main' && message.role === 'user') {
      remind = true
      redirected = false
      leadCalls = 0
    }
  })
  pi.on('turn_start', () => {
    if (redirected) remind = redirected = false
  })
  pi.on('tool_result', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || event.toolName !== 'write' || event.isError) return
    const id = child?.id ?? resumable()
    if (id && event.input.path === 'agent://' + id) remind = false
  })
  pi.on('tool_call', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || (event.toolName !== 'write' && event.toolName !== 'edit')) return
    if (!isFusion(ctx.models.current())) return
    const paths = event.toolName === 'edit' ? event.input.paths : undefined
    if (
      Array.isArray(paths) && paths.length
        ? paths.every((path) => planningOrMessage(path, event.toolName))
        : planningOrMessage(event.input.path, event.toolName)
    )
      return
    sync(ctx)
    if (!selected) return
    const id = child?.id ?? resumable()
    if (writerBusy(ctx))
      return {
        block: true,
        reason:
          'Fusion: Sidekick is working. Wait for delivery or send it the change before editing shared files.',
      }
    if (!remind || process.argv.includes('--offline') || !available(ctx)) return
    const tools = pi.getActiveTools()
    if (!tools.includes(id ? 'write' : 'task')) return
    redirected = true
    const route = id
      ? `send the change to agent://${id} with write`
      : 'use task with agent fusion-sidekick, name Sidekick'
    return {
      block: true,
      reason:
        `Fusion: file unchanged. Please ${route} for implementation and tests. Review the result. ` +
        'For a trivial edit, explicit Lead-only request or unavailable delegation, ' +
        'proceed directly next turn.',
    }
  })
  function reset(ctx: ExtensionContext) {
    remind = true
    redirected = false
    selectionVersion++
    clearDispatch()
    bar.clear(ctx)
    actual = undefined
  }
  async function updateRoles(ctx: ExtensionContext, pair: Parameters<typeof writeRoles>[0]) {
    try {
      await writeRoles(pair)
      sync(ctx, false, true)
      return true
    } catch {
      ctx.ui.notify(
        bi('无法保存 OMP 角色，请检查 config.yml', 'Could not save OMP roles. Check config.yml.'),
        'error',
      )
      return false
    }
  }
  function sync(ctx: ExtensionContext, force = false, refreshAlias = false) {
    if (ctx.agent.kind !== 'main') return
    const enabled = isFusion(ctx.models.current())
    const next = readRoles()
    const changedSpecs = !specs || next.lead !== specs.lead || next.sidekick !== specs.sidekick
    const changedActive = enabled !== active
    if (!force && !changedSpecs && !changedActive) {
      const deferredReady = deferred && enabled && !writerBusy(ctx)
      const aliasBoundary =
        refreshAlias && enabled && (aliasSpec.test(next.lead ?? '') || aliasSpec.test(next.sidekick ?? ''))
      if (!deferredReady && !aliasBoundary) return
    }
    const primary = resolveRole(ctx, next.lead)
    const nextWorker = resolveRole(ctx, next.sidekick)
    const leadChanged = (lead ? identity(lead) : undefined) !== primary?.id || leadEffort !== primary?.effort
    const workerChanged = worker?.selector !== nextWorker?.selector
    specs = next
    if (!force && !changedActive && !leadChanged && !workerChanged) {
      deferred = false
      return
    }
    const deferWorker = workerChanged && enabled && active && !force && writerBusy(ctx)
    if (deferWorker) {
      if (!deferred || leadChanged) selectionVersion++
      deferred = true
      if (!leadChanged) return
      active = enabled
      lead = primary?.model
      leadEffort = primary?.effort
      if (enabled && lead && worker && !selected) selected = worker.id
    } else if (force || changedActive || workerChanged) {
      active = enabled
      deferred = false
      reset(ctx)
      lead = primary?.model
      leadEffort = primary?.effort
      worker = nextWorker
      selected = enabled && lead && worker ? worker.id : null
      clearPartnerIfChanged()
      if (selected !== glm || fastRoot !== sessionRoot(ctx)) nativeThinking()
      recovery.attach(ctx, !!selected)
    } else {
      active = enabled
      deferred = false
      selectionVersion++
      lead = primary?.model
      leadEffort = primary?.effort
      const previousSelected = selected
      if (enabled && lead && worker && !selected) selected = worker.id
      if (selected !== previousSelected) recovery.attach(ctx, !!selected)
    }
    publish(ctx, worker ? lead : undefined, leadEffort)
    refreshSelectedModel(ctx)
    notifyMissing(ctx)
    bar.refresh(ctx)
  }
  // Older Sidekicks saved @task alongside the concrete spawn model. OMP resolves
  // that alias first on cold revival, without calling before_subagent_spawn.
  async function restoreSidekick(ctx: ExtensionContext) {
    const entries = ctx.sessionManager.getBranch()
    const init = entries.find((entry) => entry.type === 'session_init')
    if (init?.agent !== AGENT || init.modelRole !== 'task' || init.perCallModel || !init.resolvedModel) return
    if (!entries.some((entry) => entry.type === 'message' && entry.message.role === 'assistant')) return
    const saved = resolveRole(ctx, init.resolvedModel)
    const current = ctx.models.current()
    if (!saved || saved.selector !== init.resolvedModel || (current && identity(current) === saved.id)) return
    // pi.setModel writes a default selection. Only a different selection or a
    // session-local override supersedes the original route on a later restart.
    const last = entries.findLast((entry) => entry.type === 'model_change')
    if (last && (last.model !== saved.id || last.role === 'temporary' || last.role === 'prewalk')) return
    if (!(await pi.setModel(saved.model)))
      ctx.ui.notify(bi('无法恢复 Sidekick 模型 ', 'Could not restore Sidekick model ') + saved.id, 'warning')
  }
  function restore(event: { type: string }, ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main') {
      if (event.type === 'session_start' && ctx.agent.name === AGENT && !process.argv.includes('--offline'))
        return restoreSidekick(ctx)
      return
    }
    lastRequestFusion = false
    prefs = defaults
    recovery.restore()
    child = detached = undefined
    openTodos = false
    leadCalls = 0
    // /clear keeps display preferences but starts a new conversation in the same journal.
    const branch = ctx.sessionManager.getBranch()
    const boundary = branch.findLastIndex((entry) => entry.type === 'reset_boundary')
    for (let index = 0; index < branch.length; index++) {
      const entry = branch[index]
      if (entry.type === 'custom' && entry.customType === UI) prefs = entry.data as typeof defaults
      if (index <= boundary) continue
      if (
        entry.type === 'message' &&
        entry.message.role === 'toolResult' &&
        entry.message.toolName === 'todo' &&
        !entry.message.isError
      )
        observeTodo(entry.message.details)
      if (entry.type !== 'custom') continue
      if (entry.customType === 'omp-fusion-lite.recovery') recovery.restore(entry.data)
      if (entry.customType === CHILD) {
        const record = entry.data as Partner | { failed: true } | null
        detached = record === null ? child : undefined
        child = record && 'id' in record ? record : undefined
      }
    }
    const migration =
      event.type === 'session_start'
        ? migratePair().catch(() =>
            ctx.ui.notify(
              bi('角色迁移未完成，请检查配置', 'Role migration incomplete. Check OMP settings.'),
              'warning',
            ),
          )
        : undefined
    if (recovery.retired(detached?.id)) detached = undefined
    if (recovery.retired(child?.id)) child = undefined
    sync(ctx, true)
    if (ctx.mode === 'tui' && event.type === 'session_start') watch ??= ctx.setInterval(() => sync(ctx), 400)
    return migration
  }
  pi.on('session_shutdown', (_, ctx) => {
    nativeThinking()
    if (watch !== undefined) ctx.clearTimer(watch)
    watch = undefined
    selectionVersion++
    clearDispatch()
  })
  pi.on('session_start', restore)
  pi.on('session_switch', restore)
  pi.on('session_branch', restore)
  pi.on('session_tree', restore)
  // OMP records the reset boundary before emitting, so the same replay applies.
  pi.on('session_clear', restore)
  pi.on('before_subagent_spawn', (event, ctx) => {
    if (ctx.agent.kind !== 'main') return ctx.agent.name === AGENT ? sidekickDenied() : undefined
    const reservation = event.parentToolCallId && pending.get(event.parentToolCallId)
    if (reservation && event.itemIndex !== reservation.index) reservation.single = false
    if (event.agent !== AGENT) return
    sync(ctx, false, true)
    if (!selected || !lead || !available(ctx))
      return {
        block: true,
        reason: bi('请先用 /fusion 选择可用的 Sidekick', 'Choose a Sidekick with /fusion setup first.'),
      }
    // Offline OMP restricts children to the parent's provider, which would route back to the Lead.
    if (process.argv.includes('--offline'))
      return {
        block: true,
        reason: bi(
          '离线模式只能使用父模型供应商，无法派发 Sidekick。请去掉 --offline。',
          'Offline mode restricts child providers. Start without --offline to use Sidekick.',
        ),
      }
    if (writerBusy(ctx))
      return {
        block: true,
        reason: 'Fusion: Sidekick is working. Wait or send an update to the current partner.',
      }
    const denied = recovery.guard(ctx)
    if (denied) return denied
    if (event.parentToolCallId && event.itemIndex !== undefined) {
      background = undefined
      provisional = undefined
      pending.set(event.parentToolCallId, { index: event.itemIndex, single: event.itemIndex === 0 })
    }
    return { model: [worker?.selector ?? selected], note: 'Fusion Sidekick' }
  })
  pi.on('tool_call', (event, ctx) => {
    if (ctx.agent.kind === 'sub' && ctx.agent.name === AGENT && sidekickOverreach(event, ctx))
      return sidekickDenied()
  })
  function failed(ctx: ExtensionContext, call: string, cancelled = false) {
    pending.delete(call)
    if (background?.call === call) background = undefined
    if (provisional?.call === call) {
      // A cancelled native task can still be revived. Preserve an older valid partner on replacement failure.
      if (!cancelled || provisional.previous) {
        detached = undefined
        child = provisional.previous
        actual = provisional.model
        pi.appendEntry(CHILD, child ?? { failed: true })
      }
      provisional = undefined
    }
    if (!writerBusy(ctx)) remind = false
  }
  function observe(ctx: ExtensionContext, call: string, result: unknown, final: boolean) {
    const reservation = pending.get(call)
    const index = reservation?.index ?? (background?.call === call ? background.index : undefined)
    const details = (result as Receipt | undefined)?.details
    if (index === undefined || !selected || !details) return
    const matches = (item: TaskRow) => item.index === index && item.agent === AGENT
    const resultRow = details.results?.find(matches)
    const row = resultRow ?? details.progress?.find(matches)
    const cancelled = row?.status === 'aborted' || row?.status === 'cancelled'
    if (row?.status === 'failed' || cancelled || resultRow?.exitCode) {
      return failed(ctx, call, cancelled && background?.call === call)
    }
    const job = details.async
    // A bare job ID identifies the Sidekick only for a single-item dispatch without progress rows.
    const single =
      final &&
      reservation?.single &&
      (job?.jobIds?.length ?? 1) === 1 &&
      !details.progress?.length &&
      !details.results?.length
    const id = row?.id || (single ? job?.jobId : undefined)
    if (!id || recovery.retired(id)) return
    if (child?.id !== id) {
      recovery.accepted()
      remind = false
      if (provisional?.call !== call) provisional = { call, previous: child, model: actual }
      detached = undefined
      child = { id, sidekick: selected, selector: worker?.selector }
      pi.appendEntry(CHILD, child)
      actual = undefined
    }
    actual = row?.resolvedModelIdentity ?? row?.resolvedModel ?? actual
    const settled = !!resultRow || row?.status === 'completed' || (final && !job)
    if (settled) {
      provisional = undefined
      background = undefined
      pending.delete(call)
    } else if (final) background = { call, index }
  }
  pi.on('tool_execution_update', (event, ctx) => {
    if (
      event.toolName !== 'task' ||
      !(pending.has(event.toolCallId) || background?.call === event.toolCallId)
    )
      return
    observe(ctx, event.toolCallId, event.partialResult, false)
    bar.refresh(ctx)
  })
  pi.on('tool_execution_end', (event, ctx) => {
    if (event.toolName !== 'task') return
    if (event.isError && pending.has(event.toolCallId)) failed(ctx, event.toolCallId)
    else if (!event.isError) observe(ctx, event.toolCallId, event.result, true)
    pending.delete(event.toolCallId)
  })
  // A resumed Goal can go directly to context without a fresh user prompt.
  let lastRequestFusion = false
  pi.on('context', (event, ctx) => {
    if (ctx.agent.kind !== 'main') return
    sync(ctx, false, true)
    const model = ctx.models.current()
    const previous = lastRequestFusion
    lastRequestFusion = isFusion(model)
    if (!previous || !model || isVirtual(model)) return
    event.messages.push({
      role: 'developer',
      content:
        'Fusion mode has ended. Continue the task directly with the available tools. ' +
        'Ignore previous Lead delegation rules. Do not call sidekick_todo or wake the former Sidekick.',
      attribution: 'agent',
      synthetic: true,
      timestamp: Date.now(),
    })
    return { messages: event.messages }
  })
  pi.on('before_agent_start', (event, ctx) => {
    sync(ctx, false, true)
    if (ctx.agent.kind !== 'main' || !selected || !lead || !worker || !available(ctx)) return
    return {
      systemPrompt: [
        ...event.systemPrompt,
        leadGuidance(lead.id, worker.model.id, child?.sidekick === selected ? child.id : undefined, resumable()),
      ],
    }
  })
  const bar = registerStatus(
    pi,
    () => ({ lead: lead?.id, selected, actual, id: child?.id, ...prefs }),
    (model) => {
      actual = model
    },
  )

  async function setThinking(ctx: ExtensionContext, action: string) {
    if (selected !== glm)
      return ctx.ui.notify(
        bi(
          '快速模式仅适用于 Fusion 的 Magpie GLM-5.4 助手',
          'Fast mode requires an active Magpie GLM-5.4 Sidekick.',
        ),
        'warning',
      )
    const version = selectionVersion
    const mode =
      action === 'thinking'
        ? await ctx.ui.select(bi('助手思考模式', 'Sidekick thinking'), [
            {
              label: 'native',
              description: bi('使用 OMP 原生思考设置（默认）', 'Use OMP reasoning settings (default)'),
            },
            {
              label: 'fast',
              description: bi(
                '请求关闭思考，复杂任务质量可能下降',
                'Request no reasoning. May reduce quality on complex tasks.',
              ),
            },
          ])
        : action.slice(9).trim()
    if (!mode || version !== selectionVersion) return
    if (mode !== 'fast' && mode !== 'native')
      return ctx.ui.notify('/fusion thinking [native | fast]', 'warning')
    nativeThinking()
    if (mode === 'fast') {
      fastRoot = sessionRoot(ctx)
      fastSessions.add(fastRoot)
    }
    return ctx.ui.notify(
      bi('助手思考模式（从下一次请求生效）', 'Sidekick thinking (next request)') + ' · ' + mode,
      'info',
    )
  }

  async function configureDisplay(ctx: ExtensionContext) {
    const version = ++selectionVersion
    const pick = (title: string, shown: boolean) =>
      ctx.ui.select(title + bi('（现在是', ' (currently ') + visibility(shown) + bi('）', ')'), [
        { label: 'on', description: bi('显示', 'Show') },
        { label: 'off', description: bi('隐藏', 'Hide') },
      ])
    const statusBar = await pick(bi('状态栏一行', 'Status bar'), prefs.statusBar)
    if (!statusBar || version !== selectionVersion) return
    const live = await pick(
      bi('Sidekick 实时步骤（等待时在会话内显示）', 'Live Sidekick steps in the transcript while waiting'),
      prefs.live,
    )
    if (!live || version !== selectionVersion) return
    prefs = { statusBar: statusBar === 'on', live: live === 'on' }
    pi.appendEntry(UI, prefs)
    bar.refresh(ctx)
    return ctx.ui.notify(
      bi('状态栏', 'Status bar: ') +
        visibility(prefs.statusBar) +
        bi('，实时面板', ', live panel: ') +
        visibility(prefs.live),
      'info',
    )
  }

  async function configureKeepalive(ctx: ExtensionContext) {
    const version = ++selectionVersion
    const choice = await ctx.ui.select(
      bi('缓存保活设置（', 'Cache keepalive (') + keepalive.mode() + bi('）', ')'),
      [
        {
          label: 'on',
          description: bi(
            '命中缓存后按需保活，每 285 秒，可能计费',
            'After a cache hit, ping every 285 seconds. May incur charges.',
          ),
        },
        {
          label: 'interval',
          description: bi('自定义间隔并开启（60–3540 秒）', 'Set interval and enable (60–3540 seconds)'),
        },
        { label: 'off', description: bi('关闭保活', 'Disable keepalive') },
      ],
    )
    if (!choice || version !== selectionVersion) return
    const interval =
      choice === 'interval'
        ? await ctx.ui.input(bi('保活间隔（秒）', 'Keepalive interval (seconds)'), '285')
        : undefined
    if (version !== selectionVersion || (choice === 'interval' && !interval?.trim())) return
    return keepalive.handler(interval ? 'on ' + interval.trim() : choice, ctx)
  }

  async function selectModels(ctx: ExtensionContext, action: string) {
    const models = ctx.models.list().filter((m) => !isVirtual(m))
    const choices = models
      .map((m) => ({ label: identity(m), description: m.name }))
      .sort((a, b) => a.label.localeCompare(b.label))
    if (!choices.length) return ctx.ui.notify(bi('没有可选模型', 'No models available.'), 'warning')
    const version = ++selectionVersion
    const lead =
      action === 'setup'
        ? await ctx.ui.select(bi('选择 Lead 模型', 'Select the Lead model'), choices)
        : undefined
    if (version !== selectionVersion || (!lead && action === 'setup')) return
    const choice = await ctx.ui.select(bi('选择 Sidekick 模型', 'Select the Sidekick model'), choices)
    if (version !== selectionVersion || !choice) return
    const sameWorker = !!child && choice === child.sidekick
    if ((child && !sameWorker) || (writerBusy(ctx) && !sameWorker))
      return ctx.ui.notify(
        bi(
          '已派发，请在新会话切换 Sidekick',
          'A worker has been dispatched. Switch Sidekick in a new session.',
        ),
        'warning',
      )
    const current = ctx.models.current()
    const leadId = lead ?? specs?.lead ?? (current && !isVirtual(current) ? identity(current) : undefined)
    if (!leadId) return ctx.ui.notify('/fusion setup', 'warning')
    if (!load()) return ctx.ui.notify('Invalid fusion.json', 'error')
    const worker = resolveRole(ctx, specs?.sidekick)
    const keepWorker = !!specs?.sidekick && worker?.id === choice
    const nextWorker = keepWorker && worker ? worker.selector : choice
    const primary = resolveRole(ctx, specs?.lead)
    const nextLead = primary?.id === leadId ? primary.selector : leadId
    if (
      !(await updateRoles(
        ctx,
        action === 'setup' && keepWorker
          ? { lead: nextLead }
          : action === 'sidekick' && specs?.lead
            ? { sidekick: nextWorker }
            : { lead: nextLead, sidekick: nextWorker },
      ))
    )
      return
    ctx.ui.notify(
      [
        specs?.lead,
        specs?.sidekick,
        active ? 'Fusion on' : bi('用 /model 选择 fusion/auto', 'Select fusion/auto in /model'),
      ].join(' · '),
      'info',
    )
  }

  pi.registerCommand('fusion', {
    description: bi(
      'Fusion：Lead 规划审查，Sidekick 写代码。模型、状态与设置',
      'Fusion: Lead plans and reviews, Sidekick implements. Models, status and settings',
    ),
    getArgumentCompletions: (prefix) =>
      completions(prefix, {
        status: selected ? 'on' : 'off',
        language: bi('中文', 'English'),
        sidekick: selected?.split('/').at(-1) ?? 'off',
        thinking: fastRoot ? 'fast' : 'native',
        recovery: recovery.enabled() ? 'on' : 'off',
        keepalive: keepalive.mode(),
        ui: visibility(prefs.statusBar) + ' / ' + visibility(prefs.live),
      }),
    async handler(args, ctx) {
      if (ctx.agent.kind !== 'main') return
      const action = args.trim()
      sync(ctx, false, true)
      const cache = /^(cache|usage|status)(?:\s|$)/.test(action) ? leadCache(ctx, lead && identity(lead)) : ''
      const suffix = cache ? '\n' + cache : ''
      if (/^(cache|history|log)(?:\s|$)/.test(action)) {
        const text = await report(ctx, action, CHILD, keepalive())
        return ctx.ui.notify(text + suffix, 'info')
      }
      if (action === 'restart' || action === 'recovery' || action.startsWith('recovery ')) {
        if (!selected) return ctx.ui.notify('/model fusion/auto', 'warning')
        if (action === 'restart') {
          recovery.restart(ctx, writerBusy(ctx))
          bar.refresh(ctx)
          return
        }
        const version = selectionVersion
        const mode =
          action === 'recovery'
            ? await ctx.ui.select(bi('助手乱码恢复', 'Sidekick recovery'), [
                {
                  label: 'on',
                  description: bi(
                    '隔离异常回复，允许重建一次',
                    'Isolate corrupt replies and allow one fresh attempt',
                  ),
                },
                { label: 'off', description: bi('保留原始回复', 'Leave replies unchanged') },
              ])
            : action.slice(9).trim()
        if (!mode || version !== selectionVersion) return
        if (mode !== 'on' && mode !== 'off') return ctx.ui.notify('/fusion recovery [on | off]', 'warning')
        recovery.configure(mode === 'on')
        return ctx.ui.notify(bi('当前分支乱码恢复', 'Branch recovery') + ' · ' + mode, 'info')
      }
      if (action === 'thinking' || action.startsWith('thinking ')) return setThinking(ctx, action)
      if (action === 'forget') {
        if (!(await updateRoles(ctx, { lead: undefined, sidekick: undefined }))) return
        ctx.ui.notify(
          bi('已清除全局角色，回退到 task / smol', 'Global Fusion roles removed. Fallback: task / smol.'),
          'info',
        )
        return
      }
      if (action === 'language' || action.startsWith('language ')) {
        const version = ++selectionVersion
        const choice =
          action === 'language'
            ? await ctx.ui.select('Language / 语言', [
                { label: 'en', description: 'English' },
                { label: 'zh', description: '简体中文' },
              ])
            : action.slice(9).trim()
        if (!choice || version !== selectionVersion) return
        if (choice !== 'en' && choice !== 'zh') return ctx.ui.notify('/fusion language [en | zh]', 'warning')
        if (persist(ctx, { language: choice })) {
          publish(ctx, worker ? lead : undefined, leadEffort)
          bar.refresh(ctx)
          ctx.ui.notify(bi('已切换为中文', 'Language set to English.'), 'info')
        }
        return
      }
      if (action === 'usage') return ctx.ui.notify((await usageReport(ctx, CHILD)) + suffix, 'info')
      if (action === 'ui') return configureDisplay(ctx)
      if (action === 'keepalive') return configureKeepalive(ctx)
      if (!action || action === 'status') {
        const current = ctx.models.current()
        const previous = resumable()
        return ctx.ui.notify(
          [
            'Fusion ' + (selected ? 'on' : 'off') + ' · ' + (current ? identity(current) : '—'),
            'Lead ' + (specs?.lead ?? '—'),
            'Sidekick ' + ((deferred ? worker?.selector : undefined) ?? specs?.sidekick ?? '—'),
            bi('乱码恢复 ', 'Recovery ') + (recovery.enabled() ? 'on' : 'off'),
            ...(selected === glm
              ? [bi('助手思考 ', 'Sidekick thinking ') + (fastRoot ? 'fast' : 'native')]
              : []),
            bi('实际 ', 'Actual ') + (actual ?? bi('未知', 'unknown')),
            'ID ' + (child?.id ?? (previous ? bi('— · 可恢复 ID ', '— · Recoverable ID ') + previous : '—')),
            keepalive(),
            bi('会话费用 /fusion usage', 'Session costs: /fusion usage'),
            bi(
              '自定义状态栏需在 leftSegments 或 rightSegments 中加入 status',
              'For custom layouts, include status in leftSegments or rightSegments',
            ),
          ].join(' · ') + (!action ? '\n\n' + help() : suffix),
          'info',
        )
      }
      if (!['setup', 'sidekick', 'off'].includes(action))
        return ctx.ui.notify(
          bi('没有 /fusion ', 'Unknown command: /fusion ') + action + bi(' 这个子命令。\n', '\n') + help(),
          'warning',
        )
      if (action === 'off') {
        selectionVersion++
        if (active && (!lead || !(await pi.setModel(lead))))
          return ctx.ui.notify(
            bi('请用 /model 选择普通模型', 'Choose a regular model with /model.'),
            'warning',
          )
        sync(ctx)
        return ctx.ui.notify(bi('Fusion 已关闭', 'Fusion off'), 'info')
      }
      return selectModels(ctx, action)
    },
  })
}
