import type { ExtensionAPI, EphemeralTurnOptions } from '@oh-my-pi/pi-coding-agent'
import { vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
export let profile: string
export const roles: Record<string, string> = {}
// The provider module wraps the Lead stream; tests never route a real request through it.
vi.mock('@oh-my-pi/pi-ai', () => ({
  createAssistantMessageEventStream: vi.fn(),
  streamSimple: vi.fn(),
}))
export const motion: { spinnerInterval?: number; motion?: string } = {}
vi.mock('@oh-my-pi/pi-coding-agent', () => ({
  getAgentDir: () => profile,
  settings: {
    rawValue: ({ segments }: any) => motion[segments[1] as keyof typeof motion],
    getModelRole: (id: string) => roles[id],
    getGlobalModelRole: (id: string) => roles[id],
    setModelRole: (id: string, v?: string) => {
      if (v) roles[id] = v
      else delete roles[id]
    },
    flush: async () => {},
  },
}))
let sessionCounter = 0
beforeEach(() => {
  for (const role in roles) delete roles[role]
  delete motion.spinnerInterval
  delete motion.motion
  profile = mkdtempSync(join(tmpdir(), 'fusion-profile-'))
})
afterEach(() => rmSync(profile, { recursive: true, force: true }))

export function host() {
  type Handler = (event: any, ctx: any) => any
  const hooks = new Map<string, Handler[]>()
  const commands = new Map<string, Handler>()
  const providers = new Map<string, any>()
  const complete = new Map<
    string,
    (prefix: string) => Array<{ label: string; hint: string; state?: string }> | null
  >()
  let current: { provider: string; id: string } | undefined
  const setModel = vi.fn(async (next: { provider: string; id: string }) => {
    current = next
    return true
  })
  const auto = { provider: 'fusion', id: 'auto' }
  const entries: unknown[] = []
  const model = { provider: 'magpie', id: 'lead' }
  const models = [model, { provider: 'magpie', id: 'worker' }]
  const running: any[] = []
  const presenters: Array<(block: any) => any> = []
  const sessionId = 'session-' + ++sessionCounter
  const allModels = () => [...models, auto]
  function present(block: any) {
    for (const fn of presenters) {
      const result = fn(block)
      if (result !== undefined) return result
    }
    return undefined
  }
  let activeTools = ['read', 'write', 'edit', 'task']
  const pi = {
    zod: { object: Object, array: Array.of, string: String, number: Number },
    registerTool: vi.fn(),
    getActiveTools: () => [...activeTools],
    setActiveTools: async (names: string[]) => {
      activeTools = [...names]
    },
    registerProvider: vi.fn((name: string, config: any) => {
      providers.set(name, config)
    }),
    unregisterProvider: vi.fn((name: string) => {
      providers.delete(name)
    }),
    registerTranscriptPresenter(fn: (block: any) => any) {
      presenters.push(fn)
      return () => {
        const index = presenters.indexOf(fn)
        if (index >= 0) presenters.splice(index, 1)
      }
    },
    on(name: string, handler: Handler) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler])
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: 'custom', customType, data })
    },
    setModel,
    registerCommand(
      name: string,
      command: { handler: Handler; getArgumentCompletions?: (prefix: string) => any },
    ) {
      if (command.getArgumentCompletions) complete.set(name, command.getArgumentCompletions)
      commands.set(name, command.handler)
    },
  } as unknown as ExtensionAPI
  const ctx = {
    mode: 'tui',
    hasUI: true,
    agent: { kind: 'main', name: 'main', id: 'Main', parentId: '' },
    localProtocolOptions: { getSessionId: () => 'test-root', getArtifactsDir: (): string | null => null },
    models: {
      current: () => current ?? model,
      list: () => allModels(),
      resolve: (id: string) =>
        allModels().find(
          (m) => m.provider + '/' + m.id === (id.startsWith('@') ? roles[id.slice(1)] : id)?.split(':')[0],
        ),
    },
    modelRegistry: {
      getApiKey: vi.fn(
        async (m: { provider: string; id: string }): Promise<string | undefined> =>
          'key/' + m.provider + '/' + m.id,
      ),
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => entries,
      getEntries: () => entries,
      getArtifactsDir: () => null,
    },
    getAsyncJobSnapshot: () => ({ running }),
    ui: {
      notify: vi.fn(),
      confirm: vi.fn(async () => true),
      select: vi.fn(
        async (_title: string, _options: unknown[]): Promise<string | undefined> => 'magpie/worker',
      ),
      theme: {
        hex: (key: string) =>
          ({
            accent: '#00aaff',
            success: '#00ff00',
            dim: '#888888',
            syntaxNumber: '#ffaa00',
            syntaxString: '#00ff00',
            syntaxType: '#888888',
          })[key] ?? '#00aaff',
        style: (style: string, text: string) => `\x1b[${style === 'syntaxNumber' ? 33 : 2}m${text}\x1b[0m`,
        symbols: {
          symbol: (key: string) =>
            ({
              'status.running': '',
              'status.success': '',
              'status.error': '',
              'tree.branch': '├─',
              'tree.last': '└─',
              'tree.vertical': '│',
              'tree.horizontal': '─',
              'tree.hook': '└',
              'checkbox.checked': '',
              'checkbox.unchecked': '',
            })[key]!,
          activityFrames: ['⠋', '⠙', '⠹'],
        },
      },
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      refreshTranscript: vi.fn((ids: string[]) =>
        ids.map((id) =>
          present({ type: 'toolCall', toolName: 'wait', id, args: { i: 'Review work' }, isPartial: true }),
        ),
      ),
    },
    setTimeout,
    setInterval,
    clearTimer: (id: NodeJS.Timeout) => clearTimeout(id),
    runEphemeralTurn: vi.fn(async (o: EphemeralTurnOptions) => {
      const assistantMessage = { usage: { cacheRead: 100, cost: { total: 0.01 } } }
      o.onUsage?.(assistantMessage as any)
      return { replyText: 'OK', assistantMessage }
    }),
  }
  function emit(type: string, fields: object = {}) {
    return hooks
      .get(type)
      ?.map((fn) => fn({ type, ...fields }, ctx))
      .find((v) => v !== undefined)
  }
  const cmd = (name: string, args = '') => commands.get(name)?.(args, ctx)
  return {
    pi,
    ctx,
    cmd,
    emit,
    running,
    entries,
    model,
    auto,
    sessionId,
    enter: async () => {
      await setModel(auto)
      emit('before_agent_start', { systemPrompt: [] })
    },
    models,
    complete,
    setModel,
    providers,
    present,
  }
}
