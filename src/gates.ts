import { realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { LEAD_TOOLS, TAKEOVER_TOOLS } from './activation.js'
import { AUTO_LOADED_PATHS, protectedDirectories, shellQuote } from './host/confinement.js'
import { normalizeRelativePath, pathAllowed, workspacePath, workspaceRelative } from './host/workspace.js'

export interface ToolCall {
  toolName: string
  input: Record<string, unknown>
}

export interface GateDecision {
  block?: true
  reason?: string
  input?: Record<string, unknown>
}

export interface PendingDispatch {
  brief: string
  agent: string
  name: string
  /** Short text the Lead passes as the task; the brief is substituted here, so the Lead never repeats it. */
  token: string
}

export interface LeadGateContext {
  root: string
  /** Host-unlocked takeover: the Lead may write inside allowedPaths. */
  takeover: boolean
  allowedPaths: readonly string[]
  /** The Sidekick a frozen rework is addressed to, the token the Lead passes as content, and the text actually sent. */
  frozenRework?: { agentId: string; text: string; token: string }
  pendingDispatch?: PendingDispatch
  /** Strict workflow: direct task calls are refused until a frozen dispatch exists. */
  strict: boolean
  /** A Sidekick round is running or being started, its checks included. */
  roundInFlight?: boolean
  /**
   * An open confined work order with a declared scope: the Lead may write and edit inside
   * `allowedPaths` for a trivially small or correctness-critical change. Same rule as the Sidekick.
   */
  editScope?: SidekickGateContext
  /**
   * Command words the host may run as its own tools inside a `bash` line instead of the
   * read-only sandbox: every tool name the Lead does not hold, plus the host's special commands.
   */
  foreignCommands: readonly string[]
}

export interface SidekickGateContext {
  root: string
  allowedPaths: readonly string[]
  /** The Sidekick session's own working directory, when it may differ from the root. */
  cwd?: string
}

const READ_ONLY = 'FUSION_LEAD_READ_ONLY: execution belongs to the Sidekick. Use fusion_delegate for workspace changes or fusion_explore for investigation; the Lead writes files only inside a declared scope of an open confined work order.'
const WAIT_FOR_SIDEKICK = 'A Sidekick round is in flight: wait for it with fusion_wait, not the wait tool. fusion_wait yields to the user while it waits and returns the report with the acceptance results; the wait tool is for jobs that are not the Sidekick.'

const HASHLINE_HEADER = /^\[([^\]\n]+)#[0-9A-Fa-f]{4}\]\s*$/
/** The other edit dialect: every `@@:open <path>` line starts the operations on that file. */
const OPEN_HEADER = /^@@:open\s+(.+?)\s*$/
const HASHLINE_MOVE = /^\s*MV\s+("([^"]+)"|'([^']+)'|(\S+))\s*$/
const PATCH_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/
const AGENT_URI = /^agent:\/\/([^/\s]+)\/?$/
const SPECIAL_COMMANDS = ['resolve', 'reject', 'propose', 'report_issue']
const WRAPPERS: Record<string, true> = { env: true, exec: true, time: true, nohup: true, command: true, nice: true }
/** Wrapper options that take a separate value (`env -u NAME`, `nice -n 5`); the value is not the command. */
const WRAPPER_VALUE_OPTIONS: Record<string, readonly string[]> = {
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'], nice: ['-n', '--adjustment'], time: ['-f', '--format', '-o', '--output'],
}

/**
 * The command word of every simple command in a shell line. Quoted text is an argument
 * (`echo "a;b"` is one command), a leading `NAME=value` assignment is skipped, and a
 * wrapper (`env`, `nohup`, …) hands the position to the word after its options.
 */
export function commandWords(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  const flush = () => { segments.push(current); current = '' }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote) {
      if (char === quote) quote = undefined
      current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue }
    const pair = command.slice(index, index + 2)
    if (pair === '&&' || pair === '||') { flush(); index++; continue }
    if (char === ';' || char === '|' || char === '\n') { flush(); continue }
    current += char
  }
  flush()
  const words: string[] = []
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean)
    let index = 0
    let wrapper: string | undefined
    while (index < tokens.length) {
      const token = tokens[index]!
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) index++
      else if (WRAPPERS[token]) { wrapper = token; index++ }
      else if (wrapper && token.startsWith('-')) index += WRAPPER_VALUE_OPTIONS[wrapper]?.includes(token) ? 2 : 1
      else break
    }
    const word = tokens[index]
    if (word) words.push(word)
  }
  return words
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/**
 * Every filesystem path a file tool call targets. The host's derived `path`/`paths`
 * fields win; otherwise the payload is parsed for the shapes the edit tool accepts.
 * An empty result means the target could not be established.
 */
export function targetPaths(toolName: string, input: Record<string, unknown>): string[] {
  const derived = [...strings(input.paths), ...(typeof input.path === 'string' ? [input.path] : [])]
  if (derived.length) return [...new Set(derived)]
  if (toolName !== 'edit' && toolName !== 'ast_edit') return []
  const text = typeof input.input === 'string' ? input.input : ''
  const found: string[] = []
  // One pass over the lines keeps the payload's own order: a header, then its MV destination.
  for (const line of text.split('\n')) {
    const header = HASHLINE_HEADER.exec(line) ?? PATCH_HEADER.exec(line) ?? OPEN_HEADER.exec(line)
    if (header) { found.push(header[1]!.replace(/^["'](.*)["']$/, '$1')); continue }
    const move = HASHLINE_MOVE.exec(line)
    if (move) found.push(move[2] ?? move[3] ?? move[4]!)
  }
  return [...new Set(found)]
}

function workspaceTarget(root: string, target: string): string | undefined {
  let real = target
  try { real = realpathSync(target) } catch { /* a file about to be created has no real path yet */ }
  const relative = workspaceRelative(root, real) ?? workspaceRelative(root, target)
  if (relative === undefined) return undefined
  return normalizeRelativePath(relative) ?? undefined
}

function refusePaths(root: string, allowedPaths: readonly string[], toolName: string, input: Record<string, unknown>): string | undefined {
  const targets = targetPaths(toolName, input)
  // The auto-loaded configuration is protected even inside the scope, as Devin's sandbox does:
  // the shell mask alone would not stop the file tools.
  const protectedTargets = targets.filter(target => {
    const relative = workspaceTarget(root, target)
    return relative !== undefined && AUTO_LOADED_PATHS.some(name => relative === name || relative.startsWith(`${name}/`))
  })
  if (protectedTargets.length) {
    return `These paths are auto-loaded by a shell, an editor or git and stay read-only in Fusion: ${JSON.stringify(protectedTargets)}.`
  }
  if (!targets.length) {
    return `Fusion cannot establish which file this ${toolName} call targets, so it is refused. Use write with an explicit path, or an edit whose first line is a [path#TAG] header.`
  }
  const outside = targets.filter(target => {
    const relative = workspaceTarget(root, target)
    return relative === undefined || !pathAllowed(relative, allowedPaths)
  })
  if (!outside.length) return undefined
  return `Path is outside the frozen allowedPaths: ${JSON.stringify(outside)}. Allowed: ${JSON.stringify(allowedPaths)}.`
}

/**
 * Rewrite a `task` call into the frozen Sidekick dispatch. Only the token fusion_delegate
 * returned is accepted as the task text: the Lead must not paraphrase the frozen brief.
 */
export function rewriteDispatch(input: Record<string, unknown>, dispatch: PendingDispatch): GateDecision | undefined {
  if (input.isolated === true) return { block: true, reason: 'The Sidekick runs in the shared workspace; an isolated worktree would hide its changes from the acceptance audit.' }
  const batch = Array.isArray(input.tasks)
  const items = (batch ? input.tasks as Record<string, unknown>[] : [input]).filter(item => item && typeof item === 'object')
  if (items.length !== 1) return { block: true, reason: 'Dispatch exactly one Sidekick: one task item per fusion_delegate.' }
  const [item] = items
  if (item.task !== dispatch.token) {
    return { block: true, reason: `Pass the task arguments fusion_delegate returned unchanged: task must be the token ${JSON.stringify(dispatch.token)}. Fusion substitutes the frozen Sidekick brief for it.` }
  }
  const spawn: Record<string, unknown> = { agent: dispatch.agent, name: dispatch.name, task: dispatch.brief, schemaMode: 'strict' }
  if (typeof item.solutionSpace === 'string') spawn.solutionSpace = item.solutionSpace
  // The batch shape requires a shared context; the frozen brief is that context.
  if (!batch) return { input: spawn }
  const context = typeof input.context === 'string' && input.context.trim() ? input.context : `Fusion work order ${dispatch.token}: the Sidekick completes the frozen brief.`
  return { input: { context, tasks: [spawn] } }
}

export function decideLeadToolCall(call: ToolCall, ctx: LeadGateContext): GateDecision | undefined {
  const { toolName, input } = call
  const allowed = new Set<string>([...LEAD_TOOLS, ...(ctx.takeover ? TAKEOVER_TOOLS : []), ...(ctx.editScope ? ['edit'] : [])])
  if (!allowed.has(toolName)) return { block: true, reason: READ_ONLY }

  if (toolName === 'task') {
    // Devin-shaped dispatch: the Lead may call `task` directly with its own brief. A frozen
    // dispatch is only an optional convenience: its token is replaced by the frozen brief.
    if (!ctx.pendingDispatch) {
      if (ctx.strict) {
        return { block: true, reason: 'Freeze the work first: call fusion_delegate for code changes or fusion_explore for investigation, then call task with the returned arguments unchanged.' }
      }
      const items = Array.isArray(input.tasks) ? input.tasks as Record<string, unknown>[] : [input]
      const item = items[0]
      const agent = item && typeof item.agent === 'string' ? item.agent : ''
      if (agent !== 'fusion-sidekick' && agent !== 'fusion-explorer') {
        return { block: true, reason: 'Fusion delegates only to fusion-sidekick or fusion-explorer.' }
      }
      return undefined
    }
    return rewriteDispatch(input, ctx.pendingDispatch)
  }

  // omp's own wait keeps the turn to itself, without yielding to the user, and its row shows none of the steps.
  if (toolName === 'wait' && ctx.roundInFlight) return { block: true, reason: WAIT_FOR_SIDEKICK }

  if (toolName === 'bash' && typeof input.command === 'string') {
    // The host hands a line made only of tool commands back to the native bash, which would
    // run outside the read-only sandbox; refuse such lines rather than trust the hand-off.
    const foreign = new Set([...ctx.foreignCommands, ...SPECIAL_COMMANDS])
    const hit = commandWords(input.command).filter(word => foreign.has(word))
    if (hit.length) {
      return { block: true, reason: `This bash line invokes ${hit.join(', ')}, which the host runs as its own tool outside the Lead's read-only sandbox. Use the matching top-level tool if you have it; otherwise it is not available to the Lead.` }
    }
    return undefined
  }

  if (toolName === 'write') {
    const target = typeof input.path === 'string' ? input.path : ''
    const agent = AGENT_URI.exec(target)
    if (agent) {
      const frozen = ctx.frozenRework
      if (!frozen || frozen.agentId !== agent[1]) {
        return { block: true, reason: 'write to an agent is only allowed for the bound Sidekick after fusion_rework; call fusion_rework first.' }
      }
      if (input.content !== frozen.token && input.content !== frozen.text) {
        return { block: true, reason: 'The rework text is frozen: send exactly the content fusion_rework returned, unchanged.' }
      }
      // The Lead passes a short token; the frozen feedback is what the Sidekick receives.
      return { input: { ...input, content: frozen.text } }
    }
    if (ctx.editScope) {
      // The Lead writes under the Sidekick's own path gate: same root, same allowedPaths, same message.
      const decision = decideSidekickToolCall(call, ctx.editScope)
      if (decision?.block) return decision
      return decision?.input ? { input: decision.input } : undefined
    }
    if (!ctx.takeover) return { block: true, reason: READ_ONLY }
    const refusal = refusePaths(ctx.root, ctx.allowedPaths, toolName, input)
    return refusal ? { block: true, reason: refusal } : undefined
  }

  if (toolName === 'edit' || toolName === 'ast_edit') {
    if (ctx.editScope && toolName === 'edit') {
      const decision = decideSidekickToolCall(call, ctx.editScope)
      if (decision?.block) return decision
      return decision?.input ? { input: decision.input } : undefined
    }
    if (!ctx.takeover) return { block: true, reason: READ_ONLY }
    const refusal = refusePaths(ctx.root, ctx.allowedPaths, toolName, input)
    return refusal ? { block: true, reason: refusal } : undefined
  }

  return undefined
}

/**
 * The gate the Lead gets when no work order is open. After an order is accepted the task is
 * complete, so in strict workflow a direct `task` call would otherwise spawn an unfrozen
 * Sidekick with no brief: refuse it before any dispatch rewrite, whatever the arguments.
 */
export function decideLeadToolCallWithoutTask(call: ToolCall, ctx: LeadGateContext): GateDecision | undefined {
  if (call.toolName === 'task' && ctx.strict) {
    return { block: true, reason: 'No Fusion task is open for this request: freeze the work first with fusion_delegate, then call task with the returned arguments unchanged.' }
  }
  return decideLeadToolCall(call, ctx)
}

/** Prevention in the Sidekick's own session: file tools may only touch the frozen allowedPaths. */
export function decideSidekickToolCall(call: ToolCall, ctx: SidekickGateContext): GateDecision | undefined {
  const { toolName, input } = call
  let resolved = input
  // The host's file tools resolve a relative path against the Sidekick's own working directory.
  // When that is not the work-order root the same text names two files, so the gate settles it:
  // a `path` field becomes absolute, and a relative path given another way is refused.
  if (ctx.cwd && fileTool(toolName) && rootDiffersFromDirectory(ctx.root, ctx.cwd)) {
    const relative = targetPaths(toolName, input).filter(target => !isAbsolute(target))
    if (relative.length) {
      if (typeof input.path !== 'string') {
        return { block: true, reason: `Pass absolute paths under ${ctx.root}: this Sidekick's working directory is not the work-order root, so a relative path names another file. Relative: ${JSON.stringify(relative)}.` }
      }
      resolved = { ...input, path: join(ctx.root, input.path) }
    }
  }
  if (toolName !== 'write' && toolName !== 'edit' && toolName !== 'ast_edit') return resolved === input ? undefined : { input: resolved }
  const refusal = refusePaths(ctx.root, ctx.allowedPaths, toolName, resolved)
  if (refusal) return { block: true, reason: refusal }
  return resolved === input ? undefined : { input: resolved }
}

/** The only flags a confined deletion accepts. */
const REMOVAL_FLAG = /^-[rfv]{1,3}$/
/** Characters that turn a path into shell syntax: a deletion may not carry any of them. */
const UNSAFE_REMOVAL_PATH = /[\s"'`$\\;|&<>*?[\]{}~]/

/**
 * The plain deletion a shell line performs, when it is one. `undefined` means the line is not a
 * deletion, so the caller confines it exactly as before. A refusal says what is wrong with a
 * deletion that is not a single `rm`, `rmdir` or `unlink` of plain paths inside the scope.
 */
export function shellRemoval(command: string, ctx: SidekickGateContext & { protectedPaths?: readonly string[] }): { paths: string[]; command: string } | { refusal: string } | undefined {
  const [verb, ...rest] = command.trim().split(/\s+/).filter(Boolean)
  if (verb !== 'rm' && verb !== 'rmdir' && verb !== 'unlink') return undefined
  const flags: string[] = []
  const targets: string[] = []
  for (const word of rest) {
    if (word.startsWith('-')) {
      if (verb !== 'rm' || !REMOVAL_FLAG.test(word)) {
        return { refusal: `Fusion only accepts a plain deletion through the shell: ${verb} takes ${verb === 'rm' ? 'no flag other than -r, -f and -v' : 'no flags'}, and a deletion must be one plain command with no other syntax. Run ${verb} again with the path alone.` }
      }
      flags.push(word)
      continue
    }
    if (UNSAFE_REMOVAL_PATH.test(word) || word.endsWith('/') || word.split('/').some(segment => segment === '.' || segment === '..')) {
      return { refusal: `Fusion refuses the deletion target ${JSON.stringify(word)}: name a plain path with no quotes, variables, globs or shell syntax, no . or .. segment and no trailing slash.` }
    }
    targets.push(word)
  }
  if (!targets.length) return { refusal: 'Fusion refuses a deletion that names no path. Run rm, rmdir or unlink with the path to delete.' }
  const protectedPaths = ctx.protectedPaths ?? protectedDirectories(ctx.root, ctx.allowedPaths)
  const paths: string[] = []
  for (const word of targets) {
    const relative = workspaceRelative(ctx.root, word)
    if (relative === undefined) return { refusal: `Path ${JSON.stringify(word)} is outside the work-order root ${ctx.root}. Delete only paths inside the work-order root.` }
    try {
      workspacePath(ctx.root, relative)
    } catch (error) {
      return { refusal: `Path ${JSON.stringify(word)} cannot be deleted safely: ${(error as Error).message}. Name the path without traversing a symlink.` }
    }
    const normalized = normalizeRelativePath(relative)
    if (normalized === undefined) return { refusal: `Path ${JSON.stringify(word)} is not a plain path inside the work-order root.` }
    if (!pathAllowed(normalized, ctx.allowedPaths)) {
      return { refusal: `Path ${JSON.stringify(normalized)} is outside the frozen allowedPaths: ${JSON.stringify(ctx.allowedPaths)}. Delete only inside the allowed paths.` }
    }
    const guarded = protectedPaths.find(path => normalized === path || normalized.startsWith(`${path}/`) || path.startsWith(`${normalized}/`))
    if (guarded !== undefined) {
      return { refusal: `Fusion refuses to delete ${JSON.stringify(normalized)}: ${JSON.stringify(guarded)} is version-control or dependency metadata and stays read-only.` }
    }
    paths.push(normalized)
  }
  // Bash runs this composition, not the model's line, so it tokenizes exactly what was validated.
  return { paths, command: [verb, ...flags, ...paths.map(path => shellQuote(workspacePath(ctx.root, path)))].join(' ') }
}

function fileTool(toolName: string): boolean {
  return toolName === 'read' || toolName === 'write' || toolName === 'edit'
}

function rootDiffersFromDirectory(root: string, directory: string): boolean {
  try { return realpathSync.native(root) !== realpathSync.native(directory) } catch { return true }
}
