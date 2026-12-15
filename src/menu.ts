import { bi } from './preferences.js'
type Command = readonly [name: string, zh: string, en: string]
function makeCompletions(commands: readonly Command[], prefix: string, state: Record<string, string>) {
  if (/\s/.test(prefix)) return null
  const matches = commands
    .filter(([name]) => name.startsWith(prefix.toLowerCase()))
    .map(([name, zh, en]) => ({
      value: name + ' ',
      label: name,
      description: bi(zh, en),
      hint: name.slice(prefix.length),
      state: state[name],
    }))
  return matches.length ? matches : null
}
function makeHelp(commands: readonly Command[], zh: string, en: string) {
  return [bi(zh, en), ...commands.map(([name, zh, en]) => '  ' + name.padEnd(11) + bi(zh, en))].join('\n')
}
const commands = [
  ['status', '查看当前模型、助手身份与保活状态', 'Current models, partner and keepalive'],
  ['setup', '设置 OMP 的 lead 与 sidekick 角色', 'Set the OMP lead and sidekick roles'],
  ['sidekick', '保留当前 Lead，只选择 Sidekick', 'Keep the current Lead and save a new Sidekick'],
  ['thinking', 'GLM 助手思考模式（当前会话）', 'GLM Sidekick thinking for this session'],
  ['recovery', '助手乱码自动恢复（当前分支）', 'Automatic Sidekick recovery for this branch'],
  ['restart', '下次派发使用全新助手', 'Start fresh on the next Sidekick dispatch'],
  ['keepalive', '设置当前模型的缓存保活与间隔', 'Cache keepalive and interval'],
  ['ui', '设置状态栏和实时步骤面板', 'Status bar and live Sidekick panel'],
  ['language', '切换界面语言', 'Interface language'],
  ['usage', '按模型和来源查看本会话费用', 'Session costs by model and source'],
  ['cache', '当前分支缓存与保活统计', 'Branch cache and keepalive statistics'],
  ['history', '当前分支助手及最近回复', 'Branch partners and latest replies'],
  ['log', '最近的助手工具调用与耗时 [N]', 'Recent Sidekick tool calls and timings [N]'],
  ['off', '切回 Lead 模型', 'Switch back to the Lead model'],
  ['forget', '清除全局配对，回退到 task / smol', 'Clear global roles and fall back to task / smol'],
] as const
export function completions(prefix: string, state: Record<string, string>) {
  return makeCompletions(commands, prefix, state)
}
export function help() {
  return makeHelp(commands, '子命令（/fusion <名称>）', 'Commands (/fusion <name>)')
}
export const visibility = (shown: boolean) => (shown ? bi('显示', 'shown') : bi('隐藏', 'hidden'))
