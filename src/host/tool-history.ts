import type { AssistantMessage } from '@oh-my-pi/pi-ai'
import { advanceProgress, type ProgressWindow } from './workflow.js'

/** omp persists tool_call revisions in assistant messages. Keep execution inputs on disk,
 * but give the next model turn its original commands and short dispatch tokens. */
export class ToolHistory {
  readonly #calls = new Map<string, { name: string; input: Record<string, unknown>; confined?: { round: string; command: string } }>()

  remember(id: string, name: string, input: Record<string, unknown>, confined?: { round: string; command: string }): void {
    this.#calls.set(id, { name, input, confined })
  }

  /** /retry replays persisted calls before the next context hook. Only an exact match
   * gets the original command back, and it still passes through the current path gate. */
  retry(id: string, round: string, input: Record<string, unknown>): Record<string, unknown> {
    const call = this.#calls.get(id)
    return call?.confined?.round === round && call.confined.command === input.command ? call.input : input
  }

  restore(message: AssistantMessage): AssistantMessage {
    let content: AssistantMessage['content'] | undefined
    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i]!
      if (block.type !== 'toolCall') continue
      const call = this.#calls.get(block.id)
      if (!call || call.name !== block.name) continue
      content ??= message.content.slice()
      content[i] = { ...block, arguments: call.input }
    }
    return content ? { ...message, content } : message
  }
}

// Match the mount preamble, independent of the per-call paths a model might copy.
// Never strip or execute a model-supplied wrapper as if it were trusted input.
const sandboxReplay = /^\s*(?:\/usr\/bin\/)?bwrap\s+['"]?--ro-bind['"]?\s+['"]?\/['"]?\s+['"]?\/['"]?\s+['"]?--dev['"]?\s+['"]?\/dev['"]?\s+['"]?--proc['"]?(?:\s|$)/

/** Scoped to one Sidekick. A corrected command, an edit or fresh feedback can make progress. */
export class ShellProgress {
  #window?: ProgressWindow
  #stalled?: string
  #refusals = 0
  #round?: string

  refuse(round: string, command: string, sandboxed = true): string | undefined {
    if (this.#round !== round) {
      this.#round = round
      this.#window = undefined
      this.#stalled = undefined
      this.#refusals = 0
    }
    let reason: string | undefined
    if (sandboxed && sandboxReplay.test(command)) reason = 'Fusion already confines bash. Supply only the plain project command without sandbox options.'
    else if (this.#stalled === command) {
      reason = 'This command failed three times without progress. Inspect the error and change the command or fix the file.'
    }
    if (reason) {
      this.#refusals++
      return `${reason} If you cannot proceed, yield a blocked report with the cause.`
    }
  }

  result(round: string, tool: string, command: string | undefined, failed: boolean): void {
    if (this.#round !== round) return
    if (!failed && (tool === 'write' || tool === 'edit' || tool === 'bash')) {
      this.#window = undefined
      this.#stalled = undefined
      this.#refusals = 0
    } else if (failed && command !== undefined) {
      const progress = advanceProgress(this.#window, { milestone: round, role: 'worker', fingerprint: command })
      this.#window = progress.window
      if (progress.stalled) this.#stalled = command
    }
  }

  exhausted(round: string): boolean {
    return this.#round === round && this.#refusals >= 3
  }
}
