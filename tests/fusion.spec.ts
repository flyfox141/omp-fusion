import { it, expect } from 'vitest'
import { host, roles } from './host.js'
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
it('restores a cold Sidekick from its saved selector when @task resolves to another model', async () => {
  const h = setup()
  Object.assign(h.ctx.agent, { kind: 'sub', name: 'fusion-sidekick', id: 'Sidekick', parentId: 'Main' })
  roles.task = 'magpie/lead'
  h.entries.push(
    { type: 'model_change', model: 'magpie/worker' },
    {
      type: 'session_init',
      agent: 'fusion-sidekick',
      modelRole: 'task',
      resolvedModel: 'magpie/worker:auto',
    },
    { type: 'message', message: { role: 'assistant' } },
  )
  await h.emit('session_start')
  expect(h.ctx.models.current()).toBe(h.models[1])
  await h.emit('session_start')
  expect(h.setModel).toHaveBeenCalledTimes(1)

  // OMP records pi.setModel as a default selection and still re-expands @task on the next restart.
  const next = setup()
  Object.assign(next.ctx.agent, h.ctx.agent)
  next.entries.push(...h.entries, { type: 'model_change', role: 'default', model: 'magpie/worker' })
  await next.emit('session_start')
  expect(next.ctx.models.current()).toBe(next.models[1])
})

it.each(['fresh', 'reviewer', 'per-call', 'manual switch', 'missing', 'virtual'])(
  'respects native model selection for %s sessions',
  async (kind) => {
    const h = setup()
    const agent = kind === 'reviewer' ? 'reviewer' : 'fusion-sidekick'
    Object.assign(h.ctx.agent, { kind: 'sub', name: agent, id: 'Sidekick', parentId: 'Main' })
    h.entries.push({
      type: 'session_init',
      agent,
      modelRole: 'task',
      perCallModel: kind === 'per-call',
      resolvedModel:
        kind === 'missing' ? 'magpie/missing' : kind === 'virtual' ? 'fusion/auto' : 'magpie/worker',
    })
    if (kind !== 'fresh') h.entries.push({ type: 'message', message: { role: 'assistant' } })
    if (kind === 'manual switch') h.entries.push({ type: 'model_change', model: 'magpie/lead' })
    await h.emit('session_start')
    expect(h.ctx.models.current()).toBe(h.model)
    expect(h.setModel).not.toHaveBeenCalled()
  },
)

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
const leads = ['codex/gpt-6.3-astra', 'devin/claude-fable-5-2', 'devin/claude-opus-5-5']
const independent = ['group/glm-5.4', 'kimi/k3.1-pro', 'group/minimax-m4']
const flash = [
  'group/deepseek-v4.1-flash',
  'zcode/GLM-5.3-Flash',
  'minimax-code/MiniMax-M3.1-Flash',
  'workbuddy/hy4flash-free',
]
for (const lead of leads) {
  it.each([...independent, ...flash])(`selects one brief for ${lead} and %s`, async (worker) => {
    const h = setup()
    h.models.push({ provider: 'magpie', id: lead }, { provider: 'magpie', id: worker })
    roles.lead = 'magpie/' + lead + ':high'
    roles.sidekick = 'magpie/' + worker + ':low'
    await h.enter()
    h.spawn()
    h.end({ async: { jobId: 'Partner42' } })
    const [hostPrompt, brief] = h.prompt()
    expect(hostPrompt).toBe('host')
    expect(brief).toContain('agent://Partner42')
    expect(brief).toContain('one direct question')
    expect(brief).toContain('A todo reminder is not user input')
    expect(brief).toContain('Todos may be stale')
    expect(brief).toContain('waking the Sidekick')
    expect(brief).toContain('unique phase names')
    expect(brief).toContain('group all tasks for each phase in one items array')
    expect(brief).toContain('soft request budget cancellation')
    expect(brief).toContain('last checkpoint')
    expect(brief.includes('verified files and symbols')).toBe(flash.includes(worker))
    expect(brief.includes('locate the code')).toBe(independent.includes(worker))
    expect(brief).not.toContain('compatibility rules')
  })
}
it('uses resolved alias targets and drops stale guidance on switches', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: leads[0] }, { provider: 'magpie', id: flash[0] })
  Object.assign(roles, {
    lead: '@primary',
    primary: 'magpie/' + leads[0],
    sidekick: '@glm',
    glm: 'magpie/' + flash[0],
  })
  await h.enter()
  expect(h.prompt()[1]).toContain('verified files and symbols')
  roles.sidekick = 'magpie/worker'
  expect(h.prompt()[1]).toContain('compatibility rules')
  roles.lead = 'magpie/lead'
  roles.sidekick = '@glm'
  expect(h.prompt()[1]).toContain('compatibility rules')
  roles.lead = 'missing/model'
  expect(h.prompt()).toBeUndefined()
  roles.lead = '@primary'
  for (const model of [h.model, { provider: 'orchestrator', id: 'auto' }]) {
    await h.setModel(model)
    expect(h.prompt()?.join(' ') ?? '').not.toContain('Fusion is enabled')
  }
})
it('updates the Lead while a pre-reserved dispatch keeps the Sidekick busy', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  await h.command()
  h.spawn()
  roles.lead = 'magpie/lead2:low'
  h.emit('context', { messages: [] })
  expect(
    h.emit('before_subagent_spawn', { agent: 'fusion-sidekick', parentToolCallId: 'd', itemIndex: 0 })?.block,
  ).toBe(true)
  h.end({ async: { jobId: 'Builder' } })
  expect(h.prompt().join(' ')).toContain('agent://Builder')
  await h.cmd('fusion', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('Lead magpie/lead2:low')
})

it('refreshes Lead and effort without clearing a busy partner, actual model or progress', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  await h.command()
  const row = {
    index: 0,
    agent: 'fusion-sidekick',
    id: 'Builder',
    status: 'running',
    resolvedModelIdentity: 'magpie/worker',
  }
  h.spawn()
  h.end({ async: { jobId: 'Builder' }, progress: [row] })
  h.running.push({ type: 'task', agentId: 'Builder' })
  h.emit('tool_result', {
    toolName: 'todo',
    content: [],
    isError: false,
    details: { phases: [{ tasks: [{ status: 'pending' }] }] },
  })
  roles.lead = 'magpie/lead2:low'
  h.emit('context', { messages: [] })
  expect(h.projectWrite()?.block).toBe(true)
  expect(h.spawn()?.block).toBe(true)
  expect(h.prompt().join(' ')).toContain('agent://Builder')
  expect(
    h.emit('tool_result', {
      toolName: 'wait',
      input: {},
      content: [],
      isError: false,
      details: { jobs: [{ type: 'task', status: 'completed' }] },
    })?.additionalContext,
  ).toContain('todo')
  await h.cmd('fusion', 'status')
  const status = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(status).toContain('Lead magpie/lead2:low')
  expect(status).toContain('ID Builder')
  expect(status).toContain('Actual magpie/worker')
})

it('applies a new Lead with the current Sidekick while busy and adopts a new Sidekick when idle', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' }, { provider: 'magpie', id: 'worker2' })
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Builder' } })
  h.running.push({ type: 'task', agentId: 'Builder' })
  roles.lead = 'magpie/lead2:low'
  roles.sidekick = 'magpie/worker2:high'
  h.emit('context', { messages: [] })
  expect(h.prompt().join(' ')).toContain('agent://Builder')
  expect(h.spawn()?.block).toBe(true)
  await h.cmd('fusion', 'status')
  const status = h.ctx.ui.notify.mock.calls.at(-1)?.[0] as string
  expect(status).toContain('Lead magpie/lead2:low')
  expect(status).toContain('Sidekick magpie/worker')
  expect(status).not.toContain('worker2')
  expect(status).toContain('ID Builder')
  h.running.length = 0
  h.emit('context', { messages: [] })
  expect(h.prompt().join(' ')).not.toContain('agent://Builder')
  expect(h.spawn()?.model).toEqual(['magpie/worker2:high'])
})

it('cancels a deferred Sidekick change when the role returns to the running worker', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' }, { provider: 'magpie', id: 'worker2' })
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Builder' } })
  h.running.push({ type: 'task', agentId: 'Builder' })
  roles.lead = 'magpie/lead2:low'
  roles.sidekick = 'magpie/worker2:high'
  h.emit('context', { messages: [] })
  expect(h.spawn()?.block).toBe(true)
  roles.sidekick = 'magpie/worker'
  h.emit('context', { messages: [] })
  h.running.length = 0
  h.emit('context', { messages: [] })
  expect(h.prompt().join(' ')).toContain('agent://Builder')
  expect(h.spawn()?.model).toEqual(['magpie/worker'])
})

it('keeps a busy Sidekick protected when the Lead becomes unavailable', async () => {
  const h = setup()
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Builder' } })
  h.running.push({ type: 'task', agentId: 'Builder' })
  roles.lead = 'missing/model'
  h.emit('context', { messages: [] })
  expect(h.projectWrite()?.block).toBe(true)
  expect(h.projectWrite()?.reason).toContain('Sidekick is working')
  expect(h.spawn()?.block).toBe(true)
  expect(h.prompt()).toBeUndefined()
  await h.cmd('fusion', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('ID Builder')
  roles.lead = 'magpie/lead'
  h.emit('context', { messages: [] })
  expect(h.prompt().join(' ')).toContain('agent://Builder')
})

it('invalidates a pending setup menu when the Lead changes externally', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  await h.command()
  h.ctx.ui.select.mockClear()
  let choose!: (value: string | undefined) => void
  h.ctx.ui.select.mockImplementationOnce(
    () => new Promise<string | undefined>((resolve) => (choose = resolve)),
  )
  const pending = h.cmd('fusion', 'setup')
  await Promise.resolve()
  roles.lead = 'magpie/lead2'
  h.emit('context', { messages: [] })
  choose('magpie/lead')
  await pending
  expect(roles.lead).toBe('magpie/lead2')
  expect(h.ctx.ui.select).toHaveBeenCalledTimes(1)
})

it('refreshes an alias Lead target on a context-only request', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  Object.assign(h.models.at(-1)!, { contextWindow: 300000 })
  roles.lead = '@primary'
  roles.primary = 'magpie/lead'
  await h.command()
  expect(h.providers.get('fusion').models[0].contextWindow).toBe(200000)
  roles.primary = 'magpie/lead2'
  h.emit('context', { messages: [] })
  expect(h.providers.get('fusion').models[0].contextWindow).toBe(300000)
})

it('allows a busy Lead-only setup change when the Sidekick choice is unchanged', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Builder' } })
  h.running.push({ type: 'task', agentId: 'Builder' })
  h.ctx.ui.select.mockResolvedValueOnce('magpie/lead2').mockResolvedValueOnce('magpie/worker')
  await h.cmd('fusion', 'setup')
  expect(roles.lead).toBe('magpie/lead2')
  expect(roles.sidekick).toBe('magpie/worker')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[1]).toBe('info')
  await h.cmd('fusion', 'status')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('ID Builder')
  h.ctx.ui.select.mockResolvedValueOnce('magpie/lead2').mockResolvedValueOnce('magpie/lead')
  await h.cmd('fusion', 'setup')
  expect(roles.sidekick).toBe('magpie/worker')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[1]).toBe('warning')
})

it('preserves an aliased Sidekick selection when setup changes only the Lead', async () => {
  const h = setup()
  h.models.push({ provider: 'magpie', id: 'lead2' })
  roles.lead = 'magpie/lead'
  roles.sidekick = '@glm'
  roles.glm = 'magpie/worker'
  await h.enter()
  h.spawn()
  h.end({ async: { jobId: 'Builder' } })
  h.running.push({ type: 'task', agentId: 'Builder' })
  h.ctx.ui.select.mockResolvedValueOnce('magpie/lead2').mockResolvedValueOnce('magpie/worker')
  await h.cmd('fusion', 'setup')
  expect(roles.lead).toBe('magpie/lead2')
  expect(roles.sidekick).toBe('@glm')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[1]).toBe('info')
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
  const projectWrite = () => h.emit('tool_call', { toolName: 'write', input: { path: 'src/a.cpp' } })
  return { ...h, command, spawn, prompt, end, projectWrite }
}

it('keeps the task report but retires Sidekick instructions once on ordinary Goal resume', async () => {
  const h = setup()
  await h.enter()
  const report = { role: 'toolResult', toolName: 'task', content: [] }
  const messages = [report]
  h.emit('context', { messages })
  await h.setModel(h.model)
  h.emit('before_agent_start', { reason: 'revive', systemPrompt: [] })
  const resumed = h.emit('context', { messages })
  expect(resumed.messages).toEqual([report, expect.objectContaining({ role: 'developer', synthetic: true })])
  expect(resumed.messages[1].content).toContain('sidekick_todo')
  expect(h.emit('context', { messages: [report] })).toBeUndefined()
})

it.each(['session_clear', 'session_switch', 'orchestrator'])('drops exit guidance on %s', async (event) => {
  const h = setup()
  await h.enter()
  h.emit('context', { messages: [] })
  if (event === 'orchestrator') {
    await h.setModel({ provider: 'orchestrator', id: 'auto' })
    expect(h.emit('context', { messages: [] })).toBeUndefined()
  } else await h.emit(event)
  await h.setModel(h.model)
  expect(h.emit('context', { messages: [] })).toBeUndefined()
})

it('checks open Lead todos on delivery without counting waits, errors, dispatch or steering', async () => {
  const h = setup()
  await h.command()
  const result = (toolName: string, details = {}, isError = false, input = {}) =>
    h.emit('tool_result', { toolName, details, isError, input, content: [] })
  const wait = (status: string, type = 'task') => result('wait', { jobs: [{ type, status }] })
  const open = { phases: [{ tasks: [{ status: 'completed' }] }, { tasks: [{ status: 'pending' }] }] }
  expect(wait('completed')).toBeUndefined()
  result('todo', open)
  for (let i = 0; i < 9; i++) expect(result('read')).toBeUndefined()
  expect(result('task', { async: { jobId: 'Review' } })).toBeUndefined()
  expect(result('write', {}, false, { path: 'agent://Sidekick' })).toBeUndefined()
  expect(result('read', {}, true)).toBeUndefined()
  expect(wait('completed', 'bash')).toBeUndefined()
  expect(wait('running')).toBeUndefined()
  expect(result('todo', { ...open, op: 'view' })).toBeUndefined()
  expect(result('read')?.additionalContext).toContain('todo')
  expect(wait('completed')?.additionalContext).toContain('todo')
  result('todo', { phases: [], uncommitted: 'stale' })
  expect(result('task', { results: [{ exitCode: 0, agent: 'reviewer' }] })?.additionalContext).toContain(
    'todo',
  )
  result('todo', { phases: [{ tasks: [{ status: 'completed' }, { status: 'abandoned' }] }] })
  expect(wait('completed')).toBeUndefined()
  result('todo', open)
  h.emit('session_clear')
  expect(wait('completed')).toBeUndefined()
})

it('restarts the Lead todo reminder count on each new user message', async () => {
  const h = setup()
  await h.command()
  const read = () =>
    h.emit('tool_result', { toolName: 'read', details: {}, isError: false, input: {}, content: [] })
  h.emit('tool_result', {
    toolName: 'todo',
    details: { phases: [{ tasks: [{ status: 'pending' }] }] },
    isError: false,
    input: {},
    content: [],
  })
  for (let i = 0; i < 9; i++) expect(read()).toBeUndefined()
  h.emit('message_start', { message: { role: 'user' } })
  for (let i = 0; i < 9; i++) expect(read()).toBeUndefined()
  expect(read()?.additionalContext).toContain('todo')
  for (let i = 0; i < 9; i++) expect(read()).toBeUndefined()
  h.emit('message_start', { message: { role: 'custom', customType: 'async-result' } })
  expect(read()?.additionalContext).toContain('todo')
})

it('restores open native milestones only for a Fusion Lead on the current branch', async () => {
  const h = setup()
  await h.command()
  const delivered = () =>
    h.emit('tool_result', {
      toolName: 'wait',
      content: [],
      details: { jobs: [{ type: 'task', status: 'completed' }] },
    })
  h.entries.push({
    type: 'message',
    message: {
      role: 'toolResult',
      toolName: 'todo',
      details: { phases: [{ tasks: [{ status: 'in_progress' }] }] },
    },
  })
  await h.emit('session_start')
  expect(delivered()?.additionalContext).toContain('todo')
  await h.setModel(h.model)
  expect(delivered()).toBeUndefined()
  await h.setModel(h.auto)
  h.entries.length = 0
  h.emit('session_branch')
  expect(delivered()).toBeUndefined()
})

it.each([true, false])(
  'preserves the first reminder after reviewer and wait, history=%s',
  async (history) => {
    const h = setup()
    await h.command()
    if (history) h.pi.appendEntry('omp-fusion-lite.child', { id: 'Partner42', sidekick: 'magpie/worker' })
    await h.emit('session_start')
    h.prompt()
    h.emit('turn_start')
    h.emit('message_start', { message: { role: 'user' } })
    h.end({ async: { jobId: 'Review' }, progress: [{ index: 0, agent: 'reviewer', id: 'Review' }] })
    h.emit('turn_start')
    h.spawn(0, 'reviewer')
    await h.emit('tool_call', { toolName: 'wait', input: {} })
    h.emit('tool_result', { toolName: 'wait', input: {}, content: [] })
    h.emit('turn_start')
    expect(
      h.emit('tool_call', { toolName: 'edit', input: { paths: ['docs/plans/p.md', 'agent://Review'] } }),
    ).toBeUndefined()
    expect(h.projectWrite()).toMatchObject({
      block: true,
      reason: expect.stringContaining(history ? 'agent://Partner42' : 'fusion-sidekick'),
    })
    expect(
      h.emit('tool_call', { toolName: 'edit', input: { paths: ['docs/plans/p.md', 'src/b.cpp'] } }).block,
    ).toBe(true)
    h.emit('turn_start')
    expect(h.projectWrite()).toBeUndefined()
    h.emit('message_start', { message: { role: 'user' } })
    expect(h.projectWrite().block).toBe(true)
  },
)

it('does not count an unmatched receipt or failed first message as a handoff', async () => {
  const h = setup()
  await h.command()
  h.spawn()
  h.end({ progress: [{ index: 0, agent: 'reviewer', id: 'Review' }] })
  expect(h.projectWrite()?.block).toBe(true)
  h.spawn()
  h.end({ async: { jobId: 'Partner42' } })
  h.emit('turn_start')
  h.emit('message_start', { message: { role: 'user' } })
  h.emit('tool_result', { toolName: 'write', input: { path: 'agent://Partner42' }, isError: true })
  expect(h.projectWrite()?.reason).toContain('agent://Partner42')
})

it('redirects the whole first edit batch once per request, without trapping the Lead', async () => {
  const h = setup()
  const write = (path: string) => h.emit('tool_call', { toolName: 'write', input: { path } })
  expect(write('src/a.cpp')).toBeUndefined()
  await h.command()
  for (const path of ['agent://Reviewer', 'local://design.md', 'docs/superpowers/plans/design.md'])
    expect(write(path)).toBeUndefined()
  expect(
    h.emit('tool_call', { toolName: 'edit', input: { paths: ['docs/plans/a.md', 'tests/test.cpp'] } }).reason,
  ).toContain('fusion-sidekick')
  expect(write('src/a.cpp').block).toBe(true)
  h.emit('turn_start')
  expect(write('src/a.cpp')).toBeUndefined()
  h.emit('message_start', { message: { role: 'user' } })
  expect(write('src/b.cpp').block).toBe(true)
  await h.command('off')
  expect(write('src/b.cpp')).toBeUndefined()
})

it('protects a running writer and redirects subsequent requests to the existing partner', async () => {
  const h = setup()
  await h.command()
  const edit = () => h.emit('tool_call', { toolName: 'edit', input: { path: 'tests/test.cpp' } })
  h.spawn()
  expect(edit().block).toBe(true)
  h.end({ async: { jobId: 'Builder' } })
  h.running.push({ type: 'task', agentId: 'Builder' })
  h.emit('turn_start')
  expect(edit().block).toBe(true)
  h.running.length = 0
  expect(edit()).toBeUndefined()
  h.emit('message_start', { message: { role: 'user' } })
  expect(edit().reason).toContain('agent://Builder')
  h.emit('tool_result', { toolName: 'write', input: { path: 'agent://Builder' }, content: [], isError: true })
  h.emit('turn_start')
  expect(edit()).toBeUndefined()
})

it('allows takeover after a failed dispatch and skips the reminder without task access', async () => {
  const h = setup()
  await h.command()
  const edit = () => h.emit('tool_call', { toolName: 'edit', input: { path: 'app.ts' } })
  h.spawn()
  h.end({}, true)
  expect(edit()).toBeUndefined()
  h.emit('message_start', { message: { role: 'user' } })
  await h.pi.setActiveTools(['edit'])
  expect(edit()).toBeUndefined()
})
it('permits direct work offline and when the worker disappears', async () => {
  const h = setup()
  await h.command()
  process.argv.push('--offline')
  try {
    expect(h.spawn().block).toBe(true)
    expect(h.projectWrite()).toBeUndefined()
  } finally {
    process.argv.pop()
  }
  h.models.pop()
  expect(h.projectWrite()).toBeUndefined()
})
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
it('lets only an exact proc kill write reach host validation without using the reminder', async () => {
  const h = setup()
  await h.command()
  const write = (path: string) => h.emit('tool_call', { toolName: 'write', input: { path } })
  expect(write('proc://Build-1/kill')).toBeUndefined()
  expect(write('proc://Sidekick-2-2/kill')).toBeUndefined()
  expect(h.projectWrite()?.block).toBe(true)
  expect(h.projectWrite()?.reason).toContain('use task')

  for (const path of [
    'proc://Build-1',
    'proc://Build-1/streams',
    'proc://Build-1/mode',
    'proc://Build-1/../kill',
    'proc://../kill',
    'proc://Build-1/kill?x=1',
    'proc://Build-1/kill ',
    ' proc://Build-1/kill',
    'proc://Build-1/kill/extra',
    'proc://a/b/kill',
    'proc:///kill',
    'PROC://Build-1/kill',
    'procx://Build-1/kill',
  ])
    expect(write(path)?.block).toBe(true)
  expect(
    h.emit('tool_call', {
      toolName: 'edit',
      input: { paths: ['proc://Build-1/kill'] },
    })?.block,
  ).toBe(true)
  expect(
    h.emit('tool_call', {
      toolName: 'edit',
      input: { paths: ['proc://Build-1/kill', 'src/a.ts'] },
    })?.block,
  ).toBe(true)
})

it('passes an exact proc kill write while the partner is busy', async () => {
  const h = setup()
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Build-1' } })
  h.running.push({ type: 'task', agentId: 'Build-1' })
  expect(h.projectWrite()?.block).toBe(true)
  expect(h.emit('tool_call', { toolName: 'write', input: { path: 'proc://Build-1/kill' } })).toBeUndefined()
  expect(h.projectWrite()?.block).toBe(true)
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
it('reserves the first writer across a batch and concurrent calls until delivery', async () => {
  const h = setup()
  await h.command()
  expect(h.spawn().model).toEqual(['magpie/worker'])
  expect(h.spawn(1)?.block).toBe(true)
  expect(h.spawn(2, 'reviewer')).toBeUndefined()
  const other = () =>
    h.emit('before_subagent_spawn', { agent: 'fusion-sidekick', parentToolCallId: 'd', itemIndex: 0 })
  expect(other()?.block).toBe(true)
  const row = { index: 0, agent: 'fusion-sidekick', id: 'First', status: 'running' }
  h.emit('tool_execution_update', {
    toolName: 'task',
    toolCallId: 'c',
    partialResult: { details: { progress: [row] } },
  })
  await h.command('restart')
  expect(h.prompt()[1]).toContain('agent://First')
  h.running.push({ type: 'task', agentId: 'First' })
  h.end({ async: { jobId: 'First' }, progress: [row, { ...row, index: 1, id: 'Second' }] })
  expect(other()?.block).toBe(true)
  expect(h.prompt()[1]).toContain('agent://First')
  h.running.length = 0
  expect(other().model).toEqual(['magpie/worker'])
})

it('handles native async end before pre-spawn and rolls back failed progress', async () => {
  const h = setup()
  await h.command()
  const row = { index: 0, agent: 'fusion-sidekick', id: 'Native' }
  h.end({ async: { jobId: 'Native' }, progress: [{ ...row, status: 'pending' }] })
  h.spawn()
  const update = (status: string) =>
    h.emit('tool_execution_update', {
      toolName: 'task',
      toolCallId: 'c',
      partialResult: { details: { progress: [{ ...row, status }] } },
    })
  update('running')
  expect(h.projectWrite().block).toBe(true)
  update('failed')
  expect(h.prompt()[1]).not.toContain('agent://Native')
  await h.emit('session_start')
  expect(h.prompt()[1]).not.toContain('agent://Native')
  expect(h.spawn().model).toEqual(['magpie/worker'])
  update('completed')
  expect(h.projectWrite()).toBeUndefined()
  h.entries.length = 0
  h.emit('session_branch')
  update('running')
  expect(h.prompt()[1]).not.toContain('agent://Native')
})

it('does not infer a writer from the sole job remaining in a mixed batch', async () => {
  const h = setup()
  await h.command()
  h.spawn()
  h.spawn(1, 'reviewer')
  h.end({ async: { jobId: 'Review', jobIds: ['Review'] } })
  expect(h.prompt()[1]).not.toContain('agent://Review')
  expect(h.projectWrite()?.block).toBe(true)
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

it.each(['session_clear', 'reset boundary on restore'])(
  'drops the cleared partner, late receipts and recovery budget on %s',
  async (kind) => {
    const h = setup()
    await h.command()
    h.spawn()
    h.end({ async: { jobId: 'Partner42' } })
    h.ctx.ui.select.mockResolvedValueOnce('off').mockResolvedValueOnce('on')
    await h.command('ui')
    h.entries.push({ type: 'reset_boundary' })
    await h.emit(kind === 'session_clear' ? 'session_clear' : 'session_start')
    expect(h.prompt().join(' ')).not.toContain('agent://Partner42')
    expect(h.ctx.ui.setStatus.mock.calls.at(-1)?.[1]).toBeUndefined()
    await h.cmd('fusion', 'status')
    expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('ID —')
    // A receipt for the cleared dispatch must not resurrect the partner.
    h.emit('tool_execution_update', {
      toolName: 'task',
      toolCallId: 'c',
      partialResult: { details: { progress: [{ index: 0, agent: 'fusion-sidekick', id: 'Late' }] } },
    })
    expect(h.prompt().join(' ')).not.toContain('agent://Late')
    expect(h.spawn().model).toEqual(['magpie/worker'])
  },
)
it('forgets a retired Sidekick when its context is cleared', async () => {
  const h = setup()
  await h.command()
  h.spawn()
  h.end({ async: { jobId: 'Old' } })
  h.entries.push({
    type: 'custom',
    customType: 'omp-fusion-lite.recovery',
    data: { enabled: true, retired: ['Old'], phase: 'halted' },
  })
  await h.emit('session_start')
  const send = () => h.emit('tool_call', { toolName: 'write', input: { path: 'agent://Old' } })
  expect(send().block).toBe(true)
  expect(h.spawn().block).toBe(true)
  h.entries.push({ type: 'reset_boundary' })
  await h.emit('session_start')
  expect(send()).toBeUndefined()
  expect(h.spawn().model).toEqual(['magpie/worker'])
})
