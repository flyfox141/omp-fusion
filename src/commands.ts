import type { Api, Model } from '@oh-my-pi/pi-ai'
import type { RoleModels } from './activation.js'
import type { RuntimeRecord } from './coordinator.js'
import type { TaskState } from './core/task/state.js'
import { bi, type InvalidSetting } from './settings.js'
import { formatTokens, formatUsd } from './usage.js'
import type { RoleUsage, UsageSummary } from './usage.js'
import { phaseLabel } from './ui.js'

/** What `/fusion` shows about the keepalive; the controller fills it in. */
export interface KeepaliveStatusInput {
  mode: 'auto' | 'on' | 'off'
  state: 'off' | 'idle' | 'scheduled' | 'inflight' | 'stopped'
  seconds?: number
  reason?: string
  attempts?: number
  successes?: number
}

/** One line: off, scheduled, inflight, idle, or stopped with the reason, plus the session's ping record. */
export function keepaliveLine(input: KeepaliveStatusInput): string {
  const label = bi('缓存保活', 'Cache keepalive')
  const stats = (input.attempts ?? 0) > 0
    ? ` · ${bi(`${input.attempts} 次保活，${input.successes ?? 0} 次命中`, `${input.attempts} pings, ${input.successes ?? 0} hits`)}`
    : ''
  if (input.mode === 'off') return `${label}: off${stats}`
  if (input.state === 'scheduled' || input.state === 'inflight') {
    return `${label}: ${bi(`已排定，${input.seconds ?? 0} 秒后`, `scheduled in ${input.seconds ?? 0}s`)}${stats}`
  }
  if (input.state === 'stopped') return `${label}: ${bi(`已停止：${input.reason ?? '?'}`, `stopped: ${input.reason ?? '?'}`)}${stats}`
  return `${label}: ${bi('待命', 'idle')}${stats}`
}

/** A route's cache view, structurally the subset of `cacheView` rows the dialog renders. */
export interface KeepaliveRouteView {
  provider: string
  model: string
  role?: string
  mode: 'auto' | 'on' | 'off'
  intervalSeconds: number
  modeSource: string
  intervalSource: string
  defaults: {
    mode: 'auto' | 'on' | 'off'
    intervalSeconds: number
    source: string
    family?: { label: string; lifetime: { zh: string; en: string }; discount: string }
    route?: { label: string; reason: { zh: string; en: string } }
  }
  totals: { waits: number; waitHits: number; pings: number; pingHits: number; pingTokens: number } | null
  learnedIntervalSeconds: number | null
  suggestion: number | null
}

function sourceLabel(source: string): string {
  switch (source) {
    case 'user': return bi('用户设置', 'user')
    case 'pair': return bi('角色设置', 'role choice')
    case 'role': return bi('角色默认', 'role default')
    case 'route': return bi('线路默认', 'route default')
    case 'family': return bi('厂商默认', 'vendor default')
    case 'learned': return bi('自动学习', 'learned')
    default: return bi('通用默认', 'generic default')
  }
}

/** The settings dialog's row: effective values with their source, the vendor default and what was observed. */
export function keepaliveRouteText(row: KeepaliveRouteView): string {
  const head = `${row.provider}/${row.model}${row.role ? ` · ${bi(row.role === 'lead' ? 'Lead' : 'Sidekick', row.role === 'lead' ? 'Lead' : 'Sidekick')}` : ''}`
  const effective = `${row.mode} (${sourceLabel(row.modeSource)}) · ${row.intervalSeconds}s (${sourceLabel(row.intervalSource)})`
  const family = row.defaults.family
  const vendor = family
    ? `${family.label} · ${bi(family.lifetime.zh, family.lifetime.en)} · ${bi('缓存价', 'cached input')} ${family.discount}`
    : `${row.defaults.mode} · ${row.defaults.intervalSeconds}s (${sourceLabel(row.defaults.source)})`
  const route = row.defaults.route ? ` · ${row.defaults.route.label}: ${bi(row.defaults.route.reason.zh, row.defaults.route.reason.en)}` : ''
  const totals = row.totals
  const stats = totals
    ? `${bi(`等待 ${totals.waits} 次，命中 ${totals.waitHits} 次`, `waits ${totals.waits}, hits ${totals.waitHits}`)} · ${bi(
      `保活 ${totals.pings} 次，命中 ${totals.pingHits} 次，${formatTokens(totals.pingTokens)} 输入`, `pings ${totals.pings}, hits ${totals.pingHits}, ${formatTokens(totals.pingTokens)} in`)}`
    : bi('还没有观测记录', 'no observations yet')
  const learned = row.learnedIntervalSeconds === null ? '' : ` · ${bi('学习间隔', 'learned')} ${row.learnedIntervalSeconds}s`
  const suggestion = row.suggestion === null ? '' : ` · ${bi('建议间隔', 'suggested')} ${row.suggestion}s`
  return `${head}\n  ${bi('生效', 'effective')}: ${effective}\n  ${bi('默认', 'default')}: ${vendor}${route}\n  ${bi('统计', 'stats')}: ${stats}${learned}${suggestion}`
}

/** A refused fusion.json value, named with its file so the user can fix it. */
export function settingWarning(input: InvalidSetting): string {
  return bi(`⚠ ${input.file} 里的 ${input.key} 无效，已改用默认值；修正该键后此提示消失。`,
    `⚠ Invalid ${input.key} in ${input.file}; using defaults until the key is fixed.`)
}

export interface StatusInput {
  state: TaskState
  runtime?: RuntimeRecord
  usage: UsageSummary
  steps?: { spent: number; limit: number }
  keepalive?: KeepaliveStatusInput
  /** The workflow mode to name under the phase, when the caller knows it. */
  workflow?: 'direct' | 'strict'
  /** A loadSettings refusal to show above everything else. */
  warning?: string
}

/** What `/fusion` prints: the task, its frozen scope and what it has cost. */
export function statusText(input: StatusInput): string {
  const { state, runtime, usage, steps, keepalive } = input
  const order = state.currentWorkOrder
  return [
    ...(input.warning ? [input.warning] : []),
    `${bi('阶段', 'Phase')}: ${phaseLabel(state.phase)}${runtime?.takeover ? bi('（Lead 接手中）', ' (Lead takeover)') : ''}`,
    ...(input.workflow ? [`${bi('模式', 'Mode')}: ${input.workflow === 'strict' ? bi('严格（冻结工作单）', 'strict (frozen work orders)') : bi('直接', 'direct')}`] : []),
    ...(order ? [
      `${bi('工作单', 'Work order')}: ${order.id} (${order.mode ?? 'implement'}, ${bi('修订', 'revision')} ${order.revision})`,
      `${bi('可改路径', 'Allowed paths')}: ${JSON.stringify(order.allowedPaths)}`,
      `${bi('限制', 'confinement')}: ${runtime?.confine === false ? 'off' : 'on'}`,
      `${bi('验收命令', 'Acceptance')}: ${JSON.stringify(runtime?.checks.map(check => check.definition.command) ?? [])}`,
    ] : []),
    `${bi('返工轮次', 'Rework rounds')}: ${runtime?.reworkRounds ?? 0}`,
    ...(steps ? [`${bi('Sidekick 步数', 'Sidekick steps')}: ${steps.spent}/${steps.limit}`] : []),
    `${bi('最近结果', 'Last result')}: ${runtime?.validation?.status ?? '-'}`,
    `${bi('验证等级', 'Verification')}: ${state.verification}`,
    `Lead: ${money(usage.lead)} · Sidekick: ${money(usage.sidekick)} · ${bi('合计', 'total')}: ${money(usage.total)}`,
    ...(keepalive ? [keepaliveLine(keepalive)] : []),
  ].join('\n')
}

export interface HistoryRow {
  taskId: string
  phase: string
  title: string
  usage: UsageSummary
}

/** Tasks of this session, newest first. */
export function historyText(rows: readonly HistoryRow[]): string {
  if (!rows.length) return bi('本会话还没有 Fusion 任务。', 'This session has no Fusion tasks yet.')
  return rows
    .map(row => `${row.taskId.replace(/^fusion-/, '').slice(0, 8)}  ${phaseLabel(row.phase).padEnd(14)} ${money(row.usage.total).padEnd(9)} ${row.title}`)
    .join('\n')
}

/** Cache reads per role: what keepalive and the prompts' stable prefix bought. */
export function cacheText(usage: UsageSummary): string {
  const row = (label: string, role: RoleUsage) =>
    `${label.padEnd(9)} ${bi('请求', 'requests')} ${String(role.requests).padEnd(4)} in ${formatTokens(role.input).padEnd(6)} out ${formatTokens(role.output).padEnd(6)} ${bi('缓存读取', 'cache read')} ${formatTokens(role.cacheRead).padEnd(6)} ${money(role)}`
  return [row('Lead', usage.lead), row('Sidekick', usage.sidekick), row(bi('合计', 'Total'), usage.total)].join('\n')
}

/** The config.yml snippet the chosen roles need, plus warnings for unresolved roles and a small price gap. */
export function setupReport(roles: RoleModels): string {
  // Print the model that resolved, so the snippet is pasteable even when a fallback role produced it.
  const selector = (spec: string, model: Model<Api> | undefined): string => (model ? `${model.provider}/${model.id}` : spec)
  const lines = ['modelRoles:', `  lead: ${selector(roles.leadSpec, roles.lead)}`, `  sidekick: ${selector(roles.sidekickSpec, roles.sidekick)}`]
  const ratio = roles.lead && roles.sidekick
    ? (roles.lead.cost.input + roles.lead.cost.output) / Math.max(1e-9, roles.sidekick.cost.input + roles.sidekick.cost.output)
    : undefined
  const describe = (model: Model<Api> | undefined): string =>
    model ? `${model.provider}/${model.id} ($${model.cost.input} in / $${model.cost.output} out per M tokens)` : bi('无法解析', 'unresolved')
  return [
    bi('把下面几行加进 ~/.omp/agent/config.yml（已有的 modelRoles 合并进去）：', 'Add these lines to ~/.omp/agent/config.yml (merge into an existing modelRoles):'),
    ...lines.map(line => `  ${line}`),
    '',
    `Lead: ${describe(roles.lead)}`,
    `Sidekick: ${describe(roles.sidekick)}`,
    ...(!roles.lead ? [bi('⚠ Lead 无法解析：Fusion 无法回答。', '⚠ The Lead does not resolve: Fusion cannot answer.')] : []),
    ...(!roles.sidekick ? [bi('⚠ Sidekick 无法解析：可以回答问题，不能委派。', '⚠ The Sidekick does not resolve: questions work, delegation does not.')] : []),
    bi('未设置时的顺序：lead → modelRoles.task，sidekick → modelRoles.smol。',
      'Fallback order: lead → modelRoles.task, sidekick → modelRoles.smol.'),
    ...(ratio !== undefined && ratio < 5 ? [bi(`⚠ Sidekick 的单价是 Lead 的 1/${ratio.toFixed(1)}，不到 5 倍：省钱效果有限。`, `⚠ The Sidekick is only ${ratio.toFixed(1)}× cheaper than the Lead (under 5×): the saving is small.`)] : []),
  ].join('\n')
}

const money = (role: RoleUsage): string => (role.usd === null ? bi('费用未知', 'cost unknown') : formatUsd(role.usd))

/** omp's palette item shape; the package keeps it internal, so only the fields /fusion needs are declared here. */
interface AutocompleteItem {
  value: string
  label: string
  description?: string
  hint?: string
  state?: string
}

export interface Subcommand {
  name: string
  description: string
  /** Usage shown as dim ghost text after the name, e.g. "[N]". */
  usage?: string
}

/** `/fusion`'s subcommands: the one list behind the palette, the ghost text and the footer of a bare `/fusion`. */
export const SUBCOMMANDS: readonly Subcommand[] = [
  { name: 'status', description: bi('当前任务、工作模式、步骤与用量', 'The open task, the workflow, steps and usage') },
  { name: 'setup', description: bi('选择 Lead 与 Sidekick 的模型', 'Choose the Lead and Sidekick models') },
  { name: 'mode', description: bi('切换工作模式：direct 或 strict', 'Switch the workflow: direct or strict') },
  { name: 'keepalive', description: bi('按模型线路设置缓存保活：模式与间隔', 'Cache keepalive per model route: mode and interval') },
  { name: 'ui', description: bi('状态栏一行、编辑器上方的面板与步骤面板', 'The status-bar line, the panel above the editor and the step panel') },
  { name: 'recover', description: bi('继续、解除闸门、更换模型或定时继续', 'Continue, clear the gate, switch a model or schedule a continuation') },
  { name: 'history', description: bi('本会话的任务：阶段、费用与标题', 'This session\'s tasks: phase, cost and title') },
  { name: 'cache', description: bi('当前或上一个任务的缓存用量', 'Cache usage of the current or the last task') },
  { name: 'log', description: bi('Sidekick 最近的工具调用与输出', 'The Sidekick\'s recent tool calls and outputs'), usage: '[N]' },
]

/**
 * Palette items, shaped as omp's own subcommands: the description, the remaining name with its usage as
 * ghost text, and the live value on the right. Nothing once the cursor is past the subcommand.
 */
export function subcommandCompletions(prefix: string, state: Readonly<Record<string, string | undefined>> = {}): AutocompleteItem[] | null {
  if (prefix.includes(' ')) return null
  const lower = prefix.toLowerCase()
  const matches = SUBCOMMANDS
    .filter(item => item.name.startsWith(lower))
    .map(item => ({
      value: `${item.name} `,
      label: item.name,
      description: item.description,
      hint: item.name.slice(lower.length) + (item.usage ? ` ${item.usage}` : ''),
      state: state[item.name],
    }))
  return matches.length > 0 ? matches : null
}

/** The footer of a bare `/fusion`: every subcommand with its description. */
export function helpText(): string {
  return [bi('子命令（/fusion <名称>）：', 'Subcommands (/fusion <name>):'), ...SUBCOMMANDS.map(item => `  ${item.name.padEnd(11)} ${item.description}`)].join('\n')
}
