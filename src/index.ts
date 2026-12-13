import { realpathSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Api, Model } from '@oh-my-pi/pi-ai'
import { createAssistantMessageEventStream, streamSimple } from '@oh-my-pi/pi-ai'
import { getAgentDir } from '@oh-my-pi/pi-coding-agent'
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ProviderConfig, ProviderModelConfig } from '@oh-my-pi/pi-coding-agent'
import { mergeActivity, readActivity, recordActivityEnd, recordActivityStart, renderActivity } from './activity.js'
import { FUSION_TOOLS, isLeadFileEdit, LEAD_EDIT_TOOLS, LEAD_TOOLS, resolveRoles, rolesEqual, takeFusionNotice, takeLeadEditReminder, TAKEOVER_TOOLS } from './activation.js'
import type { NoticeState, RoleModels } from './activation.js'
import type { CheckExec } from './checks.js'
import { FusionCoordinator } from './coordinator.js'
import type { LooseCheck, ReworkArgs } from './coordinator.js'
import { TEST_PARSERS } from './host/checks.js'
import { createForwarder } from './forwarder.js'
import { decideLeadToolCall, decideLeadToolCallWithoutTask, decideSidekickToolCall, shellRemoval } from './gates.js'
import type { GateDecision, PendingDispatch } from './gates.js'
import { cacheView, CachePolicy } from './host/cache-policy.js'
import type { CacheSettingSource } from './host/cache-policy.js'
import { bwrapAvailable, prepareScratch, sidekickCommand } from './host/confinement.js'
import { CacheKeepalive } from './host/keepalive.js'
import type { KeepaliveHooks } from './host/keepalive.js'
import { briefTexts, isControlInput, lastAssistantText, promptBoundary, stopReasonOf, textOf, userMessages } from './host/session-branch.js'
import { ShellProgress, ToolHistory } from './host/tool-history.js'
import { workerJobState } from './host/worker-terminal.js'
import { resolveWorkRoot } from './host/workspace.js'
import { LEAD_SHELL_TIMEOUT, runLeadShell } from './lead-shell.js'
import { FUSION_API, FUSION_MODEL, FUSION_PROVIDER, fusionEntry, GENERIC_ENTRY, isFusionModel } from './provider.js'
import type { LeadUsage } from './provider.js'
import { bi, cacheModels, cacheSetting, copyLanguage, loadSettings, saveSettings, uiPrefs, withCacheSetting, workflowMode } from './settings.js'
import type { FusionSettings } from './settings.js'
import { appendUsage, bumpSteps, EXPLORER_AGENT, latestBriefHeader, readFailure, readSteps, readYieldRecords, SIDEKICK_AGENT, writeFailure, YieldCollector } from './sidekick.js'
import { reportRequest } from './report-request.js'
import type { BriefHeader, YieldVerdict } from './sidekick.js'
import { FUSION_EVENT_ENTRY, SessionFusionStore } from './store/session-store.js'
import type { EventLog } from './store/session-store.js'
import { cutCells, livePanel, renderStatus, renderWidget, roundLine, waitCardPresentation } from './ui.js'
import type { LivePanelView, WaitRound } from './ui.js'
import { cacheText as commandCacheText, helpText as commandHelpText, historyText as commandHistoryText, keepaliveRouteText, settingWarning as commandSettingWarning, setupReport as commandSetupReport, statusText as commandStatusText, SUBCOMMANDS, subcommandCompletions } from './commands.js'
import type { KeepaliveStatusInput } from './commands.js'
import type { StatusView } from './ui.js'
import { summarizeUsage } from './usage.js'
import type { FusionEvent, SessionId, TaskId } from './core/contracts.js'
import type { TaskState } from './core/task/state.js'

/** Read a prompt shipped next to the extension; a missing file is a packaging error and fails the load. */
function prompt(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../prompts/${name}`, import.meta.url)), 'utf8')
}

const LEAD_PROMPT = prompt('lead.md')
const FUSION_TOOL_NAMES = new Set<string>(FUSION_TOOLS)

/**
 * The entry the `fusion` provider was last published with. Every session reloads the
 * extensions and re-registers their providers, so each factory binding registers again;
 * this keeps a child session from replacing the Lead's entry with the generic default.
 */
let registeredEntry: ProviderModelConfig | undefined

/**
 * What the provider's forwarder needs, shared by every factory binding of this thread: a child
 * session re-registers the provider with its own binding, and the main session's requests keep
 * flowing through whichever forwarder the registry holds. (Worker threads have their own copy;
 * there the registry is a mirror that ignores repeated registrations.)
 */
const forwarderState: { lead: Model<Api> | undefined; onUsage: ((usage: LeadUsage) => void) | undefined } = { lead: undefined, onUsage: undefined }

interface Session {
  ctx: ExtensionContext
  /** Fusion directory of this session: reports, steps and activity. */
  dir: string
  store: SessionFusionStore
  /** Cache evidence and learned intervals (this session); per-model choices live in fusion.json. */
  policy: CachePolicy
  co: FusionCoordinator
  polling: boolean
  /** Active-tool set the Lead may use right now. */
  tools: Set<string>
  takeover: boolean
  busy?: 'validating'
}

export default function fusion(pi: ExtensionAPI): void {
  /** The status line's spinner turns at omp's own pace. */
  const SPIN_MS = 80
  /** A full read runs half a second; the frames between only redraw the cached views. */
  const SLOW_MS = 500
  let lead: Model<Api> | undefined
  let sidekick: Model<Api> | undefined
  /** The Sidekick spec in effect: the override, '@sidekick', or '@smol'. */
  let sidekickSpec = '@sidekick'
  let settings: FusionSettings = {}
  let session: Session | undefined
  let toolsApplied = false
  /** True from turn_start to turn_end of the main agent: the status line marks the Lead as working. */
  let leadActive = false
  let leadSince = 0
  let frame = 0
  let ticker: ReturnType<ExtensionContext['setInterval']> | undefined
  /** The resolved roles the status line currently shows, so the per-second tick redraws only on a real change. */
  let rolesHeld: RoleModels = { leadSpec: '', sidekickSpec: '' }
  let lastStatus: string | undefined
  let lastWidget: string | undefined
  let lastLiveText: string | undefined
  /** The views the clock redraws between full reads; a rebind clears them. */
  let lastView: StatusView | undefined
  let lastLive: LivePanelView | undefined
  /** Epoch ms of the last full read. */
  let lastSlow = 0
  /** The `fusion_wait` call in flight: its card in the transcript carries the Sidekick's steps while it runs. */
  let waitCard: { push: (live: LivePanelView) => void } | undefined
  /** Set once omp has asked this extension's transcript presenter, which it does only while its setting is on. */
  let presenterSeen = false
  /** True while the Lead sits in `fusion_wait`: its turn runs, but the Sidekick is the one working. */
  let leadWaiting = false
  let nativeTools: readonly string[] = []
  /** The session's warm-up timer owner; a child session has none of its own. */
  let keepalive: CacheKeepalive | undefined
  /** A compaction request uses the session model but must neither arm nor replace a series. */
  let compacting = false

  const keepaliveHooks: KeepaliveHooks = {
    requestStarted: request => keepalive?.requestStarted(request) ?? (() => undefined),
  }

  const forward = createForwarder({
    getLead: () => forwarderState.lead,
    createStream: createAssistantMessageEventStream,
    stream: streamSimple,
    onUsage: usage => { forwarderState.onUsage?.(usage) },
    keepalive: keepaliveHooks,
  })

  // The host requires a baseUrl and an apiKey for a provider that declares models; no
  // request ever reaches them, because every call goes through the forwarder.
  const providerConfig = (entry: ProviderModelConfig): ProviderConfig => ({
    api: FUSION_API,
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'fusion-pseudo-model',
    models: [entry],
    streamSimple: forward,
  })

  const publishEntry = (entry: ProviderModelConfig): void => {
    if (JSON.stringify(entry) === JSON.stringify(registeredEntry)) return
    pi.unregisterProvider(FUSION_PROVIDER)
    pi.registerProvider(FUSION_PROVIDER, providerConfig(entry))
    registeredEntry = entry
  }

  // Synchronous, as the host requires; the entry is refined once the Lead role resolves.
  pi.registerProvider(FUSION_PROVIDER, providerConfig(registeredEntry ?? GENERIC_ENTRY))

  const active = (ctx: ExtensionContext): boolean => ctx.agent.kind === 'main' && isFusionModel(ctx.models.current())

  const resolveRolesNow = (ctx: ExtensionContext): RoleModels => {
    const roles = resolveRoles(ctx.models, { lead: settings.lead, sidekick: settings.sidekick })
    lead = roles.lead
    sidekick = roles.sidekick
    sidekickSpec = roles.sidekickSpec
    if (ctx.agent.kind === 'main') forwarderState.lead = lead
    return roles
  }

  /** The name a status line shows for a model: the last segment of its id. */
  const shortModel = (model: Model<Api> | undefined): string | undefined => (model ? model.id.split('/').pop() || model.id : undefined)

  const sameDirectory = (a: string, b: string): boolean => {
    try { return realpathSync.native(a) === realpathSync.native(b) } catch { return false }
  }

  /** The live step panel, only while a Sidekick round or its checks run. */
  const liveView = (s: Session) => {
    const state = s.co.openTask()
    if (!state) return undefined
    const runtime = s.co.runtime(state.taskId)
    const checking = s.busy === 'validating'
    if (!runtime?.awaiting && !checking) return undefined
    const order = state.currentWorkOrder
    return {
      sidekick: shortModel(sidekick),
      round: (runtime?.reworkRounds ?? 0) + 1,
      ...(order ? { steps: { spent: s.co.stepsSpent(order.id), limit: order.policy.maxWorkerSteps } } : {}),
      since: Date.parse(runtime?.awaiting?.since ?? '') || Date.now(),
      now: Date.now(), frame,
      calls: order ? mergeActivity(readActivity(s.dir, order.id, 80)) : [],
    }
  }

  /** What the status line and the panel show now; between tasks that is the two models alone. */
  const view = (s: Session): StatusView => {
    const state = s.co.openTask()
    const runtime = state ? s.co.runtime(state.taskId) : undefined
    // Both roles can run at once: each has its own run and timer. The check pass is a marker of its own.
    const sidekickSince = Date.parse(runtime?.awaiting?.since ?? '') || 0
    const common: StatusView = {
      models: { lead: shortModel(lead), sidekick: shortModel(sidekick) },
      frame,
      roles: {
        ...(leadActive && !leadWaiting ? { lead: { running: true, ...(leadSince ? { since: leadSince } : {}) } } : {}),
        ...(runtime?.awaiting ? { sidekick: { running: true, ...(sidekickSince ? { since: sidekickSince } : {}) } } : {}),
      },
    }
    if (!state) return common
    const order = state.currentWorkOrder
    return {
      ...common,
      state,
      usage: summarizeUsage(s.store.replayEvents(state.taskId)),
      reworkRounds: runtime?.reworkRounds ?? 0,
      ...(runtime?.childId ? { childId: runtime.childId } : {}),
      ...(runtime?.validation ? { lastResult: runtime.validation.status } : {}),
      ...(order && runtime ? { steps: { spent: s.co.stepsSpent(order.id), limit: order.policy.maxWorkerSteps } } : {}),
      ...(s.busy ? { busy: s.busy } : {}),
      ...(runtime && !sameDirectory(runtime.root, s.ctx.cwd) ? { root: basename(runtime.root) } : {}),
    }
  }

  /** Sends the cached views to the UI; only a change is a request, except the wait card, whose rows spin too. */
  const draw = (ctx: ExtensionContext, current: StatusView | undefined, live: LivePanelView | undefined): void => {
    if (!session || ctx.mode !== 'tui') return
    const prefs = uiPrefs(settings)
    const status = current && prefs.statusBar ? renderStatus(current) : undefined
    if (status !== lastStatus) { ctx.ui.setStatus('fusion', status); lastStatus = status }
    const lines = current && prefs.widget ? renderWidget(current).join('\n') : ''
    if (lines !== lastWidget) { ctx.ui.setWidget('fusion', lines ? lines.split('\n') : undefined, { placement: 'aboveEditor' }); lastWidget = lines }
    // The running wait carries the steps as a partial result: omp draws them in its card once that is unfolded, and
    // under the call's own row while it consults transcript presenters (`extensionRenderers.transcriptPresenters`).
    // The rows carry a spinner, so they are pushed on every draw rather than on a change.
    if (waitCard && live) waitCard.push(live)
    // Above the editor the steps show while that panel is on and the transcript is not carrying them.
    const panel = live && prefs.live && !(waitCard && presenterSeen) ? live : undefined
    // The panel is rows, so the dock hands it the terminal's own width; these lines only tell a change.
    const liveLines = panel ? livePanel({ ...panel, width: 80 }).join('\n') : ''
    if (liveLines !== lastLiveText) {
      ctx.ui.setWidget('fusion-live', panel ? () => ({ render: (width: number) => livePanel({ ...panel, width }) }) : undefined, { placement: 'aboveEditor' })
      lastLiveText = liveLines
    }
  }

  /** Reads the session once and draws; the frames between reads reuse these views. */
  const refreshUi = (ctx: ExtensionContext): void => {
    if (!session || ctx.mode !== 'tui') return
    const prefs = uiPrefs(settings)
    lastView = active(ctx) ? view(session) : undefined
    // The steps are read for the transcript while omp consults presenters there, and for the panel while that is on.
    lastLive = lastView && (prefs.live || presenterSeen) ? liveView(session) : undefined
    draw(ctx, lastView, lastLive)
    const rolesRunning = Boolean(lastView?.roles && Object.values(lastView.roles).some(run => run?.running))
    // The clock feeds the status line's spinners and, while a wait runs, the elapsed time in its card.
    tick(ctx, Boolean((rolesRunning || lastView?.busy) && (prefs.statusBar || prefs.live || presenterSeen)))
  }

  /** The status line counts the working time: it redraws at omp's spinner pace, reading the session only every SLOW_MS. */
  const tick = (ctx: ExtensionContext, running: boolean): void => {
    if (running && ticker === undefined) {
      lastSlow = Date.now()
      ticker = ctx.setInterval(() => {
        frame++
        if (!session) return
        const now = Date.now()
        if (now - lastSlow >= SLOW_MS) { lastSlow = now; refreshUi(session.ctx); return }
        draw(session.ctx, lastView ? { ...lastView, frame, now } : undefined, lastLive ? { ...lastLive, frame, now } : undefined)
      }, SPIN_MS)
    } else if (!running && ticker !== undefined) { ctx.clearTimer(ticker); ticker = undefined }
  }

  const applyTools = async (): Promise<void> => {
    if (!session) return
    if (!toolsApplied) {
      nativeTools = pi.getActiveTools()
      toolsApplied = true
    }
    await pi.setActiveTools([...session.tools])
  }

  const openTask = (): { state: TaskState; taskId: TaskId } | undefined => {
    const state = session?.co.openTask()
    return state ? { state, taskId: state.taskId } : undefined
  }

  /** Every registered tool the Lead does not hold: its name is refused as a bash command word. */
  const foreignCommands = (): string[] => pi.getAllTools().map(tool => tool.name).filter(name => !LEAD_TOOLS.includes(name))

  /** Lead-side gate context: the frozen dispatch and rework, plus the takeover state. */
  const leadContext = (taskId: TaskId, ctx: ExtensionContext): Parameters<typeof decideLeadToolCall>[1] => {
    const runtime = session?.co.runtime(taskId)
    const gate = session!.co.leadGate(taskId)
    const dispatch = runtime?.pendingDispatch
    const pendingDispatch: PendingDispatch | undefined = dispatch
      ? { brief: dispatch.brief, agent: dispatch.agent, name: dispatch.name, token: dispatch.token }
      : undefined
    // Only a confined order with a declared scope lets the Lead edit; a takeover has its own tools.
    const editScope = gate.confine && gate.allowedPaths.length && !gate.takeover
      ? { root: gate.root, allowedPaths: gate.allowedPaths, cwd: ctx.cwd }
      : undefined
    return {
      root: gate.root, takeover: gate.takeover, allowedPaths: gate.allowedPaths,
      roundInFlight: session!.co.roundInFlight(taskId), strict: strictWorkflow(),
      ...(editScope ? { editScope } : {}),
      ...(runtime?.frozenRework ? { frozenRework: runtime.frozenRework } : {}),
      ...(pendingDispatch ? { pendingDispatch } : {}),
      foreignCommands: foreignCommands(),
    }
  }

  /** A fusion tool result: plain text for the model, or a thrown error it can act on. */
  const outcome = async (run: () => string | Promise<string>): Promise<{ content: { type: 'text'; text: string }[]; details: Record<string, never> }> => {
    try {
      return { content: [{ type: 'text' as const, text: await run() }], details: {} }
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error))
    }
  }

  const strictWorkflow = (): boolean => workflowMode(settings) === 'strict'

  const requireOpen = (): TaskId => {
    const open = openTask()
    if (!open) throw new Error('No Fusion task is open for this request: answer directly, or send a message that starts a task.')
    return open.taskId
  }

  /** Strict mode: the task the request of the current turn belongs to. */
  let requestTaskId: TaskId | undefined

  /**
   * Strict mode: one request may carry several work orders in turn. The first accept completes
   * the request's task, so the next delegation continues that request as a new task instead of
   * being refused for the lack of an open task.
   */
  const continueRequest = (ctx: ExtensionContext): TaskId => {
    const origin = requestTaskId
    const latest = userMessages(ctx).at(-1)?.text.trim()
    if (session && origin && latest && session.co.tasks().some(state => state.taskId === origin)) {
      return session.co.ensureTask({ prompt: latest, continueFrom: origin }).taskId
    }
    throw new Error('No Fusion task is open for this request: answer directly, or send a message that starts a task.')
  }

  /**
   * The request that triggered this delegation. Earlier turns are not repeated to the Sidekick:
   * the Lead writes the brief, including any clarification that still matters, as Devin does.
   */
  const currentRequest = (ctx: ExtensionContext): string[] => {
    const latest = userMessages(ctx).at(-1)?.text.trim()
    return latest ? [latest] : []
  }

  /**
   * A direct `task` call still gets the machine header and a runtime record, so the Sidekick's
   * sandbox, activity rows and fusion_wait work exactly as they do after fusion_delegate. The
   * Lead's own brief is preserved; only the header and the frozen order are added. No token and
   * no acceptance commands: the Lead verifies the result itself, as Devin does.
   */
  const directDispatch = async (input: Record<string, unknown>, ctx: ExtensionContext, toolCallId: string): Promise<{ input: Record<string, unknown> } | undefined> => {
    if (!session || strictWorkflow()) return undefined
    if (Array.isArray(input.tasks) && (input.tasks as unknown[]).length !== 1) throw new Error('Dispatch exactly one Sidekick per call.')
    const item = Array.isArray(input.tasks) ? (input.tasks as Record<string, unknown>[])[0] : input
    const agent = item && typeof item.agent === 'string' ? item.agent : ''
    if (agent !== SIDEKICK_AGENT && agent !== EXPLORER_AGENT) return undefined
    const open = openTask()
    if (open && session.co.runtime(open.taskId)?.pendingDispatch) return undefined
    const brief = typeof item?.task === 'string' ? item.task.trim() : ''
    if (!brief) return undefined
    const mode = agent === EXPLORER_AGENT ? 'explore' : 'implement'
    const result = JSON.parse(await session.co.delegate({
      mode, goal: brief.slice(0, 120), brief, direct: true, requirements: [], userTexts: [brief],
      root: ctx.cwd, checks: [], workflow: 'direct',
    })) as { taskId: TaskId }
    const refused = session.co.claimDispatch(result.taskId, toolCallId)
    if (refused) throw new Error(refused)
    const frozen = session.co.runtime(result.taskId)?.pendingDispatch?.brief
    if (!frozen) return undefined
    const spawn = { ...item, task: frozen, schemaMode: item.schemaMode ?? 'strict' }
    // omp's batch shape requires a shared context; the frozen brief is the natural one.
    return { input: Array.isArray(input.tasks)
      ? { ...input, context: typeof input.context === 'string' && input.context.trim() ? input.context : frozen, tasks: [spawn] }
      : spawn }
  }

  /** Strict mode uses the whole current task's quoted user text and requires it to exist; direct mode does not. */
  const delegateInput = (ctx: ExtensionContext): { taskId?: TaskId; userTexts: string[] } => {
    if (!strictWorkflow()) return { userTexts: currentRequest(ctx) }
    const taskId = openTask()?.taskId ?? continueRequest(ctx)
    return { taskId, userTexts: currentUserTexts(ctx, taskId) }
  }

  const currentUserTexts = (ctx: ExtensionContext, taskId: TaskId): string[] => {
    const users = userMessages(ctx)
    const position = (entryId: string): number | undefined => ctx.sessionManager.getBranch().findIndex(entry => entry.id === entryId)
    return session!.co.userTextsFor(taskId, users, position)
  }

  /** Keep the active-tool list in step with the takeover state. */
  const syncTakeover = async (ctx: ExtensionContext): Promise<void> => {
    if (!session) return
    const gate = openTask() ? session.co.leadGate(openTask()!.taskId) : undefined
    const takeover = Boolean(gate?.takeover)
    // Inside a declared scope of an open confined order the Lead also holds `edit` (and `write`);
    // the gate confines both to allowedPaths. Outside one it has neither.
    const leadEdit = Boolean(gate?.confine && gate.allowedPaths.length) && !takeover
    const tools = [...LEAD_TOOLS, ...(takeover ? TAKEOVER_TOOLS : []), ...(leadEdit ? LEAD_EDIT_TOOLS : [])]
    if (takeover === session.takeover && [...session.tools].join() === tools.join()) return
    session.takeover = takeover
    session.tools = new Set(tools)
    await applyTools()
  }

  const workerProbe = (ctx: ExtensionContext, taskId: TaskId) => () => {
    const runtime = session?.co.runtime(taskId)
    const round = runtime?.awaiting
    if (!round) return 'unknown' as const
    const snapshot = ctx.getAsyncJobSnapshot()
    const state = workerJobState(snapshot, runtime.childId, round, false)
    if (state !== 'unknown' || !round.continuingJobId || !session) return state
    const open = session.co.openTask()
    if (open?.taskId !== taskId || !open.currentWorkOrder) return state
    const confirmed = readSteps(session.dir, open.currentWorkOrder.id, round.briefRevision) > 0
      || readYieldRecords(session.dir, open.currentWorkOrder.id, round.briefRevision).some(record =>
        record.childId === runtime.childId && record.briefRevision === round.briefRevision && record.outcome !== 'rejected')
      || Boolean(readFailure(session.dir, taskId, round.briefRevision))
    return workerJobState(snapshot, runtime.childId, round, confirmed)
  }

  /** Per-model choices outlive the session, so they live in fusion.json under `cache`. */
  const cacheSettingSource = (): CacheSettingSource => ({
    get: (provider, model) => cacheSetting(settings, provider, model),
    save: (provider, model, setting) => {
      settings = withCacheSetting(settings, provider, model, setting)
      saveSettings(getAgentDir(), settings)
    },
    keys: () => cacheModels(settings),
  })

  /**
   * The watcher: once the Sidekick's round ends, validate it. omp's own job delivery then
   * resumes the Lead, and fusion_wait returns the validated result.
   */
  const watchSidekick = (ctx: ExtensionContext): void => {
    if (!session || !active(ctx) || session.polling) return
    const open = openTask()
    if (!open) return
    const runtime = session.co.runtime(open.taskId)
    if (!runtime?.awaiting) return
    session.polling = true
    session.busy = 'validating'
    refreshUi(ctx)
    void session.co.poll(open.taskId, workerProbe(ctx, open.taskId))
      .catch(() => { /* a failed validation is reported to the Lead through fusion_wait */ })
      .finally(() => { if (session) { session.polling = false; session.busy = undefined; refreshUi(ctx) } })
  }

  /**
   * Bring the session in line with its model: Fusion selected means the pseudo-model
   * carries the Lead's metadata, the Lead whitelist is active and the Lead prompt
   * applies; any other model means the native tools are back. Idempotent, so it can
   * run before every prompt.
   */
  const sync = async (ctx: ExtensionContext): Promise<void> => {
    if (ctx.agent.kind !== 'main') return
    settings = loadSettings(getAgentDir())
    resolveRolesNow(ctx)
    if (!isFusionModel(ctx.models.current())) {
      takeFusionNotice(modeNotice, false)
      if (toolsApplied) {
        await pi.setActiveTools(nativeTools.filter(name => !FUSION_TOOL_NAMES.has(name)))
        toolsApplied = false
        if (session) session.tools = new Set(nativeTools)
      }
      refreshUi(ctx)
      return
    }
    publishEntry(fusionEntry(lead, copyLanguage()))
    if (takeFusionNotice(modeNotice, true)) {
      // One notification per switch to Fusion, not one per turn: the user asked what the Lead may do.
      ctx.ui.notify(bi(
        'Fusion 已开启：Lead 负责计划与审查，Sidekick 编写代码，Lead 只在已声明范围内直接编辑。`/fusion` 显示状态与设置。',
        'Fusion is on: the Lead plans and reviews, the Sidekick writes, the Lead edits only inside a declared scope. `/fusion` shows status and settings.'), 'info')
    }
    // A model switch re-applies the base whitelist: restore the scoped write/edit of an open order.
    if (session) await syncTakeover(ctx)
    const target = ctx.models.resolve(`${FUSION_PROVIDER}/${FUSION_MODEL}`)
    // The session holds the entry it was selected with; re-select the published one so
    // the context window, output cap and price are the Lead's, not the generic defaults.
    if (target && ctx.getContextUsage()?.contextWindow !== target.contextWindow) await pi.setModel(target)
    if (!toolsApplied && session) {
      // Coming back from another model: the Lead whitelist replaces the native tool set again.
      session.tools = new Set(LEAD_TOOLS)
      session.takeover = false
      await applyTools()
    }
    if (!lead) {
      // The Lead chain ends at the `task` role, which may itself point at the Fusion pseudo-model.
      const task = ctx.models.resolve('@task')
      ctx.ui.notify(task && isFusionModel(task)
        ? bi('Fusion 没有可用的 Lead 模型：modelRoles.task 指向 Fusion 自己。请配置 modelRoles.lead，或把 modelRoles.task 改成一个真实模型。',
          'Fusion has no Lead model: modelRoles.task points at Fusion itself. Set modelRoles.lead, or give modelRoles.task a real model.')
        : bi('Fusion 没有可用的 Lead 模型：请在 config.yml 的 modelRoles 里配置 lead（或 task）。',
          'Fusion has no Lead model: set modelRoles.lead (or modelRoles.task) in config.yml.'), 'error')
    }
  }

  let watching = false
  /** One notification per switch to Fusion; one reminder after the Lead's first direct edit. */
  const modeNotice: NoticeState = {}
  const editNotice: NoticeState = {}

  const bind = (ctx: ExtensionContext): void => {
    settings = loadSettings(getAgentDir())
    resolveRolesNow(ctx)
    const dir = join(getAgentDir(), 'fusion', ctx.sessionManager.getSessionId())
    const log: EventLog = {
      events: () => ctx.sessionManager.getBranch().flatMap(entry =>
        entry.type === 'custom' && entry.customType === FUSION_EVENT_ENTRY && (entry as { data?: unknown }).data ? [(entry as { data: FusionEvent }).data] : []),
      append: event => { pi.appendEntry(FUSION_EVENT_ENTRY, event) },
    }
    const store = new SessionFusionStore(dir, log)
    const policy = new CachePolicy(store, cacheSettingSource())
    const exec: CheckExec = async (command, options) => {
      const result = await pi.exec('bash', ['-lc', command], { cwd: options.cwd, timeout: options.timeoutMs, signal: options.signal })
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.killed ? null : result.code, killed: result.killed }
    }
    const routes = (): { lead: { provider: string; model: string }; sidekick: { provider: string; model: string } } => ({
      lead: { provider: lead?.provider ?? 'unresolved', model: lead?.id ?? 'unresolved' },
      sidekick: { provider: sidekick?.provider ?? 'unresolved', model: sidekick?.id ?? 'unresolved' },
    })
    forwarderState.onUsage = usage => {
      const state = session?.co.openTask()
      if (!session || !state || usage.usd === null) return
      session.co.recordLeadUsage({ role: 'lead', provider: usage.provider, model: usage.model, requests: 1, input: usage.input, output: usage.output, cacheRead: usage.cacheRead, usd: usage.usd, ...(usage.keepalive ? { keepalive: true } : {}), at: new Date().toISOString() })
      refreshUi(session.ctx)
    }
    lastView = undefined
    lastLive = undefined
    session = {
      ctx,
      dir,
      store,
      policy,
      co: new FusionCoordinator({
        store, dir, exec, parent: ctx.agent.id as unknown as SessionId, root: ctx.cwd,
        routes: routes(),
        // Where bubblewrap exists the Sidekick's shell is confined to allowedPaths and the
        // snapshots cover those paths; elsewhere the whole tree is audited as before.
        confine: bwrapAvailable(),
        onTerminal: taskId => { session?.co.cleanup(taskId); void syncTakeover(ctx); refreshUi(ctx) },
      }),
      polling: false,
      tools: new Set(LEAD_TOOLS),
      takeover: false,
    }
    // A rebind (branch or tree switch) starts a fresh series; the old timer can only ping the old request.
    keepalive?.close()
    keepalive = new CacheKeepalive({
      getLead: () => forwarderState.lead,
      stream: streamSimple,
      policy: model => {
        const effective = policy.resolve(model.provider, model.id, 'lead', settings.cacheKeepalive?.lead)
        return { mode: effective.mode, intervalSeconds: effective.intervalSeconds }
      },
      context: () => {
        if (!session || session.ctx.agent.kind !== 'main') return { main: false, waiting: false, sideRequest: compacting }
        const state = session.co.openTask()
        if (!state?.currentWorkOrder) return { main: true, waiting: false, taskId: state?.taskId, sideRequest: compacting }
        const running = leadActive || workerProbe(session.ctx, state.taskId)() === 'running'
        return { main: true, waiting: running, taskId: state.taskId, sideRequest: compacting }
      },
      onUsage: usage => { forwarderState.onUsage?.(usage) },
      observe: (model, sample) => {
        const effective = policy.resolve(model.provider, model.id, 'lead', settings.cacheKeepalive?.lead)
        policy.observe(model.provider, model.id, sample, effective.intervalSeconds)
        refreshUi(session?.ctx ?? ctx)
      },
      onState: () => { if (session) refreshUi(session.ctx) },
    })
  }

  pi.on('session_before_compact', (_event, ctx) => {
    if (ctx.agent.kind !== 'main') return
    compacting = true
    keepalive?.stop('compaction')
  })

  pi.on('session_compact', (_event, ctx) => {
    if (ctx.agent.kind === 'main') compacting = false
  })

  let history = new ToolHistory()
  const shell = new ShellProgress()
  const roundKey = (header: BriefHeader) => `${header.workOrderId}:${header.briefRevision}`

  // The context hook runs before provider-specific serialization. Never change the stored transcript.
  pi.on('context', (event, ctx) => {
    if (ctx.agent.kind === 'main' ? !active(ctx) : !sidekickBrief(ctx)) return
    let messages: typeof event.messages | undefined
    for (let i = 0; i < event.messages.length; i++) {
      const message = event.messages[i]!
      if (message.role !== 'assistant') continue
      const restored = history.restore(message)
      if (restored === message) continue
      messages ??= event.messages.slice()
      messages[i] = restored
    }
    return messages ? { messages } : undefined
  })

  pi.on('session_start', async (_event, ctx) => {
    history = new ToolHistory()
    if (ctx.agent.kind !== 'main') return
    bind(ctx)
    session!.co.onSessionStart()
    await sync(ctx)
    refreshUi(ctx)
    if (!watching) {
      // The host clears it on session shutdown; one timer serves every rebind of this session.
      watching = true
      ctx.setInterval(() => {
        // A config.yml modelRoles change lands here before the next prompt: refresh the status line at once.
        const roles = resolveRolesNow(ctx)
        if (!rolesEqual(roles, rolesHeld)) {
          rolesHeld = roles
          publishEntry(fusionEntry(lead, copyLanguage()))
          refreshUi(ctx)
        }
        watchSidekick(ctx)
      }, 1_000)
    }
  })
  pi.on('session_branch', async (_event, ctx) => { if (ctx.agent.kind === 'main') { bind(ctx); await sync(ctx); refreshUi(ctx) } })
  pi.on('session_tree', async (_event, ctx) => { if (ctx.agent.kind === 'main') { bind(ctx); await sync(ctx); refreshUi(ctx) } })

  pi.on('before_agent_start', async (event, ctx) => {
    if (ctx.agent.kind !== 'main') return
    await sync(ctx)
    if (!active(ctx) || !session) return
    if (strictWorkflow()) {
      const task = session.co.noteInput({ prompt: event.prompt, boundaryEntryId: promptBoundary(ctx, event.prompt), delivery: true })
      if (task) requestTaskId = task.taskId
    }
    refreshUi(ctx)
    return { systemPrompt: [...event.systemPrompt, LEAD_PROMPT] }
  })

  pi.on('before_subagent_spawn', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !active(ctx)) return
    const ours = event.agent === SIDEKICK_AGENT || event.agent === EXPLORER_AGENT
    if (!ours) return { block: true, reason: 'Fusion is the session model: the only agents it dispatches are its Sidekick and Explorer, through fusion_delegate, fusion_explore or fusion_delegate_text followed by task.' }
    if (!sidekick) return { block: true, reason: 'Fusion has no Sidekick model: set modelRoles.sidekick or modelRoles.smol in config.yml (or run /fusion setup), then delegate again.' }
    return { model: [sidekickSpec], note: `Fusion Sidekick: ${sidekick.provider}/${sidekick.id}` }
  })

  /** The Sidekick's brief header, when this session is a Fusion Sidekick. */
  const sidekickBrief = (ctx: ExtensionContext): BriefHeader | undefined =>
    ctx.agent.kind === 'sub' ? latestBriefHeader(briefTexts(ctx)) : undefined

  /** Whether the latest parsed header belongs to an order that runs without confinement. */
  const sidekickUnconfined = (ctx: ExtensionContext): boolean => sidekickBrief(ctx)?.confine === false

  type ToolCallEventLike = { toolName: string; toolCallId: string; input: unknown }
  type ToolResultEventLike = { toolName: string; toolCallId: string; input: Record<string, unknown>; content: unknown; isError: boolean; details: unknown }
  type MessageEndEventLike = { message: Record<string, unknown> & { role: string } }
  type EventCtx<E> = (event: E, ctx: ExtensionContext) => unknown

  const onToolCall: EventCtx<ToolCallEventLike> = async (event, ctx) => {
    if (ctx.agent.kind === 'main') {
      if (!session || !active(ctx)) return
      const input = event.input as Record<string, unknown>
      // A direct task is registered before it runs, so its result can be collected with fusion_wait.
      if (event.toolName === 'task') {
        const prepared = await directDispatch(input, ctx, event.toolCallId)
        if (prepared) {
          history.remember(event.toolCallId, event.toolName, input)
          return prepared
        }
      }
      const open = openTask()
      if (!open) return decideLeadToolCallWithoutTask({ toolName: event.toolName, input }, { root: ctx.cwd, takeover: false, allowedPaths: [], strict: strictWorkflow(), foreignCommands: foreignCommands() })
      const decision = decideLeadToolCall({ toolName: event.toolName, input }, leadContext(open.taskId, ctx))
      if (decision?.block) return { block: true, reason: decision.reason }
      if (decision?.input && event.toolName === 'task') {
        const refused = session.co.claimDispatch(open.taskId, event.toolCallId)
        if (refused) return { block: true, reason: refused }
        history.remember(event.toolCallId, event.toolName, input)
      }
      // A file the Lead writes itself is recorded as the Lead's change, not the Sidekick's.
      if ((event.toolName === 'write' || event.toolName === 'edit') && !decision?.block) {
        const resolved = decision?.input ?? input
        const agentWrite = event.toolName === 'write' && typeof resolved.path === 'string' && resolved.path.startsWith('agent://')
        if (agentWrite) {
          const live = ctx.getAsyncJobSnapshot()?.running.find(job => job.agentId === open.state.acceptedChild && job.type === 'task')
          const refused = session.co.claimReworkDelivery(open.taskId, event.toolCallId, live?.id)
          if (refused) return { block: true, reason: refused }
          history.remember(event.toolCallId, event.toolName, input)
        } else session.co.noteLeadEdit(open.taskId, event.toolName, resolved)
      }
      return decision?.input ? { input: decision.input } : undefined
    }
    // Sidekick session: the frozen header of its latest brief carries the scope and the step limit.
    const header = sidekickBrief(ctx)
    if (!header) return
    const raw = event.input as Record<string, unknown>
    const input = event.toolName === 'bash' ? history.retry(event.toolCallId, roundKey(header), raw) : raw
    // The Lead's status line reads this, so record the call before any gate decision returns.
    const activityKey = `${header.workOrderId}:${event.toolCallId}`
    const recorded = activityNumbers.get(header.workOrderId) ?? Math.max(0, ...readActivity(header.dir, header.workOrderId, 200).map(entry => entry.number ?? 0))
    activityNumbers.set(header.workOrderId, recorded + 1)
    recordActivityStart(header.dir, header.workOrderId, {
      number: recorded + 1, at: new Date().toISOString(), id: activityKey, tool: event.toolName,
    }, event.toolName, input)
    const command = event.toolName === 'bash' && typeof input.command === 'string' ? input.command : undefined
    if (command !== undefined && header.confine !== false) {
      const reason = shell.refuse(roundKey(header), command, header.sandbox === 'bwrap')
      if (reason) {
        // omp can reject a call without emitting tool_result. Close this row here.
        recordActivityEnd(header.dir, header.workOrderId, { id: activityKey, at: new Date().toISOString(), durationMs: 0 }, 'bash', true, reason)
        if (session) refreshUi(session.ctx)
        return { block: true, reason }
      }
    }
    activityCalls.set(activityKey, { started: Date.now(), round: roundKey(header), command })
    if (session) refreshUi(session.ctx)
    if (event.toolName === 'yield') {
      // Record the call under the header it was issued with: its result is judged under this
      // exact brief, and only the host's own terminal answer can produce the round's report.
      yields.call(header, event.toolCallId, event.input)
      return
    }
    // A legacy unconfined work order has no sandbox and no path gate: the shell and the file tools may
    // write anywhere this user can, and the brief tells the Sidekick to stay inside the task.
    if (sidekickUnconfined(ctx)) return
    // A confined Sidekick runs each shell command inside the sandbox: the allowed paths, its
    // scratch directory and the dependency caches accept writes, every other path refuses them.
    if (event.toolName === 'bash' && header.sandbox === 'bwrap' && typeof input.command === 'string') {
      // A plain deletion needs its parent directory writable inside the sandbox; every other
      // command keeps exactly the confinement it had.
      const removal = shellRemoval(input.command, { root: header.root, allowedPaths: header.allowedPaths, cwd: ctx.cwd })
      if (removal && 'refusal' in removal) return { block: true, reason: removal.refusal }
      const scratch = header.scratch ?? join(header.dir, 'scratch', encodeURIComponent(header.workOrderId))
      prepareScratch(scratch)
      const confined = sidekickCommand({
        root: header.root, allowedPaths: header.allowedPaths, scratch, unlink: removal?.paths,
      }, event.toolCallId, removal ? removal.command : input.command)
      history.remember(event.toolCallId, event.toolName, input, { round: roundKey(header), command: confined })
      return { input: { ...input, command: confined } }
    }
    const decision = decideSidekickToolCall({ toolName: event.toolName, input }, { root: header.root, allowedPaths: header.allowedPaths, cwd: ctx.cwd })
    if (decision?.block) return { block: true, reason: decision.reason }
    return decision?.input ? { input: decision.input } : undefined
  }

  /** Host answers to the Sidekick's `yield` calls; only a confirmed terminal success is a report. */
  const yields = new YieldCollector()
  /** When each recorded Sidekick call started, by work order and tool call id. */
  const activityCalls = new Map<string, { started: number; round: string; command?: string }>()
  /** Last call number recorded per work order, so a call does not re-read the whole log. */
  const activityNumbers = new Map<string, number>()

  const onProviderRequest: EventCtx<unknown> = (event, ctx) => {
    const header = sidekickBrief(ctx)
    if (!header) return
    // The native yield stays the one delivery channel, but the Sidekick is only
    // ever asked for a complete report: the offered schema names just `data`.
    // Computed first so the step budget below runs on every request.
    const scoped = reportRequest((event as { payload?: unknown }).payload)
    const spent = bumpSteps(header.dir, header.workOrderId, header.briefRevision)
    if (shell.exhausted(roundKey(header))) {
      writeFailure(header.dir, header.taskId, header.briefRevision, {
        message: 'Repeated shell calls made no progress after three refusals.', at: new Date().toISOString(), code: 'NO_PROGRESS',
      })
      ctx.abort()
      return
    }
    if (spent > header.steps.limit) {
      ctx.abort()
      return
    }
    if (spent === header.steps.limit) {
      pi.sendMessage({
        customType: 'omp-model-fusion.wrap-up',
        content: `[Fusion step budget] This is your last admitted model request for this work order. Submit your structured final report now with status blocked or needs-decision and name what remains.`,
        display: false,
      }, { deliverAs: 'aside' })
    } else if (spent === header.steps.limit - 1) {
      pi.sendMessage({
        customType: 'omp-model-fusion.wrap-up',
        content: `[Fusion step budget] One more model request is admitted after this one. Finish the step you are on and submit your structured final report.`,
        display: false,
      }, { deliverAs: 'aside' })
    }
    return scoped
  }

  const onToolResult: EventCtx<ToolResultEventLike> = (event, ctx) => {
    if (ctx.agent.kind !== 'main') {
      const header = sidekickBrief(ctx)
      if (!header) return
      // The host's answer to a `yield`: the collector writes the report only on a confirmed
      // terminal success; a rejected call, an abort and unknown shapes are recorded as facts.
      let verdict: YieldVerdict | undefined
      if (event.toolName === 'yield') {
        verdict = yields.result(header, event, { childId: ctx.agent.id })
      }
      // Pair the result with the call recorded in `tool_call`, for `/fusion log` and the status line.
      const activityKey = `${header.workOrderId}:${event.toolCallId}`
      const call = activityCalls.get(activityKey)
      if (call) {
        activityCalls.delete(activityKey)
        shell.result(call.round, event.toolName, call.command, event.isError)
        // The host can abort a yield with isError=false. Its delivery verdict takes precedence.
        recordActivityEnd(header.dir, header.workOrderId, {
          id: activityKey, at: new Date().toISOString(), durationMs: Date.now() - call.started,
        }, event.toolName, event.isError, event.content, verdict?.ok)
        if (session) refreshUi(session.ctx)
      }
      return
    }
    if (!session || !active(ctx)) return
    const open = openTask()
    if (!open) return
    const runtime = session.co.runtime(open.taskId)
    if (event.toolName === 'task') {
      const notice = session.co.onTaskResult(open.taskId, { toolCallId: event.toolCallId, isError: event.isError, details: event.details, text: textOf(event.content) })
      refreshUi(ctx)
      return notice ? { additionalContext: notice } : undefined
    }
    if (event.toolName === 'write' && typeof event.input.path === 'string' && event.input.path.startsWith('agent://')) {
      const agentId = event.input.path.slice('agent://'.length).replace(/\/$/, '')
      if (runtime?.frozenRework?.agentId !== agentId) return
      if (event.isError) return { additionalContext: session.co.onReworkDeliveryFailed(open.taskId, event.toolCallId) }
      try {
        if (!session.co.onReworkDelivered(open.taskId, event.toolCallId)) return
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
      }
      refreshUi(ctx)
      return { additionalContext: 'The rework reached the same Sidekick. Call fusion_wait for its new report and the acceptance results.' }
    }
    // The Lead's first direct file edit in this session: say once where the work normally belongs.
    const reminder = takeLeadEditReminder(editNotice, isLeadFileEdit(event.toolName, event.input.path) && !event.isError)
    if (reminder) return { additionalContext: reminder }
  }

  const onMessageEnd: EventCtx<MessageEndEventLike> = (event, ctx) => {
    const header = sidekickBrief(ctx)
    if (!header || event.message.role !== 'assistant') return
    const message = event.message as unknown as { provider?: string; model?: string; usage?: { input?: number; output?: number; cacheRead?: number; cost?: { total?: number } }; stopReason?: string; errorMessage?: string }
    if (message.stopReason === 'error' && message.errorMessage) {
      writeFailure(header.dir, header.taskId, header.briefRevision, { message: message.errorMessage, at: new Date().toISOString() })
      return
    }
    const usage = message.usage
    if (!usage) return
    appendUsage(header.dir, header.taskId, {
      role: 'worker', requests: 1, provider: message.provider ?? '', model: message.model ?? '',
      input: usage.input ?? null, output: usage.output ?? null, cacheRead: usage.cacheRead ?? null,
      usd: typeof usage.cost?.total === 'number' ? String(usage.cost.total) : null,
      at: new Date().toISOString(),
    })
  }

  pi.on('tool_call', onToolCall as never)
  pi.on('before_provider_request', onProviderRequest as never)
  pi.on('tool_result', onToolResult as never)
  pi.on('tool_execution_end', (event, ctx) => {
    if (!event.isError) return
    if (ctx.agent.kind === 'main') {
      if (event.toolName === 'task' || event.toolName === 'write') session?.co.releaseFailedHandoff(event.toolName, event.toolCallId)
      return
    }
    // A blocked tool never reached the normal result hook. Close its activity row once.
    const header = sidekickBrief(ctx)
    if (!header) return
    const id = `${header.workOrderId}:${event.toolCallId}`
    const call = activityCalls.get(id)
    if (!call) return
    activityCalls.delete(id)
    recordActivityEnd(header.dir, header.workOrderId, { id, at: new Date().toISOString(), durationMs: Date.now() - call.started },
      event.toolName, true, (event.result as { content?: unknown })?.content)
  })
  pi.on('message_end', onMessageEnd as never)


  pi.on('turn_start', (_event, ctx) => {
    if (ctx.agent.kind !== 'main') return
    leadActive = true
    leadSince = Date.now()
    refreshUi(ctx)
  })

  pi.on('turn_end', (_event, ctx) => {
    if (ctx.agent.kind !== 'main') return
    leadActive = false
    refreshUi(ctx)
  })

  pi.on('agent_end', async (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !session || !active(ctx) || event.willContinue) return
    const state = session.co.openTask()
    if (!state) return
    session.co.onTurnEnd({ userTexts: currentUserTexts(ctx, state.taskId), assistantText: lastAssistantText(ctx) })
    await syncTakeover(ctx)
    refreshUi(ctx)
  })

  // A user message interrupts a blocked fusion_wait: the Lead handles it, then waits again.
  pi.on('input', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !session || !active(ctx)) return
    if (isControlInput(event.text, () => pi.getCommands())) return
    session.co.noteInput(strictWorkflow() ? { prompt: event.text, boundaryEntryId: promptBoundary(ctx, event.text), delivery: false } : undefined)
  })

  // omp delivers a queued message at a tool boundary: from there a wait blocks again.
  pi.on('before_agent_start', (event, ctx) => {
    if (ctx.agent.kind === 'main' && event.reason === 'prompt') session?.co.inputDelivered()
  })

  pi.on('session_stop', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !session || !active(ctx)) return
    const state = session.co.openTask()
    if (!state) return
    const instruction = session.co.onSessionStop({ userTexts: currentUserTexts(ctx, state.taskId), assistantText: lastAssistantText(ctx) })
    if (!instruction) return
    // The host caps continuation turns on its own; a user interrupt always ends the turn.
    return { decision: 'block', reason: instruction }
  })

  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.mode === 'tui') { ctx.ui.setStatus('fusion', undefined); ctx.ui.setWidget('fusion', undefined); ctx.ui.setWidget('fusion-live', undefined); lastStatus = undefined; lastWidget = undefined; lastLiveText = undefined }
    if (ticker !== undefined) { ctx.clearTimer(ticker); ticker = undefined }
    if (ctx.agent.kind === 'main') { keepalive?.close(); keepalive = undefined }
  })

  const z = pi.zod
  const acceptanceChecks = z.array(z.object({
    command: z.string(),
    id: z.string().optional(),
    description: z.string().optional(),
    parser: z.enum([...TEST_PARSERS, 'exit-code']).optional().describe('Omit for scripts checked by exit code. For a test suite, select its count parser.'),
    timeoutSeconds: z.number().optional(),
    definitionPaths: z.array(z.string()).optional().describe('Existing acceptance files whose bytes must stay unchanged'),
    baseline: z.literal('no-new-failures').optional(),
  }))
  const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: {} })

  /** One transcript line per Fusion tool call: what was asked, then what the runtime answered. */
  const short = (value: unknown, max = 96): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  const askOf = (name: string, args: Record<string, unknown>): string => {
    switch (name) {
      case 'fusion_delegate': return `${short(args.goal, 80)} · ${JSON.stringify(args.allowedPaths ?? [])} · ${Array.isArray(args.checks) ? args.checks.length : 0} checks`
      case 'fusion_explore':
      case 'fusion_delegate_text': return short(args.goal, 110)
      case 'fusion_review_result': return `${short(args.decision)} · ${short(args.reason)}`
      case 'fusion_rework': return `${short(args.feedback)}${Array.isArray(args.addAllowedPaths) && args.addAllowedPaths.length ? ` · +${args.addAllowedPaths.length} paths` : ''}`
      case 'fusion_takeover': return short(args.reason)
      case 'fusion_submit_result': return `${short(args.status)} · ${short(args.summary, 80)}`
      default: return ''
    }
  }
  const answerOf = (result: { content?: unknown; isError?: boolean }): string => {
    const raw = textOf(result.content)
    let parsed: Record<string, unknown> | undefined
    try { parsed = JSON.parse(raw) } catch { /* plain text */ }
    if (result.isError) return short(raw, 140)
    if (!parsed) return short(raw, 80)
    const parts = [
      parsed.status ?? parsed.decision, parsed.phase,
      parsed.verification && typeof parsed.verification === 'object' ? (parsed.verification as { verification?: string }).verification : parsed.verification,
      parsed.reasonCode, parsed.workOrderId ? `order ${short(parsed.workOrderId, 8)}` : undefined,
    ]
    return parts.filter(Boolean).map(String).join(' · ')
  }
  /** One transcript line per Fusion call: what was asked, then what the runtime answered. */
  const renderer = (name: string) => ({
    renderCall: (args: unknown, _options: unknown, theme: { bold(text: string): string }) => ({
      render: () => [`${theme.bold('Fusion')} ${name.replace(/^fusion_/, '')} ${askOf(name, (args ?? {}) as Record<string, unknown>)}`.trimEnd()],
      isTranscriptBlockCompact: () => true,
    }),
    // An error keeps the default card so its reason stays fully visible.
    renderResult: (result: unknown, options: { isPartial?: boolean }, theme: { bold(text: string): string }) => {
      const outcome = (result ?? {}) as { content?: unknown; details?: { fusionLive?: LivePanelView; fusionRound?: WaitRound }; isError?: boolean }
      if (outcome.isError) return undefined
      // While fusion_wait runs, its card is the Sidekick's live steps, drawn from what the partial result carried.
      if (options.isPartial && outcome.details?.fusionLive) {
        const live = outcome.details.fusionLive
        return { render: (width: number) => livePanel({ ...live, width, now: Date.now() }) }
      }
      const answer = `${theme.bold('Fusion')} → ${answerOf(outcome)}`
      const round = outcome.details?.fusionRound
      return {
        render: (width: number) => (round ? [cutCells(answer, width), cutCells(roundLine(round), width)] : [answer]),
        isTranscriptBlockCompact: () => true,
      }
    },
  })

  pi.registerTool({
    name: 'fusion_delegate',
    label: 'Fusion delegate',
    ...renderer('fusion_delegate'),
    loadMode: 'essential',
    description: 'Freeze an implementation work order and return the task arguments that dispatch the Sidekick. The Sidekick and the acceptance commands are confined to the workspace; allowedPaths narrows that scope. The frozen acceptance commands run when it ends.',
    parameters: z.object({
      goal: z.string().describe('What the work order achieves'),
      brief: z.string().describe('Lead-authored stage brief: what must be true, decisions, pitfalls, required evidence'),
      constraints: z.array(z.string()).optional().describe('Constraints that apply throughout the work order'),
      allowedPaths: z.array(z.string()).optional().describe('Workspace-relative paths the Sidekick may change, including new regression tests. Omit or pass [] to allow the whole workspace.'),
      root: z.string().optional().describe('Absolute directory the allowedPaths are relative to. Defaults to the session directory; name another project\'s directory when the work lives there'),
      checks: acceptanceChecks.describe('Acceptance commands run with the Sidekick\'s write scope (allowedPaths, TMPDIR, the dependency caches). A command that has to write elsewhere in the tree fails.'),
      requirements: z.array(z.string()).optional().describe('Quote 1-20 exact excerpts from the original user request. Keep plan steps, synthetic approvals and system reminders out of requirements. Review each excerpt by its 1-based index.'),
      solutionSpace: z.string().optional(),
    }),
    execute: async (_id, params: { goal: string; brief: string; constraints?: string[]; allowedPaths?: string[]; confine?: boolean; root?: string; checks: LooseCheck[]; requirements?: string[]; solutionSpace?: string }, _signal, _onUpdate, ctx) => {
      const result = await outcome(() => session!.co.delegate({ ...params, mode: 'implement', ...delegateInput(ctx), root: resolveWorkRoot(params.root, ctx.cwd), workflow: workflowMode(settings) }))
      // The new order may let the Lead edit inside its declared scope.
      await syncTakeover(ctx)
      return result
    },
  })

  pi.registerTool({
    name: 'fusion_explore',
    label: 'Fusion explore',
    ...renderer('fusion_explore'),
    loadMode: 'essential',
    description: 'Freeze a read-only exploration work order and return the task arguments that dispatch the Explorer. It returns source-backed findings without changing files or running commands.',
    parameters: z.object({
      goal: z.string(),
      brief: z.string(),
      constraints: z.array(z.string()).optional(),
      root: z.string().optional().describe('Absolute directory the exploration reads. Defaults to the session directory; name another project\'s directory when the work lives there'),
      solutionSpace: z.string().optional(),
    }),
    execute: (_id, params: { goal: string; brief: string; constraints?: string[]; confine?: boolean; root?: string; solutionSpace?: string }, _signal, _onUpdate, ctx) => outcome(() => {
      return session!.co.delegate({ ...params, mode: 'explore', ...delegateInput(ctx), root: resolveWorkRoot(params.root, ctx.cwd), workflow: workflowMode(settings) })
    }),
  })

  pi.registerTool({
    name: 'fusion_delegate_text',
    label: 'Fusion delegate text',
    ...renderer('fusion_delegate_text'),
    loadMode: 'essential',
    description: 'Freeze a text-only work order (writing, synthesis or analysis of supplied material) and return the task arguments that dispatch the Sidekick. No workspace, test runner or shell is involved.',
    parameters: z.object({
      goal: z.string(),
      brief: z.string().describe('The complete relevant material and the success criteria'),
      constraints: z.array(z.string()).optional(),
      requirements: z.array(z.string()).optional(),
      root: z.string().optional().describe('Absolute directory the work order belongs to. Defaults to the session directory.'),
      solutionSpace: z.string().optional(),
    }),
    execute: (_id, params: { goal: string; brief: string; constraints?: string[]; requirements?: string[]; confine?: boolean; root?: string; solutionSpace?: string }, _signal, _onUpdate, ctx) => outcome(() => {
      return session!.co.delegate({ ...params, mode: 'text', ...delegateInput(ctx), root: resolveWorkRoot(params.root, ctx.cwd), workflow: workflowMode(settings) })
    }),
  })

  pi.registerTool({
    name: 'fusion_wait',
    label: 'Fusion wait',
    ...renderer('fusion_wait'),
    loadMode: 'essential',
    description: 'Block in your turn until the Sidekick round settles and return its report, the check receipts and the change manifest. A user message interrupts the wait and returns the queued followUp task IDs: handle the message first, pass any requests the rework covers in fusion_rework.followUps, then call fusion_wait again. It also returns when interrupted, aborted or after the safety cap. Do not end your turn while the Sidekick runs and do not poll.',
    parameters: z.object({}),
    execute: async (_id, _params, signal, onUpdate, ctx) => {
      const taskId = requireOpen()
      const order = session!.co.openTask()?.currentWorkOrder
      const started = Date.now()
      // While the wait runs, its card in the transcript carries the Sidekick's steps. They go out as a partial
      // result, which omp turns into a display event only (`tool_execution_update` in pi-agent-core's
      // agent-loop): nothing of it reaches the session or the result the model receives.
      const push = onUpdate as unknown as ((partial: { content: { type: 'text'; text: string }[]; details: unknown }) => void) | undefined
      waitCard = push && ctx.hasUI ? {
        push: live => push({
          content: [{ type: 'text', text: livePanel({ ...live, width: 80 }).join('\n') }],
          details: { fusionLive: { ...live, calls: (live.calls ?? []).slice(-8) } },
        }),
      } : undefined
      leadWaiting = true
      try {
        const result = await outcome(() => session!.co.wait(taskId, signal, workerProbe(ctx, taskId)))
        return { ...result, details: { fusionRound: {
          ...(order ? { calls: mergeActivity(readActivity(session!.dir, order.id, 200)).length } : {}),
          seconds: (Date.now() - started) / 1000,
          ended: /"status":"interrupted"/.test(result.content[0]?.text ?? '') ? 'interrupted' : 'settled',
        } } }
      } finally {
        waitCard = undefined
        leadWaiting = false
      }
    },
  })

  // omp asks this only while `extensionRenderers.transcriptPresenters` is on. Then the row of a `fusion_wait` call
  // carries the Sidekick's steps under it, in the transcript itself; the session and the model's context keep the call as it was.

  pi.registerTranscriptPresenter(block => {
    if (block.type !== 'toolCall') return undefined
    presenterSeen = true
    if (block.toolName !== 'fusion_wait') return undefined
    const details = (block.result?.details ?? undefined) as { fusionLive?: LivePanelView; fusionRound?: WaitRound } | undefined
    const presentation = waitCardPresentation({ details, partial: block.isPartial, intent: (block.args as { i?: unknown } | undefined)?.i })
    return presentation ? { compact: presentation } : undefined
  })

  pi.registerTool({
    name: 'fusion_review_result',
    label: 'Fusion review',
    ...renderer('fusion_review_result'),
    loadMode: 'essential',
    description: 'Record your review of the validated candidate. accept requires verified checks, one met verdict per user requirement and a substantive reason; a report awaiting review blocks turn end. A round audited without a report (candidate-review-ready or rework-required) requires candidateEvidenceRef verbatim from fusion_wait.',
    parameters: z.object({
      decision: z.enum(['accept', 'rework', 'needs-decision']),
      reason: z.string().describe('What you checked: requirements, evidence, diff parts'),
      requirements: z.array(z.object({ index: z.number().int().min(1).describe('Requirement number, 1-based as listed in the fusion_wait payload'), met: z.boolean(), evidence: z.string() })).optional(),
      candidateEvidenceRef: z.string().optional().describe('Required for a round audited without a report (candidate-review-ready or rework-required): the evidenceRef fusion_wait returned for it'),
    }),
    execute: async (toolCallId, params: { decision: 'accept' | 'rework' | 'needs-decision'; reason: string; requirements?: { index: number; met: boolean; evidence: string }[]; candidateEvidenceRef?: string }, _signal, _onUpdate, ctx) => {
      try {
        if (!session) throw new Error('No Fusion session is active.')
        const result = session.co.review({ ...params, finishReason: stopReasonOf(ctx, toolCallId) })
        await syncTakeover(ctx)
        refreshUi(ctx)
        return text(result)
      } catch (error) { throw new Error(error instanceof Error ? error.message : String(error)) }
    },
  })

  pi.registerTool({
    name: 'fusion_rework',
    label: 'Fusion rework',
    ...renderer('fusion_rework'),
    loadMode: 'essential',
    description: 'Freeze specific feedback for the same Sidekick and return the write call that delivers it. followUps lists only the queued follow-up task IDs this feedback handles (from an interrupted fusion_wait); they are retired only after delivery, and every unlisted request stays queued. addAllowedPaths only adds paths and only after a report; checks may be corrected only when the command itself is wrong, keeping every protected definition path.',
    parameters: z.object({
      feedback: z.string(),
      followUps: z.array(z.string()).optional().describe('Queued follow-up task IDs this feedback handles, exactly as returned by an interrupted fusion_wait'),
      addAllowedPaths: z.array(z.string()).optional(),
      checks: acceptanceChecks.optional(),
    }),
    execute: (_id, params: ReworkArgs, _signal, _onUpdate, ctx) => outcome(() => {
      requireOpen()
      const result = session!.co.rework(params)
      refreshUi(ctx)
      return result
    }),
  })

  pi.registerTool({
    name: 'fusion_takeover',
    label: 'Fusion takeover',
    ...renderer('fusion_takeover'),
    loadMode: 'essential',
    description: 'Acquire write ownership for a Lead correction. Available only when the runtime unlocked it: two rework rounds with the checks still failing, the Sidekick step limit, or a Sidekick that repeatedly ends without a report.',
    parameters: z.object({ reason: z.string() }),
    execute: async (_id, params: { reason: string }, _signal, _onUpdate, ctx) => {
      const result = await outcome(() => session!.co.takeover({
        reason: params.reason,
        stopChild: async agentId => {
          const jobs = ctx.getAsyncJobSnapshot()
          const stopping = new Set(jobs?.recent.filter(job => job.agentId === agentId && job.status === 'cancelled' && job.endTime === undefined).map(job => job.id))
          for (const job of jobs?.running ?? []) if (job.agentId === agentId) {
            stopping.add(job.id)
            ctx.cancelAsyncJob(job.id)
          }
          const stillRunning = () => {
            const snapshot = ctx.getAsyncJobSnapshot()
            for (const job of snapshot?.recent ?? []) if (job.endTime !== undefined) stopping.delete(job.id)
            return stopping.size > 0 || snapshot?.running.some(job => job.agentId === agentId)
          }
          for (let waited = 0; waited < 60_000 && stillRunning(); waited += 250) await new Promise(resolve => setTimeout(resolve, 250))
          if (stillRunning()) throw new Error('The Sidekick did not stop; try again')
        },
      }))
      await syncTakeover(ctx)
      refreshUi(ctx)
      return result
    },
  })

  pi.registerTool({
    name: 'fusion_submit_result',
    label: 'Fusion submit',
    ...renderer('fusion_submit_result'),
    loadMode: 'essential',
    description: 'Lead use only during a takeover: submit your own correction so the frozen checks and the audit run again; you are read-only again afterwards.',
    parameters: z.object({
      summary: z.string(),
      status: z.enum(['completed', 'blocked', 'needs-decision']),
      unresolved: z.array(z.string()),
    }),
    execute: async (_id, params: { summary: string; status: 'completed' | 'blocked' | 'needs-decision'; unresolved: string[] }, signal, _onUpdate, ctx) => {
      const taskId = requireOpen()
      const result = await outcome(() => session!.co.submitResult(params, signal))
      await syncTakeover(ctx)
      refreshUi(ctx)
      return result
    },
  })

  pi.registerTool({
    name: 'fusion_read_evidence',
    label: 'Fusion evidence',
    ...renderer('fusion_read_evidence'),
    loadMode: 'essential',
    description: 'Read owned evidence by id: a check receipt, a change manifest, check output. Follow nextOffset until null to read a long artifact; binary content is base64.',
    parameters: z.object({
      id: z.string(),
      offset: z.number().optional().describe('Text offset in UTF-16 code units; use nextOffset from the previous page'),
      limit: z.number().optional().describe('Page length, 2 to 24000'),
    }),
    execute: (_id, params: { id: string; offset?: number; limit?: number }) => outcome(() => session!.co.readEvidence(requireOpen(), params.id, params.offset, params.limit)),
  })

  pi.registerTool({
    name: 'fusion_read_state',
    label: 'Fusion state',
    ...renderer('fusion_read_state'),
    loadMode: 'essential',
    description: 'Read this task from durable storage, especially after compaction. Follow nextOffset until null to restore constraints before effectful tools.',
    parameters: z.object({ offset: z.number().optional(), limit: z.number().optional() }),
    execute: (_id, params: { offset?: number; limit?: number }) => outcome(() => session!.co.readState(requireOpen(), params.offset, params.limit)),
  })

  pi.registerTool({
    name: 'fusion_finish_direct',
    label: 'Fusion finish direct',
    ...renderer('fusion_finish_direct'),
    loadMode: 'essential',
    description: 'Complete a direct task that changed nothing through Fusion, or a completed read-only exploration. Never use it for an implementation work order.',
    parameters: z.object({}),
    execute: (_id, _params, _signal, _onUpdate, ctx) => outcome(() => session!.co.finishDirect(ctx.cwd)),
  })

  pi.registerTool({
    name: 'bash',
    label: 'Bash (read-only)',
    description: 'Run a shell command. While Fusion is the session model the command runs in a read-only sandbox: inspection works, anything that writes fails.',
    parameters: z.object({
      command: z.string().describe('Shell command to run'),
      timeout: z.number().optional().describe('Seconds before the command is killed; default 120'),
      name: z.string().optional(),
      ready: z.unknown().optional(),
      notify: z.string().optional(),
      pty: z.boolean().optional(),
    }).passthrough(),
    async execute(_toolCallId, params: { command: string; timeout?: number; name?: string; ready?: unknown; notify?: string; pty?: boolean }, signal, _onUpdate, ctx) {
      // A takeover gives the Lead the native shell, as the user's own permissions allow.
      const native = ctx.agent.kind !== 'main' || !isFusionModel(ctx.models.current()) || Boolean(session?.takeover)
      if (native) {
        if (!ctx.invokeTool) throw new Error('The native bash tool is unavailable in this session.')
        return ctx.invokeTool(params, { signal })
      }
      const unsupported = (['name', 'ready', 'notify', 'pty'] as const).filter(key => params[key] !== undefined)
      if (unsupported.length) {
        return {
          content: [{ type: 'text', text: `The Lead shell is a one-shot read-only command; ${unsupported.join(', ')} (background services, readiness probes and PTYs) are not available here.` }],
          isError: true,
          details: { exitCode: 0, killed: false },
        }
      }
      const outcomeResult = await runLeadShell(params.command, ctx.cwd, {
        timeoutMs: params.timeout ? params.timeout * 1000 : LEAD_SHELL_TIMEOUT.defaultMs,
        signal,
      })
      return { content: [{ type: 'text', text: outcomeResult.text }], isError: outcomeResult.isError, details: outcomeResult.details }
    },
  })

  /* ------------------------------------------------------------------ /fusion */

  const modelChoices = (ctx: ExtensionCommandContext) => ctx.models.list()
    .filter(model => !isFusionModel(model))
    .map(model => ({ label: `${model.provider}/${model.id}`, description: model.name }))
    .sort((a, b) => a.label.localeCompare(b.label))

  const pickModel = async (ctx: ExtensionCommandContext, title: string): Promise<string | undefined> => {
    const choices = modelChoices(ctx)
    if (!choices.length) { ctx.ui.notify(bi('没有可选模型。', 'No models are available.'), 'error'); return undefined }
    return ctx.ui.select(title, choices)
  }

  const setupReport = (ctx: ExtensionContext): string => commandSetupReport(resolveRoles(ctx.models, { lead: settings.lead, sidekick: settings.sidekick }))

  /** The `/fusion` keepalive line: the series state from the controller, the ping totals from this session. */
  const keepaliveStatus = (s: Session): KeepaliveStatusInput => {
    const snapshot = keepalive?.snapshot()
    const effective = lead ? s.policy.resolve(lead.provider, lead.id, 'lead', settings.cacheKeepalive?.lead) : undefined
    const totals = lead ? s.policy.stats(lead.provider, lead.id)?.totals : undefined
    const mode = snapshot?.mode ?? effective?.mode ?? 'off'
    return {
      mode,
      state: snapshot?.state ?? (mode === 'off' ? 'off' : 'idle'),
      ...(snapshot?.seconds === undefined ? {} : { seconds: snapshot.seconds }),
      ...(snapshot?.stopReason === undefined ? {} : { reason: snapshot.stopReason }),
      attempts: totals?.pings ?? 0,
      successes: totals?.pingHits ?? 0,
    }
  }

  const statusText = (s: Session): string => {
    const warning = settings.invalid ? commandSettingWarning(settings.invalid) : undefined
    const state = s.co.openTask()
    if (!state) return [warning, bi('当前没有进行中的 Fusion 任务。', 'No Fusion task is open.')].filter(Boolean).join('\n')
    const runtime = s.co.runtime(state.taskId)
    const order = state.currentWorkOrder
    return [
      commandStatusText({
        state, runtime, usage: summarizeUsage(s.store.replayEvents(state.taskId)),
        ...(order ? { steps: { spent: s.co.stepsSpent(order.id), limit: order.policy.maxWorkerSteps } } : {}),
        ...(warning ? { warning } : {}),
        keepalive: keepaliveStatus(s),
        workflow: workflowMode(settings),
      }),
      bi("Sidekick 的实时过程在 Agent Hub（Alt+A）中；/fusion log 列出它最近的工具调用与输出。", "The Sidekick's live transcript is in the Agent Hub (Alt+A); /fusion log lists its recent tool calls and outputs."),
      // omp consults transcript presenters only while its own setting is on; until then the panel above the editor is their place.
      presenterSeen ? undefined
        : uiPrefs(settings).live
          ? bi("步骤现在显示在编辑器上方；要在会话流里显示，请在 omp 设置里打开 extensionRenderers.transcriptPresenters。", "The steps now show above the editor; to show them in the transcript, turn on extensionRenderers.transcriptPresenters in omp's settings.")
          : bi("Sidekick 的步骤现在不显示：/fusion ui 可以打开编辑器上方的步骤面板，或者在 omp 设置里打开 extensionRenderers.transcriptPresenters 让它显示在会话流里。", "The Sidekick's steps are not shown: /fusion ui turns on the step panel above the editor, or omp's setting extensionRenderers.transcriptPresenters shows them in the transcript."),
    ].join('\n')
  }

  const historyText = (s: Session): string => commandHistoryText([...s.co.tasks()].reverse().map(state => ({
    taskId: state.taskId,
    phase: state.phase,
    title: (s.store.readDocument(`task-index:${state.taskId}`)?.value as { title?: string } | undefined)?.title ?? '',
    usage: summarizeUsage(s.store.replayEvents(state.taskId)),
  })))

  const cacheText = (s: Session): string => {
    const state = s.co.openTask() ?? s.co.tasks().at(-1)
    if (!state) return bi('还没有用量记录。', 'No usage recorded yet.')
    return commandCacheText(summarizeUsage(s.store.replayEvents(state.taskId)))
  }

  const recover = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (!session) return
    const state = session.co.openTask()
    if (!state) { ctx.ui.notify(bi('没有需要恢复的任务。', 'No task needs recovery.'), 'info'); return }
    const choice = await ctx.ui.select(bi('Fusion 恢复', 'Fusion recovery'), [
      { label: 'continue', description: bi('核对后继续当前任务', 'Continue the current task after inspecting it') },
      { label: 'unblock', description: bi('解除额度或恢复闸门', 'Clear the quota or recovery gate') },
      { label: 'sidekick', description: bi('更换 Sidekick 模型', 'Switch the Sidekick model') },
      { label: 'lead', description: bi('更换 Lead 模型', 'Switch the Lead model') },
      { label: 'schedule', description: bi('定时继续（分钟）', 'Schedule a continuation (minutes)') },
      { label: 'cancel', description: bi('取消', 'Cancel') },
    ])
    if (!choice || choice === 'cancel') return
    if (choice === 'sidekick' || choice === 'lead') {
      const model = await pickModel(ctx, choice === 'sidekick' ? bi('选择 Sidekick 模型', 'Select the Sidekick model') : bi('选择 Lead 模型', 'Select the Lead model'))
      if (!model) return
      settings = { ...settings, [choice]: model }
      saveSettings(getAgentDir(), settings)
      resolveRolesNow(ctx)
      if (choice === 'lead') await sync(ctx)
      ctx.ui.notify(setupReport(ctx), 'info')
      return
    }
    if (choice === 'schedule') {
      const minutes = Number(await ctx.ui.input(bi('多少分钟后继续？', 'Continue after how many minutes?'), '10'))
      if (!Number.isFinite(minutes) || minutes <= 0) return
      ctx.ui.notify(bi(`${minutes} 分钟后继续；到点之前不会自动请求。`, `Continuing in ${minutes} minutes; nothing is requested before then.`), 'info')
      ctx.setTimeout(() => { void pi.sendUserMessage('Fusion: the scheduled continuation is due. Continue the current task from its recorded state; if a role is still unavailable, explain and wait.') }, minutes * 60_000)
      return
    }
    const note = await ctx.ui.input(bi('记录你核对了什么（Sidekick 的改动、残留的命令、额度是否恢复）', 'Record what you inspected (the Sidekick\'s changes, leftover commands, whether quota is back)'), bi('已核对', 'inspected'))
    if (note === undefined) return
    try {
      const result = session.co.recover({ kind: 'continue', note })
      ctx.ui.notify(result, 'info')
      await syncTakeover(ctx)
      refreshUi(ctx)
      await pi.sendUserMessage('Fusion: the task gate was cleared through /fusion recover. Continue the current task from its recorded state.')
    } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error') }
  }

  /** `/fusion ui`: each of the two displays on or off; the choice is saved next to the model roles. */
  const uiSettings = async (ctx: ExtensionCommandContext): Promise<void> => {
    const prefs = uiPrefs(settings)
    const pick = async (title: string): Promise<boolean | undefined> => {
      const choice = await ctx.ui.select(title, [
        { label: 'on', description: bi('显示', 'Show') },
        { label: 'off', description: bi('隐藏', 'Hide') },
      ])
      return choice === 'on' ? true : choice === 'off' ? false : undefined
    }
    const statusBar = await pick(bi(`状态栏一行（现在是${prefs.statusBar ? '显示' : '隐藏'}）`, `Status-bar line (now ${prefs.statusBar ? 'shown' : 'hidden'})`))
    if (statusBar === undefined) return
    const widget = await pick(bi(`编辑器上方的面板（现在是${prefs.widget ? '显示' : '隐藏'}）`, `Panel above the editor (now ${prefs.widget ? 'shown' : 'hidden'})`))
    if (widget === undefined) return
    const live = await pick(bi(`Sidekick 运行时编辑器上方的步骤面板（现在是${prefs.live ? '显示' : '隐藏'}）`, `Step panel above the editor while the Sidekick runs (now ${prefs.live ? 'shown' : 'hidden'})`))
    if (live === undefined) return
    settings = { ...settings, ui: { statusBar, widget, live } }
    saveSettings(getAgentDir(), settings)
    refreshUi(ctx)
    ctx.ui.notify(bi(`状态栏${statusBar ? '显示' : '隐藏'}，面板${widget ? '显示' : '隐藏'}。`, `Status bar ${statusBar ? 'shown' : 'hidden'}, panel ${widget ? 'shown' : 'hidden'}.`), 'info')
  }

  /** `/fusion keepalive`: every route with evidence or a setting, then its mode and interval (saved in fusion.json). */
  const keepaliveSettings = async (ctx: ExtensionCommandContext): Promise<void> => {
    const s = session, model = lead
    if (!s || !model) { ctx.ui.notify(bi('Fusion 没有可用的 Lead 模型。', 'Fusion has no Lead model.'), 'error'); return }
    const configured = { provider: model.provider, model: model.id }
    const view = () => cacheView(s.policy, { lead: configured }, { lead: settings.cacheKeepalive?.lead })
    const rows = view()
    const picked = await ctx.ui.select(bi('缓存保活：选择模型线路', 'Cache keepalive: select a model route'),
      rows.map(row => ({ label: `${row.provider}/${row.model}`, description: keepaliveRouteText(row) })))
    if (!picked) return
    const row = rows.find(item => `${item.provider}/${item.model}` === picked)
    if (!row) return
    ctx.ui.notify(keepaliveRouteText(row), 'info')
    const action = await ctx.ui.select(bi(`缓存保活设置：${picked}`, `Cache keepalive: ${picked}`), [
      { label: 'auto', description: bi('看到缓存命中后才保活', 'Arm after an observed cache read') },
      { label: 'on', description: bi('总是保活', 'Always keep warm') },
      { label: 'off', description: bi('关闭', 'Off') },
      { label: 'interval', description: bi('设置间隔（60–3540 秒）', 'Set the interval (60–3540 s)') },
      { label: 'reset', description: bi('恢复默认', 'Reset to defaults') },
    ])
    if (!action) return
    try {
      if (action === 'interval') {
        const answer = await ctx.ui.input(bi('保活间隔（秒，60–3540）', 'Keepalive interval (seconds, 60–3540)'), String(row.intervalSeconds))
        if (answer === undefined) return
        s.policy.save(row.provider, row.model, { ...row.setting, intervalSeconds: Number(answer) })
      } else if (action === 'reset') {
        s.policy.save(row.provider, row.model, null)
      } else if (action === 'auto' || action === 'on' || action === 'off') {
        s.policy.save(row.provider, row.model, { ...row.setting, mode: action })
      }
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error')
      return
    }
    // The next real request re-arms with the new choice; the old schedule is already wrong.
    keepalive?.stop('settings-changed')
    refreshUi(ctx)
    const updated = view().find(item => item.provider === row.provider && item.model === row.model)
    if (updated) ctx.ui.notify(keepaliveRouteText(updated), 'info')
  }

  pi.registerCommand('fusion', {
    description: bi('Fusion：Lead 规划审查，Sidekick 写代码。状态、模型、模式与设置', 'Fusion: a Lead plans and reviews, a Sidekick writes. Status, models, workflow and settings'),
    // Shaped as omp's own subcommands: the description, the ghost text, and the live value on the right.
    getArgumentCompletions: prefix => subcommandCompletions(prefix, session ? {
      mode: workflowMode(settings),
      keepalive: keepaliveStatus(session).mode,
    } : {}),
    handler: async (args, ctx) => {
      if (!session) { ctx.ui.notify(bi('Fusion 尚未初始化。', 'Fusion is not initialised yet.'), 'error'); return }
      const sub = args.trim().split(/\s+/)[0] ?? ''
      if (sub === 'setup') {
        const leadModel = await pickModel(ctx, bi('选择 Lead 模型', 'Select the Lead model'))
        if (!leadModel) return
        const sidekickModel = await pickModel(ctx, bi('选择 Sidekick 模型', 'Select the Sidekick model'))
        if (!sidekickModel) return
        settings = { ...settings, lead: leadModel, sidekick: sidekickModel }
        saveSettings(getAgentDir(), settings)
        resolveRolesNow(ctx)
        await sync(ctx)
        ctx.ui.notify(setupReport(ctx), 'info')
        return
      }
      if (sub === 'mode') {
        const next = await ctx.ui.select(bi('Fusion 工作模式', 'Fusion workflow'), [
          { label: 'direct', description: bi('Devin 风格：Lead 可直接 task 派活；简报由 Lead 自己写。', 'Devin-shaped: the Lead calls task directly and writes its own brief.') },
          { label: 'strict', description: bi('冻结工作单：消息建任务；先冻结，再原样传令牌；逐条要求判定。', 'Frozen work orders: messages create tasks; freeze first, pass the token unchanged, review every requirement.') },
        ])
        if (!next) return
        settings = { ...settings, workflow: next as 'direct' | 'strict' }
        saveSettings(getAgentDir(), settings)
        ctx.ui.notify(bi(`工作模式：${next === 'strict' ? '严格' : '直接'}`, `Workflow: ${next}`), 'info')
        return
      }
      if (sub === 'recover') { await recover(ctx); return }
      if (sub === 'history') { ctx.ui.notify(historyText(session), 'info'); return }
      if (sub === 'cache') { ctx.ui.notify(cacheText(session), 'info'); return }
      if (sub === 'keepalive') { await keepaliveSettings(ctx); return }
      if (sub === 'ui') { await uiSettings(ctx); return }
      if (sub === 'log') {
        const order = session.co.openTask()?.currentWorkOrder
        if (!order) { ctx.ui.notify(bi('当前没有进行中的 Fusion 工作单。', 'No Fusion work order is open.'), 'info'); return }
        const asked = Number.parseInt(args.trim().split(/\s+/)[1] ?? '', 10)
        const entries = readActivity(session.dir, order.id, Number.isFinite(asked) && asked > 0 ? asked : 20)
        ctx.ui.notify(entries.length ? renderActivity(entries) : bi('当前工作单还没有记录任何工具调用。', 'This work order has no recorded tool calls yet.'), 'info')
        return
      }
      ctx.ui.notify([
        // A name the table does not know is a typo, not a request for the status.
        ...(sub && !SUBCOMMANDS.some(item => item.name === sub) ? [bi(`没有 /fusion ${sub} 这个子命令。`, `There is no /fusion ${sub}.`)] : []),
        statusText(session),
        '',
        commandHelpText(),
      ].join('\n'), 'info')
    },
  })

}
