import { bi } from './preferences.js'
import { lifetime } from './cache.js'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

export function registerKeepalive(pi: ExtensionAPI, fusionLead?: () => string | undefined) {
  function route(ctx: ExtensionContext) {
    const model = ctx.models.current()
    if (model?.provider === 'fusion') {
      const lead = fusionLead?.()
      return lead && lead + ' (fusion/auto)'
    }
    return model && model.provider + '/' + model.id
  }
  let enabled: string | undefined
  let generation = 0
  // Revoking a dialog must not discard usage from an already billed request.
  let consentVersion = 0
  let seconds = 285,
    attempts = 0,
    cached = 0,
    usd = 0,
    priced = true
  let reason = () => bi('未开启', 'not enabled'),
    lastStop: (() => string) | undefined
  const status = () =>
    [
      enabled ?? bi('保活关闭', 'Keepalive off'),
      (key ? interval : seconds) + 's',
      attempts + bi(' 次', ' requests'),
      bi('缓存读取 ', 'Cache read ') + cached,
      priced ? '$' + usd.toFixed(4) : bi('费用未知', 'cost unknown'),
      reason(),
      lastStop && lastStop() !== reason() ? bi('上次停止 ', 'Last stop: ') + lastStop() : '',
    ]
      .filter(Boolean)
      .join(' · ')

  const tools = new Set<string>()
  let timer: ReturnType<ExtensionContext['setTimeout']> | undefined
  let active: AbortController | undefined
  let prefixTokens = 0
  let customInterval = false, interval = seconds, expiresAt = 0, ttl = 0
  let savings = 0, spent = 0, nextCost = 0
  let key = '',
    due = 0,
    count = 0
  function stop(ctx: ExtensionContext, why: () => string) {
    if (timer !== undefined) ctx.clearTimer(timer)
    timer = undefined
    active?.abort()
    active = undefined
    if (key) lastStop = why
    key = ''
    reason = why
  }
  function waiting(ctx: ExtensionContext) {
    return tools.size > 0 || ctx.getAsyncJobSnapshot()?.running.some((job) => job.type === 'task')
  }
  function eligible(ctx: ExtensionContext) {
    if (!enabled) return false
    if (enabled !== route(ctx)) {
      enabled = undefined
      stop(ctx, () => bi('模型切换', 'model changed'))
    }
    if (key && expiresAt && Date.now() >= expiresAt)
      stop(ctx, () => bi('缓存预计已过期', 'cache estimated expired'))
    if (key && spent + nextCost >= savings)
      stop(ctx, () => bi('预计保活费用已达节省上限', 'estimated savings exhausted'))
    return !!enabled && !!key && waiting(ctx)
  }
  async function ping(ctx: ExtensionContext) {
    const controller = new AbortController()
    active = controller
    const timeout = ctx.setTimeout(() => {
      if (active === controller) stop(ctx, () => bi('超时', 'timeout'))
    }, 30000)
    // OMP has no model-change hook. Observe the live route only during paid work.
    const watch = ctx.setInterval(() => {
      if (active !== controller) return
      if (route(ctx) !== enabled) {
        enabled = undefined
        stop(ctx, () => bi('模型切换', 'model changed'))
      } else if (!waiting(ctx)) stop(ctx, () => bi('等待结束', 'wait ended'))
    }, 500)
    const cleanup = () => {
      ctx.clearTimer(timeout)
      ctx.clearTimer(watch)
    }
    controller.signal.addEventListener('abort', cleanup, { once: true })
    count++
    attempts++
    let billed = false
    let charge = 0
    const sentAt = Date.now()
    const session = generation
    try {
      const result = await ctx.runEphemeralTurn!({
        promptText: 'Reply OK',
        signal: controller.signal,
        conversationKey: key,
        onUsage({ usage }) {
          if (session !== generation) return
          if (billed) attempts++
          billed = true
          cached += usage?.cacheRead ?? 0
          if (typeof usage?.cost?.total === 'number') {
            usd += usage.cost.total
            charge += usage.cost.total
          } else priced = false
        },
      })
      if (active !== controller) return
      const usage = result.assistantMessage.usage
      if (result.replyText.trim() !== 'OK' || !(usage?.cacheRead > 0))
        return stop(ctx, () => bi('保活未命中或回复异常', 'cache miss or unexpected reply'))
      // A short shared prefix can still leave most of a long prompt billed as a fresh write.
      if (usage.cacheRead < prefixTokens * 0.95)
        return stop(ctx, () => bi('缓存前缀复用不足 95%', 'less than 95% of cached prefix reused'))
      prefixTokens = Math.max(prefixTokens, usage.cacheRead + (usage.cacheWrite ?? 0))
      if (count >= 11) return stop(ctx, () => bi('达到上限', 'limit reached'))
      active = undefined
      spent += charge
      nextCost = Math.max(nextCost, charge)
      ttl = lifetime(usage.cttl) ?? ttl
      planNext(ctx, sentAt)
      if (!key) return
      reason = () => bi('保活已命中', 'keepalive hit')
      schedule(ctx)
    } catch {
      if (active === controller) stop(ctx, () => bi('保活失败', 'keepalive failed'))
    } finally {
      if (!billed && session === generation) priced = false
      if (!controller.signal.aborted) cleanup()
    }
  }
  function planNext(ctx: ExtensionContext, sentAt: number) {
    interval = !customInterval && ttl === 3600 ? 3540 : seconds
    expiresAt = ttl ? sentAt + ttl * 1000 : 0
    due = sentAt + interval * 1000
    if (expiresAt && due >= expiresAt)
      stop(ctx, () => bi('保活间隔超过缓存有效期', 'interval reaches cache expiry'))
  }
  // Leave the host's decision untouched. Cancel only our own round.
  pi.on('cache_warming_decision', (event, ctx) => {
    if (key && (event.action === 'warm' || event.action === 'compact'))
      stop(ctx, () => bi('由 OMP 原生机制处理', 'native OMP cache decision'))
  })
  function schedule(ctx: ExtensionContext) {
    if (!eligible(ctx) || timer !== undefined || active) return
    timer = ctx.setTimeout(
      () => {
        timer = undefined
        if (!eligible(ctx)) {
          if (key) stop(ctx, () => bi('等待结束', 'wait ended'))
          return
        }
        void ping(ctx)
      },
      Math.max(0, due - Date.now()),
    )
  }
  pi.on('message_end', ({ message }, ctx) => {
    if (!enabled || message.role !== 'assistant') return
    stop(ctx, () => bi('未命中缓存', 'cache miss'))
    if (message.stopReason === 'error' || message.stopReason === 'aborted' || !(message.usage?.cacheRead > 0))
      return
    const { cacheRead, cacheWrite, input, cost, cttl } = message.usage
    prefixTokens = cacheRead + (cacheWrite ?? 0)
    // Use observed unit prices only when both buckets have a price. Unknown prices retain the request cap.
    const readRate = cost?.cacheRead / cacheRead
    const missRate = cacheWrite ? cost?.cacheWrite / cacheWrite : cost?.input / input
    const known = Number.isFinite(missRate) && missRate > 0 && Number.isFinite(readRate)
    savings = known ? (missRate - readRate) * prefixTokens : Infinity
    nextCost = known ? readRate * prefixTokens : 0
    spent = 0
    key = crypto.randomUUID()
    count = 0
    ttl = lifetime(cttl) ?? 0
    planNext(ctx, ttl && message.timestamp ? message.timestamp : Date.now())
    if (!key) return
    reason = () => bi('已命中缓存', 'cache hit')
    schedule(ctx)
  })
  pi.on('tool_execution_start', ({ toolCallId }, ctx) => {
    if (!enabled) return
    tools.add(toolCallId)
    schedule(ctx)
  })
  pi.on('tool_execution_end', ({ toolCallId }, ctx) => {
    tools.delete(toolCallId)
    if (!enabled) return
    if (!waiting(ctx)) stop(ctx, () => bi('工具结束', 'tool finished'))
    else schedule(ctx)
  })
  pi.on('agent_end', (_, ctx) => {
    tools.clear()
    if (!enabled) return
    if (waiting(ctx)) schedule(ctx)
    else stop(ctx, () => bi('空闲', 'idle'))
  })
  pi.on('message_start', ({ message }, ctx) => {
    if (enabled && message.role === 'assistant') stop(ctx, () => bi('主模型生成中', 'Lead generating'))
  })
  function cancel(ctx: ExtensionContext, why: () => string) {
    tools.clear()
    if (enabled) stop(ctx, why)
  }
  pi.on('input', ({ text }, ctx) => {
    if (text?.trim() !== '/keepalive' && text?.trim() !== '/fusion status')
      cancel(ctx, () => bi('新输入', 'new input'))
  })
  pi.on('auto_compaction_start', (_, ctx) => cancel(ctx, () => bi('压缩', 'compaction')))
  pi.on('session_compact', (_, ctx) => cancel(ctx, () => bi('压缩', 'compaction')))
  function reset(_: unknown, ctx: ExtensionContext) {
    generation++
    consentVersion++
    cancel(ctx, () => bi('会话切换', 'session changed'))
    lastStop = undefined
    enabled = undefined
    attempts = cached = usd = 0
    priced = true
    seconds = 285
    customInterval = false
  }
  pi.on('session_shutdown', reset)
  pi.on('session_switch', reset)
  pi.on('session_clear', reset)
  pi.on('session_branch', reset)
  pi.on('session_tree', reset)

  async function handler(args: string, ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main') return
    const input = args.trim()
    const current = route(ctx)
    if (input === 'off') {
      consentVersion++
      cancel(ctx, () => bi('手动停止', 'manually stopped'))
      enabled = undefined
      reason = () => bi('手动停止', 'manually stopped')
    } else if (input) {
      const match = /^on(?:\s+(\d+))?$/.exec(input)
      const value = Number(match?.[1] ?? 285)
      if (!match || value < 60 || value > 3540)
        return ctx.ui.notify('/keepalive on [60–3540] | off', 'warning')
      if (!ctx.hasUI || !current?.startsWith('magpie/') || !ctx.runEphemeralTurn)
        return ctx.ui.notify(
          bi(
            '当前线路或界面不支持 Magpie 保活',
            'Magpie keepalive is unavailable for this route or interface.',
          ),
          'warning',
        )
      const version = ++consentVersion
      if (
        !(await ctx.ui.confirm(
          bi('启用保活？', 'Enable keepalive?'),
            (match[1] ? bi('每 ', 'Every ') + value + bi(' 秒向 ', ' seconds, send the current context to ')
              : bi('每 285 秒（1 小时缓存为 3540 秒）向 ', 'Every 285s (3540s for the 1h tier), send the current context to ')) +
            current +
            bi(
              ' 发送当前上下文，每轮最多 11 次。可能计费且不命中缓存，Codex 输出无硬上限。',
              '. Up to 11 pings per round. Charges may apply even on cache misses. ' +
                'No hard output cap on Codex.',
            ),
        ))
      )
        return
      if (version !== consentVersion || route(ctx) !== current) return
      cancel(ctx, () => bi('重新设置', 'reconfigured'))
      enabled = current
      seconds = value
      customInterval = !!match[1]
      reason = () => bi('等待缓存命中', 'waiting for cache hit')
    }
    ctx.ui.notify((enabled ? '' : (current ?? bi('无模型', 'no model')) + ' · ') + status(), 'info')
  }
  pi.registerCommand('keepalive', {
    description: bi('Magpie 缓存保活 [on [60–3540] | off]', 'Magpie cache keepalive [on [60–3540] | off]'),
    handler,
  })
  return Object.assign(status, { handler, mode: () => (enabled ? 'on · ' + seconds + 's' : 'off') })
}
