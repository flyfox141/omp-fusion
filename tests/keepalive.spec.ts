import { it, expect, vi, beforeEach, afterEach } from 'vitest'
import { host } from './host.js'
import { registerKeepalive } from '../src/keepalive.js'
import fusion from '../src/index.js'
it('cancels an in-flight ping through the main command', async () => {
  const h = host()
  fusion(h.pi)
  h.ctx.runEphemeralTurn.mockImplementationOnce(() => new Promise(() => {}))
  await h.cmd('keepalive', 'on 60')
  h.emit('message_end', { message: { role: 'assistant', usage: { cacheRead: 1 } } })
  h.emit('tool_execution_start', { toolCallId: '1' })
  await tick(60)
  await h.cmd('keepalive', 'off')
  expect(h.ctx.runEphemeralTurn.mock.calls[0][0].signal?.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})
function setup() {
  const h = host(),
    status = registerKeepalive(h.pi)
  const reply = (cacheRead = 50) =>
    h.emit('message_end', { message: { role: 'assistant', stopReason: 'toolUse', usage: { cacheRead } } })
  const start = () => h.emit('tool_execution_start', { toolCallId: 'x', toolName: 'bash' })
  return {
    ...h,
    status,
    reply,
    start,
    ping: h.ctx.runEphemeralTurn,
    on: (args = 'on') => h.cmd('keepalive', args),
  }
}
const tick = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)
it('off wins over an older confirmation without losing paid usage', async () => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  await tick(285)
  let accept!: (value: boolean) => void
  h.ctx.ui.confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => (accept = resolve)))
  const pending = h.on('on 60')
  await h.on('off')
  accept(true)
  await pending
  h.reply()
  h.start()
  await tick(300)
  expect(h.ping).toHaveBeenCalledTimes(1)
  expect(h.status()).toContain('0.0100')
})
it('keeps a timer for the second tool, cancelling only when both finish', async () => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  h.emit('tool_execution_start', { toolCallId: 'y' })
  h.emit('tool_execution_end', { toolCallId: 'x' })
  await tick(285)
  expect(h.ping).toHaveBeenCalledTimes(1)
  h.emit('tool_execution_end', { toolCallId: 'y' })
  await tick(285)
  expect(h.ping).toHaveBeenCalledTimes(1)
})
it.each(['error', 'aborted'])('ignores a %s response even with cached tokens', async (stopReason) => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  h.emit('message_end', { message: { role: 'assistant', stopReason, usage: { cacheRead: 300 } } })
  await tick(300)
  expect(h.ping).not.toHaveBeenCalled()
})
it('counts late billing without reviving cancelled work', async () => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  let release!: () => void
  h.ping.mockImplementationOnce(async (o) => {
    await new Promise<void>((resolve) => (release = resolve))
    const msg = { usage: { cacheRead: 16, cost: { total: 0.023 } } }
    o.onUsage?.(msg as any)
    return { replyText: 'OK', assistantMessage: msg }
  })
  await tick(285)
  await h.on('off')
  release()
  await tick(600)
  expect(h.status()).toContain('0.0230')
  expect(h.ping).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
it.each(['session_tree', 'session_branch'])('drops authorization on %s', async (event) => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  h.emit(event)
  await tick(300)
  expect(h.ping).not.toHaveBeenCalled()
  expect(h.status()).toContain('off')
})
it('does not present unknown spend as free after a failed request', async () => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  h.ping.mockRejectedValueOnce(Error('connection lost'))
  await tick(285)
  expect(h.status()).toContain('cost unknown')
})
it.each(['session_switch', 'session_clear', 'model'])('aborts in-flight requests on %s', async (event) => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  h.ping.mockImplementationOnce(() => new Promise(() => {}))
  await tick(285)
  if (event === 'model') h.model.id = 'next'
  else h.emit(event)
  await tick(1)
  expect(h.ping.mock.calls[0][0].signal?.aborted).toBe(true)
  expect(h.status()).toContain('off')
  expect(vi.getTimerCount()).toBe(0)
})
it.each(['session_shutdown', 'session_switch', 'session_clear'])(
  'rejects a late confirmation after %s',
  async (event) => {
    const h = setup()
    let accept!: (v: boolean) => void
    h.ctx.ui.confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => (accept = resolve)))
    const decision = h.on()
    h.emit(event)
    accept(true)
    await decision
    expect(h.status()).toContain('off')
  },
)
it('preserves failure diagnostics across subsequent idle and status events', async () => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  h.ping.mockRejectedValueOnce(Error('offline'))
  await tick(285)
  h.emit('tool_execution_end', { toolCallId: 'x' })
  h.emit('agent_end')
  h.emit('input', { text: '/keepalive' })
  await h.on('')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('keepalive failed')
})
it('requires explicit consent and preserves prior interval on bad input', async () => {
  const h = setup()
  expect(h.status()).toContain('off')
  h.ctx.ui.confirm.mockResolvedValueOnce(false)
  await h.on()
  expect(h.status()).toContain('off')
  for (const [seconds, want] of [
    [59, 285],
    [60, 60],
    [3540, 3540],
    [3541, 3540],
  ]) {
    await h.on('on ' + seconds)
    expect(h.status()).toContain(want + 's')
  }
  expect(h.ctx.ui.confirm).toHaveBeenCalledTimes(3)
  await h.on('off')
  expect(h.status()).toContain('off')
})
it.each(['default', 'refused', 'no hit', 'idle', 'other', 'sub', 'headless'])(
  'no spend when %s',
  async (reason) => {
    const h = setup()
    if (reason === 'refused') h.ctx.ui.confirm.mockResolvedValue(false)
    if (reason === 'other') h.model.provider = 'anthropic'
    if (reason === 'sub') h.ctx.agent.kind = 'sub'
    if (reason === 'headless') h.ctx.hasUI = false
    if (reason !== 'default') await h.on()
    h.reply(reason === 'no hit' ? 0 : 1)
    if (reason !== 'idle') h.start()
    await tick(300)
    expect(h.ping).not.toHaveBeenCalled()
  },
)
it('schedules a single managed timer only while working', async () => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  h.start()
  expect(vi.getTimerCount()).toBe(1)
  h.emit('tool_execution_end', { toolCallId: 'x' })
  expect(vi.getTimerCount()).toBe(0)
})
it.each([[32100, 1], [94999, 1], [95000, 2]])('checks prefix coverage at %i tokens', async (cacheRead, calls) => {
  const h = setup()
  await h.on()
  h.emit('message_end', { message: { role: 'assistant', usage: { cacheRead: 40000, cacheWrite: 60000 } } })
  h.ping.mockResolvedValueOnce({ replyText: 'OK', assistantMessage: { usage: { cacheRead, cost: { total: 0.01 } } } })
  h.start()
  await tick(570)
  expect(h.ping).toHaveBeenCalledTimes(calls)
})

it('stops gradual erosion against the largest prefix and resets on a new reply', async () => {
  const h = setup()
  await h.on()
  h.reply(100)
  for (const cacheRead of [100, 96, 92]) {
    h.ping.mockResolvedValueOnce({ replyText: 'OK', assistantMessage: { usage: { cacheRead, cost: { total: 0 } } } })
  }
  h.start()
  await tick(285 * 4)
  expect(h.ping).toHaveBeenCalledTimes(3)
  h.reply(50)
  await tick(285 * 2)
  expect(h.ping).toHaveBeenCalledTimes(5)
})

it('uses the reported hour tier from dispatch and yields to native warming', async () => {
  const h = setup()
  await h.on()
  h.emit('message_end', { message: { role: 'assistant', timestamp: Date.now() - 10000,
    usage: { cacheRead: 50, cacheWrite: 50, cttl: { ephemeral1h: 50 } } } })
  h.start()
  await tick(3529)
  expect(h.ping).not.toHaveBeenCalled()
  await tick(1)
  expect(h.ping).toHaveBeenCalledTimes(1)
  h.emit('cache_warming_decision', { action: 'warm', method: 'replay' })
  await tick(3600)
  expect(h.ping).toHaveBeenCalledTimes(1)
  expect(h.status()).toContain('native')
})

it('does not pay for expired or uneconomical prefixes', async () => {
  const h = setup()
  await h.on()
  h.start()
  const usage = { cacheRead: 80, cacheWrite: 20, cttl: { ephemeral5m: 20 } }
  h.emit('message_end', { message: { role: 'assistant', timestamp: Date.now() - 301000, usage } })
  await tick(310)
  expect(h.ping).not.toHaveBeenCalled()
  h.emit('message_end', { message: { role: 'assistant', timestamp: Date.now(),
    usage: { ...usage, cost: { cacheRead: 0.08, cacheWrite: 0.03 } } } })
  await tick(300)
  expect(h.ping).not.toHaveBeenCalled()
})

it('honors an explicit interval and caps cumulative refresh spending', async () => {
  const h = setup()
  await h.on('on 60')
  h.emit('message_end', { message: { role: 'assistant', timestamp: Date.now(), usage: {
    cacheRead: 50, cacheWrite: 50, cttl: { ephemeral1h: 50 }, cost: { cacheRead: 0.001, cacheWrite: 0.010 },
  } } })
  h.start()
  await tick(60)
  expect(h.ping).toHaveBeenCalledTimes(1)
  await tick(120)
  expect(h.ping).toHaveBeenCalledTimes(1)
  expect(h.status()).toContain('savings exhausted')
})

it('never shortens an explicit interval to beat a short tier', async () => {
  const h = setup()
  await h.on('on 600')
  h.emit('message_end', { message: { role: 'assistant', timestamp: Date.now(), usage: {
    cacheRead: 10, cacheWrite: 20, cttl: { ephemeral1h: 10, ephemeral5m: 10 },
  } } })
  h.start()
  await tick(650)
  expect(h.ping).not.toHaveBeenCalled()
})

it('accounts once, waits 285s and caps each round', async () => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  await tick(284)
  expect(h.ping).not.toHaveBeenCalled()
  await tick(1)
  expect(h.ping).toHaveBeenCalledTimes(1)
  await tick(4000)
  expect(h.ping).toHaveBeenCalledTimes(11)
  expect(h.status()).toContain('0.1100')
  expect(h.status()).toContain('1100')
})
it.each([
  'off',
  'model',
  'session_compact',
  'auto_compaction_start',
  'session_shutdown',
  'input',
  'message_start',
])('cancels on %s', async (event) => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  if (event === 'off') await h.on('off')
  else if (event === 'model') h.model.id = 'changed'
  else h.emit(event, { message: { role: 'assistant' } })
  await tick(300)
  expect(h.ping).not.toHaveBeenCalled()
})
it.each(['miss', 'error', 'unexpected', 'timeout'])('halts on %s', async (reason) => {
  const h = setup()
  await h.on()
  h.reply()
  h.start()
  let finish!: () => void
  const result = {
    replyText: reason === 'unexpected' ? 'bad' : 'OK',
    assistantMessage: { usage: { cacheRead: reason === 'miss' ? 0 : 1, cost: { total: 0 } } },
  }
  h.ping.mockImplementationOnce(async () => {
    if (reason === 'timeout') await new Promise<void>((resolve) => (finish = resolve))
    if (reason === 'error') throw Error('offline')
    return result
  })
  await tick(320)
  finish?.()
  await tick(500)
  expect(h.ping).toHaveBeenCalledTimes(1)
  if (reason === 'timeout') expect(h.ping.mock.calls[0][0].signal?.aborted).toBe(true)
})
it('replaces the previous deadline and follows a background task', async () => {
  const h = setup()
  await h.on()
  h.running.push({ type: 'task' })
  h.reply()
  await tick(250)
  h.reply()
  h.emit('agent_end')
  await tick(35)
  expect(h.ping).not.toHaveBeenCalled()
  await tick(250)
  expect(h.ping).toHaveBeenCalledTimes(1)
  h.running.length = 0
  await tick(300)
  expect(h.ping).toHaveBeenCalledTimes(1)
})
