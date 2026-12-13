import type { AssistantMessage } from '@oh-my-pi/pi-ai'
import { expect, it } from 'vitest'
import { confinedCommand } from '../src/host/confinement.js'
import { ToolHistory, ShellProgress } from '../src/host/tool-history.js'
import { isControlInput } from '../src/host/session-branch.js'
import { workerJobState } from '../src/host/worker-terminal.js'

const wrapper = (command: string) => confinedCommand({ root: '/repo', allowedPaths: ['file'], scratch: '/scratch', caches: [], protected: [], masked: [] }, command)

it('replays only the original calls to the model while retaining execution evidence', () => {
  const history = new ToolHistory()
  const command = `printf '%s\\n' "a b"`
  const original = [{ command }, { tasks: [{ task: 'short' }] }, { path: 'agent://Kid', content: 'fusion-rework:1' }]
  const executed = [{ command: wrapper(command) }, { tasks: [{ task: 'full brief' }] }, { path: 'agent://Kid', content: 'full feedback' }]
  const content = ['bash', 'task', 'write'].map((name, i) => {
    const id = String(i)
    history.remember(id, name, original[i]!)
    return { type: 'toolCall', name, id, arguments: executed[i] }
  })
  const message = { role: 'assistant', content } as unknown as AssistantMessage
  const replay = history.restore(message)
  expect(replay.content.map(block => block.type === 'toolCall' && block.arguments)).toEqual(original)
  expect(content[0]!.arguments).toEqual({ command: wrapper(command) })
  const unrelated = { ...message, content: [{ type: 'toolCall' as const, name: 'read', id: '0', arguments: { path: 'file' } }] }
  expect(history.restore(unrelated)).toBe(unrelated)
})

it('restores only an exact host retry of a confined command from this round', () => {
  const history = new ToolHistory()
  const input = { command: 'pwd' }
  const executed = { command: wrapper('pwd') }
  history.remember('one', 'bash', input, { round: 'r1', command: executed.command })
  expect(history.retry('one', 'r1', executed)).toEqual(input)
  expect(history.retry('different', 'r1', executed)).toBe(executed)
  expect(history.retry('one', 'r2', executed)).toBe(executed)
  const altered = { command: wrapper('true') }
  expect(history.retry('one', 'r1', altered)).toBe(altered)
})

it('refuses copied sandbox invocations before execution, even with changing scratch paths', () => {
  const guard = new ShellProgress()
  for (let n = 0; n < 3; n++) expect(guard.refuse('one', wrapper('pwd').replaceAll('/scratch', `/scratch/${n}`))).toMatch(/plain/i)
  expect(guard.exhausted('one')).toBe(true)
  expect(guard.exhausted('two')).toBe(false)
  for (const command of ['bwrap --version', 'grep bwrap file', 'pwd']) expect(guard.refuse('two', command)).toBeUndefined()
})

it('limits retries of the same failing command without suppressing corrections or a new round', () => {
  const guard = new ShellProgress()
  for (let n = 0; n < 3; n++) {
    expect(guard.refuse('one', 'pnpm test')).toBeUndefined()
    guard.result('one', 'bash', 'pnpm test', true)
  }
  expect(guard.refuse('one', 'pnpm test')).toMatch(/failed/i)
  expect(guard.refuse('one', 'pnpm typecheck')).toBeUndefined()
  guard.result('one', 'edit', undefined, false)
  expect(guard.refuse('one', 'pnpm test')).toBeUndefined()
  for (let n = 0; n < 3; n++) guard.result('one', 'bash', 'pnpm test', true)
  expect(guard.refuse('two', 'pnpm test')).toBeUndefined()
})

it('keeps control commands out of the request queue without swallowing paths or prompt templates', () => {
  const commands = () => [{ name: 'plugin', source: 'extension' }, { name: 'review', source: 'prompt' }]
  for (const s of ['/model', '/fusion', '/fusion mode', '/fusion status', '/plugin x', '/jobs']) expect(isControlInput(s, commands)).toBe(true)
  for (const s of ['/agents', '/settings', '/jobs kill 1', '/model other']) expect(isControlInput(s, commands)).toBe(true)
  for (const s of ['/agents contains the definitions', '/settings file', '/model/file', '/tmp/foo', '/review file', 'explain /fusion']) expect(isControlInput(s, commands)).toBe(false)
})

it('recognizes the live job receiving feedback without settling on a stale job', () => {
  const job = { id: 'j1', agentId: 'Kid', status: 'running', startTime: 1 }
  const old = { ...job, status: 'completed' }
  const cancelling = { ...job, status: 'cancelled' }
  const bound = { since: new Date(10).toISOString(), jobId: 'j1' }
  expect(workerJobState({ running: [], recent: [cancelling] }, 'Kid', bound, true)).toBe('running')
  expect(workerJobState({ running: [], recent: [{ ...cancelling, endTime: 20 }] }, 'Kid', bound, true)).toBe('cancelled')
  const revision = { since: new Date(10).toISOString(), continuingJobId: 'j1' }
  expect(workerJobState({ running: [job], recent: [] }, 'Kid', revision, false)).toBe('running')
  expect(workerJobState({ running: [], recent: [old] }, 'Kid', revision, false)).toBe('unknown')
  expect(workerJobState({ running: [], recent: [old] }, 'Kid', revision, true)).toBe('settled')
  expect(workerJobState({ running: [{ ...job, id: 'new', startTime: 12 }], recent: [old] }, 'Kid', revision, true)).toBe('running')
  expect(workerJobState({ running: [], recent: [old] }, 'Other', revision, true)).toBe('unknown')
  expect(workerJobState(null, 'Kid', revision, true)).toBe('unknown')
})
