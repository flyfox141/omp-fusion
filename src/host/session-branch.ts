import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

export function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n')
}

/** omp emits interactive input before routing local commands. Prompt templates still deliver user text. */
export function isControlInput(text: string, commands: () => readonly { name: string; source: string }[]): boolean {
  const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return false
  const [, name, args] = match
  // omp passes a no-argument selector followed by prose through as a user prompt.
  if (/^(?:settings|status|extensions|tree|quit|q|exit|clear|new|agents|retry)$/.test(name!)) return !args
  return /^(?:fusion|model|models|jobs|session|resume|login|logout|compact|copy|export|plugins|plugin)$/.test(name!)
    || commands().some(command => command.source === 'extension' && command.name === name)
}

/** Only the user's own messages can supply verbatim requirements. */
export function userMessages(ctx: ExtensionContext): { id: string; text: string }[] {
  return ctx.sessionManager.getBranch().flatMap(entry => {
    if (entry.type !== 'message' || entry.message.role !== 'user') return []
    const message = entry.message as { content?: unknown; synthetic?: boolean }
    return message.synthetic ? [] : [{ id: entry.id, text: textOf(message.content) }]
  })
}

/**
 * `input` normally precedes the append. Some deliveries reach before_agent_start with
 * the user entry already present. Its parentId gives ensureTask the same boundary in
 * both cases so delivery reuses the queued task.
 */
export function promptBoundary(ctx: ExtensionContext, prompt: string): string | undefined {
  const last = ctx.sessionManager.getBranch().at(-1)
  if (last?.type === 'message' && last.message.role === 'user' && textOf(last.message.content) === prompt) {
    return last.parentId ?? undefined
  }
  return last?.id
}

export function lastAssistantText(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch()
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!
    if (entry.type === 'message' && entry.message.role === 'assistant') return textOf(entry.message.content)
  }
  return ''
}

/** Look back six assistant messages. Tool results and user input do not consume this limit. */
export function stopReasonOf(ctx: ExtensionContext, toolCallId: string): string | null {
  const branch = ctx.sessionManager.getBranch()
  let seen = 0
  for (let index = branch.length - 1; index >= 0 && seen < 6; index--) {
    const entry = branch[index]!
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
    seen++
    const message = entry.message
    if (message.content.some(block => block.type === 'toolCall' && block.id === toolCallId)) return message.stopReason ?? null
  }
  return null
}

/** The initial task is a user message. Later revisions arrive over IRC in branch order. */
export function briefTexts(ctx: ExtensionContext): string[] {
  return ctx.sessionManager.getBranch().flatMap(entry => {
    if (entry.type === 'message' && entry.message.role === 'user') return [textOf(entry.message.content)]
    if (entry.type === 'custom_message' && entry.customType === 'irc:incoming') return [textOf(entry.content)]
    return []
  })
}
