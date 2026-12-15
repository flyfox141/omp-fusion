import { it, expect } from 'vitest'
import { host } from './host.js'
import fusion from '../src/index.js'
it.each(['session_switch', 'session_tree', 'session_branch', 'session_shutdown', 'off'])(
  'ignores the old picker after %s',
  async (event) => {
    const h = setup()
    let choose!: (value: string) => void
    h.ctx.ui.select.mockImplementationOnce(() => new Promise<string>((resolve) => (choose = resolve)))
    const pending = h.command()
    if (event === 'off') await h.command('off')
    else h.emit(event)
    choose('magpie/worker')
    await pending
    expect(h.spawn()?.block).toBe(true)
  },
)
it('does not bind a failed result with a nonzero exit code', async () => {
  const h = setup()
  await h.command()
  h.spawn()
  h.end({ results: [{ index: 0, id: 'Broken', agent: 'fusion-sidekick', exitCode: 1 }] })
  expect(h.prompt().join(' ')).not.toContain('agent://Broken')
})
it('restores the last partner in a fresh host and rejects stale progress after switching', async () => {
  const h = setup()
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Solo' } })
  const resumed = setup()
  resumed.entries.push(...h.entries)
  await resumed.setModel(resumed.auto)
  resumed.emit('session_start')
  expect(resumed.prompt().join(' ')).toContain('agent://Solo')
  h.entries.length = 0
  await h.setModel(h.model)
  h.emit('session_switch')
  h.emit('tool_execution_update', {
    toolName: 'task',
    toolCallId: 'c',
    partialResult: { details: { progress: [{ agent: 'fusion-sidekick', index: 0, id: 'Stale' }] } },
  })
  expect(h.entries).toEqual([])
  expect(h.spawn()?.block).toBe(true)
})
it.each(['failed', 'aborted', 'tool error'])('discards a provisional partner on %s', async (status) => {
  const h = setup()
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Original' } })
  h.spawn()
  const row = { agent: 'fusion-sidekick', index: 0, id: 'Replacement', status: 'running' }
  h.emit('tool_execution_update', {
    toolName: 'task',
    toolCallId: 'c',
    partialResult: { details: { progress: [row] } },
  })
  h.end({ progress: [{ ...row, status }] }, status === 'tool error')
  h.emit('session_start')
  expect(h.prompt().join(' ')).toContain('agent://Original')
})
function setup() {
  const h = host()
  fusion(h.pi)
  const command = async (args = 'sidekick') => {
    await h.cmd('fusion', args)
    if (args === 'sidekick') await h.enter()
  }
  const spawn = (itemIndex = 0, agent = 'fusion-sidekick') =>
    h.emit('before_subagent_spawn', { agent, itemIndex, invocationKind: 'task', parentToolCallId: 'c' })
  const prompt = () => h.emit('before_agent_start', { systemPrompt: ['host'] })?.systemPrompt
  const end = (details: object, isError = false) =>
    h.emit('tool_execution_end', { toolCallId: 'c', toolName: 'task', result: { details }, isError })
  return { ...h, command, spawn, prompt, end }
}
it('lets Sidekick report to its Lead but not wake or spawn other agents', () => {
  const h = setup()
  Object.assign(h.ctx.agent, { kind: 'sub', name: 'fusion-sidekick', parentId: 'Main' })
  // Any spawn, by task or eval and for any agent, is refused.
  for (const kind of ['task', 'eval'])
    for (const agent of ['fusion-sidekick', 'scout', 'reviewer', 'task'])
      expect(
        h.emit('before_subagent_spawn', { agent, invocationKind: kind, itemIndex: 0, parentToolCallId: 'c' }),
      ).toMatchObject({ block: true })
  const call = (toolName: string, input: object) => h.emit('tool_call', { toolName, input, toolCallId: 'c' })
  const denial = call('task', { agent: 'fusion-sidekick' })
  expect(denial).toMatchObject({ block: true })
  expect(denial.reason).not.toMatch(/\p{Script=Han}/u)
  // Waking is limited to its own parent, matched exactly; files and ordinary tools are untouched.
  for (const path of ['agent://Main', ' agent://Main', 'src/file.ts', 'proc://x/kill'])
    expect(call('write', { path })).toBeUndefined()
  for (const path of ['agent://Other', 'agent://main', 'AGENT://Main', ' agent://Other'])
    expect(call('write', { path })).toMatchObject({ block: true })
  expect(call('edit', { path: 'agent://Other' })).toBeUndefined()
  expect(call('read', { path: 'agent://Other' })).toBeUndefined()
})
it('leaves other subagents and the main session unrestricted', () => {
  const h = setup()
  Object.assign(h.ctx.agent, { kind: 'sub', name: 'reviewer', parentId: 'Main' })
  expect(
    h.emit('before_subagent_spawn', { agent: 'scout', invocationKind: 'task', itemIndex: 0 }),
  ).toBeUndefined()
  expect(h.emit('tool_call', { toolName: 'task', input: { agent: 'scout' } })).toBeUndefined()
  expect(h.emit('tool_call', { toolName: 'write', input: { path: 'agent://Other' } })).toBeUndefined()
  Object.assign(h.ctx.agent, { kind: 'main', name: 'main', parentId: '' })
  expect(h.emit('tool_call', { toolName: 'write', input: { path: 'agent://Other' } })).toBeUndefined()
})

it('preserves selection on cancellation and leaves a normal branch inactive', async () => {
  const h = setup()
  await h.command()
  h.ctx.ui.select.mockResolvedValueOnce(undefined)
  await h.command()
  expect(h.spawn().model).toEqual(['magpie/worker'])
  await h.command('off')
  h.emit('session_tree')
  expect(h.prompt()).toBeUndefined()
  h.emit('session_branch')
  expect(h.spawn().block).toBe(true)
})
it('routes only the paired worker, rejects unavailable routes and retains host prompt', async () => {
  const h = setup()
  expect(h.spawn()?.block).toBe(true)
  await h.command()
  for (const agent of ['task', 'scout', 'reviewer', 'security-reviewer', 'other'])
    expect(h.spawn(0, agent)).toBeUndefined()
  expect(h.spawn()?.model).toEqual(['magpie/worker'])
  expect(h.prompt()[0]).toBe('host')
  h.models.pop()
  expect(h.spawn()?.block).toBe(true)
  h.ctx.agent.kind = 'sub'
  expect(h.spawn()).toBeUndefined()
  expect(h.prompt()).toBeUndefined()
})
it('guides follow-ups to the recorded branch partner after resume', async () => {
  const h = setup()
  await h.command()
  h.entries.push({
    type: 'custom',
    customType: 'omp-fusion-lite.child',
    data: { id: 'Partner42', sidekick: 'magpie/worker' },
  })
  h.emit('session_start')
  expect(h.prompt()?.join(' ')).toContain('agent://Partner42')
  h.ctx.ui.select.mockResolvedValueOnce('magpie/lead')
  await h.command()
  expect(h.spawn()?.model).toEqual(['magpie/worker'])
})
it('binds only the second item in a mixed dispatch and ignores duplicate progress', async () => {
  const h = setup()
  await h.command()
  h.spawn(0, 'other')
  h.spawn(1)
  const details = {
    async: { jobId: 'Other' },
    progress: [
      { index: 0, agent: 'other', id: 'Other' },
      { index: 1, agent: 'fusion-sidekick', id: 'Actual', resolvedModelIdentity: 'magpie/actual' },
    ],
  }
  h.emit('tool_execution_update', { toolName: 'task', toolCallId: 'c', partialResult: { details } })
  h.end(details)
  expect(h.prompt().join(' ')).toContain('agent://Actual')
  expect(h.entries.filter((e: any) => e.customType === 'omp-fusion-lite.child')).toHaveLength(1)
  await h.command('status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('magpie/actual')
})
it('uses a single async receipt but never guesses from a batch or error', async () => {
  const h = setup()
  await h.command()
  h.spawn(1)
  h.end({ async: { jobId: 'X', jobIds: ['X', 'Y'] } })
  expect(h.entries).toHaveLength(0)
  h.spawn()
  h.end({ async: { jobId: 'failed' } }, true)
  expect(h.entries).toHaveLength(0)
  h.spawn()
  h.end({ async: { jobId: 'Solo' } })
  expect(h.prompt().join(' ')).toContain('agent://Solo')
})
it.each(['off', 'session_tree'])('discards late results after %s', async (action) => {
  const h = setup()
  await h.command()
  h.spawn()
  if (action === 'off') await h.command('off')
  else h.emit(action)
  h.end({ results: [{ index: 0, id: 'Late', agent: 'fusion-sidekick' }] })
  expect(JSON.stringify(h.entries)).not.toContain('Late')
})
