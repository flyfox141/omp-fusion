import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cacheText, helpText, historyText, keepaliveLine, keepaliveRouteText, settingWarning, setupReport, statusText, SUBCOMMANDS, subcommandCompletions } from '../src/commands.js'
import type { KeepaliveRouteView, StatusInput } from '../src/commands.js'
import { created, envelope, TASK } from './helpers.js'
import { reduceAll } from '../src/core/task/reducer.js'
import type { TaskState } from '../src/core/task/state.js'
import { bi, loadSettings, uiPrefs } from '../src/settings.js'
import * as ui from '../src/ui.js'
import { cellWidth, cutCells, livePanel, plainStatus, renderStatus, renderWidget, roundLine, waitCardPresentation, wrapCells } from '../src/ui.js'
import type { StatusView } from '../src/ui.js'

const reduce = (...events: ReturnType<typeof envelope>[]): TaskState => reduceAll([created(TASK, 'c1'), ...events] as never)

/** Runs with the real selector: `language: "zh"` in a fresh fusion.json. The caller's copy returns to English. */
const withChineseCopy = <T>(run: () => T): T => {
  const zh = mkdtempSync(join(tmpdir(), 'fusion-zh-'))
  const empty = mkdtempSync(join(tmpdir(), 'fusion-en-'))
  writeFileSync(join(zh, 'fusion.json'), '{"language":"zh"}')
  loadSettings(zh)
  try { return run() } finally {
    loadSettings(empty)
    rmSync(zh, { recursive: true, force: true })
    rmSync(empty, { recursive: true, force: true })
  }
}

const usage = {
  lead: { requests: 3, input: 1200, output: 80, cacheRead: 600, usd: 0.0123 },
  sidekick: { requests: 5, input: 9000, output: 700, cacheRead: 4000, usd: 0.0031 },
  total: { requests: 8, input: 10200, output: 780, cacheRead: 4600, usd: 0.0154 },
}

describe('Fusion status surfaces', () => {
  const models = { lead: 'workhorse', sidekick: 'deepseek-v4.1-flash' }
  const plain = (view: StatusView): string => plainStatus(renderStatus(view))

  it('between tasks the line names the two models and nobody working; the panel stays empty', () => {
    expect(plain({ models })).toBe('workhorse · deepseek-v4.1-flash')
    expect(renderStatus({ models })).not.toContain('\x1b[1m')
    expect(plain({})).toContain('unconfigured')
    expect(renderWidget({})).toEqual([])
  })

  it('marks each running role with its own marker and elapsed time; both can run at once', () => {
    const neither = renderStatus({ models })
    expect(plainStatus(neither)).toBe('workhorse · deepseek-v4.1-flash')
    expect(neither).not.toContain('\x1b[1m')
    expect(neither).toContain('\x1b[2mworkhorse\x1b[0m')
    expect(neither).toContain('\x1b[2mdeepseek-v4.1-flash\x1b[0m')

    const leadOnly = renderStatus({ models, roles: { lead: { running: true, since: 1_000 } }, now: 5_000, frame: 0 })
    expect(plainStatus(leadOnly)).toBe('⠋ workhorse · 4s · deepseek-v4.1-flash')
    expect(leadOnly).toContain('\x1b[1mworkhorse\x1b[0m')
    expect(leadOnly).not.toContain('\x1b[1mdeepseek-v4.1-flash\x1b[0m')

    const sidekickOnly = renderStatus({ models, roles: { sidekick: { running: true, since: 1_000 } }, now: 66_000, frame: 0 })
    expect(plainStatus(sidekickOnly)).toBe('workhorse · ⠸ deepseek-v4.1-flash · 1m05s')
    expect(sidekickOnly).toContain('\x1b[1mdeepseek-v4.1-flash\x1b[0m')
    expect(sidekickOnly).not.toContain('\x1b[1mworkhorse\x1b[0m')

    // The Lead's timer counts its own current run; the Sidekick's counts its round, untouched by the Lead.
    const both = renderStatus({ models, roles: { lead: { running: true, since: 550_000 }, sidekick: { running: true, since: 2_000 } }, now: 554_000, frame: 0 })
    expect(plainStatus(both)).toBe('⠋ workhorse · 4s · ⠸ deepseek-v4.1-flash · 9m12s')
    expect(both).toContain('\x1b[1mworkhorse\x1b[0m')
    expect(both).toContain('\x1b[1mdeepseek-v4.1-flash\x1b[0m')

    // A validating pass is a marker of its own and hides neither running role.
    const validating = plain({ models, roles: { lead: { running: true, since: 550_000 }, sidekick: { running: true, since: 2_000 } }, now: 554_000, busy: 'validating' })
    expect(validating).toContain('⠋ workhorse · 4s')
    expect(validating).toContain('⠸ deepseek-v4.1-flash · 9m12s')
    expect(validating).toContain('validating')
    withChineseCopy(() => {
      const zh = plain({ models, roles: { lead: { running: true, since: 550_000 }, sidekick: { running: true, since: 2_000 } }, now: 554_000, busy: 'validating' })
      expect(zh).toContain('⠋ workhorse · 4s')
      expect(zh).toContain('⠸ deepseek-v4.1-flash · 9m12s')
      expect(zh).toContain('验收中')
      expect(zh).not.toContain('validating')
      expect(plainStatus(renderStatus({ models }))).toBe('workhorse · deepseek-v4.1-flash')
    })

    const next = plain({ models, roles: { lead: { running: true, since: 1_000 } }, now: 5_000, frame: 4 })
    expect(next).not.toBe(plainStatus(leadOnly))
    expect(next.replace(/^\S /, '')).toBe(plainStatus(leadOnly).replace(/^\S /, ''))
  })

  it('adds only the facts that hold: a pending phase, rework rounds, money spent, another root', () => {
    const state = reduce(envelope('intent/chosen', 2, { intent: 'DELEGATE' }))
    const text = plain({ state, models, usage, reworkRounds: 2, root: 'repo' })
    expect(text).toContain('workhorse · deepseek-v4.1-flash')
    expect(text).not.toContain('planning')
    expect(text).toContain('rework 2')
    expect(text).toContain('$0.015')
    expect(text).toContain('@repo')
    expect(plain({ state: { phase: 'REVIEWING' } as TaskState, models })).toContain('awaiting review')
    expect(plain({ state: { phase: 'FAILED' } as TaskState, models })).toContain('failed')
    expect(plain({ state, models, busy: 'validating' })).toContain('validating')
    expect(plain({ state, models, usage: { ...usage, total: { ...usage.total, requests: 0, usd: 0 } } })).not.toContain('$')
    expect(plain({ state, models, usage: { ...usage, total: { ...usage.total, usd: null } } })).toContain('unknown')
  })

  it('the status line and the live panel are on, the token panel off, unless the settings say otherwise', () => {
    expect(uiPrefs({})).toEqual({ statusBar: true, widget: false, live: true })
    expect(uiPrefs({ lead: 'p/m', ui: { widget: true } })).toEqual({ statusBar: true, widget: true, live: true })
    expect(uiPrefs({ ui: { statusBar: false, live: false } })).toEqual({ statusBar: false, widget: false, live: false })
  })

  it('live panel: header, marks, newest at the bottom, cut to the width', () => {
    const lines = livePanel({
      sidekick: 'deepseek-v4.1-flash', round: 2, steps: { spent: 34, limit: 150 }, since: 1_000, now: 73_000, frame: 3, width: 80,
      calls: [
        { tool: 'bash', summary: 'pnpm typecheck', state: 'ok', durationMs: 3_200 },
        { tool: 'read', summary: 'src/coordinator.ts:325-348', state: 'ok', durationMs: 12 },
        { tool: 'bash', summary: 'npm test', state: 'error', durationMs: 12_400 },
        { tool: 'edit', summary: 'src/coordinator.ts', state: 'running' },
      ],
    })
    const text = lines.map(plainStatus)
    expect(text[0]).toBe('Sidekick · deepseek-v4.1-flash · round 2 · steps 34/150 · 1m12s')
    expect(text[1]).toMatch(/^ bash\s+pnpm typecheck\s+3\.2s$/)
    expect(text[2]).toContain(' read')
    expect(text[3]).toContain(' bash')
    expect(lines[3]).toContain('\x1b[31m')
    expect(text[4]).toMatch(/ edit\s+src\/coordinator\.ts$/)
    expect(text[4]).not.toContain('')
    expect(text[4]).not.toContain('')
    expect(text.at(-1)).toContain('edit')
    expect(text.every(line => cellWidth(line) <= 80)).toBe(true)
    const narrow = livePanel({ width: 24, calls: [{ tool: 'bash', summary: 'x'.repeat(100), state: 'ok', durationMs: 1 }] })
    expect(narrow.map(plainStatus).every(line => cellWidth(line) <= 24)).toBe(true)
    // A wide character takes two cells: the row still fits and keeps its duration.
    const cjk = livePanel({
      width: 40,
      calls: [{ tool: 'yield', summary: '完成全部三项需求：新增三个模块并配好单元测试，验收命令在沙盒里通过', state: 'ok', durationMs: 100 }],
    })
    const row = plainStatus(cjk[1])
    expect(cellWidth(row)).toBeLessThanOrEqual(40)
    expect(row).toContain('完成全部三项需求')
    expect(row.endsWith('  0.1s')).toBe(true)
    expect(cutCells('中文ab', 5)).toBe('中文a')
  })

  it('the line a finished wait keeps: the Sidekick, its calls, its time and how the round ended', () => {
    expect(roundLine({ calls: 6, seconds: 23.4, ended: 'settled' })).toBe('Sidekick · 6 calls · waited 23s · delivered')
    expect(roundLine({ calls: 1, seconds: 72, ended: 'interrupted' })).toBe('Sidekick · 1 call · waited 1m12s · interrupted')
    withChineseCopy(() => {
      expect(roundLine({ calls: 6, seconds: 23.4, ended: 'settled' })).toBe('Sidekick · 6 次调用 · 等待 23s · 已交付')
      expect(roundLine({ seconds: 4, ended: 'interrupted' })).toBe('Sidekick · 等待 4s · 被打断')
    })
  })

  it("the rows under a wait's transcript row: coloured live steps while it runs, one line after, nothing without them", () => {
    expect(waitCardPresentation({ partial: true })).toBeUndefined()
    expect(waitCardPresentation({ details: {}, partial: false })).toBeUndefined()
    const live = waitCardPresentation({
      intent: 'Waiting for Sidekick report: the round of hello.py',
      details: {
        fusionLive: {
          sidekick: 'deepseek-v4.1-flash', round: 1, steps: { spent: 3, limit: 150 }, since: 1_000, now: 12_000, width: 40,
          calls: [
            { tool: 'bash', summary: 'pnpm typecheck', state: 'error', durationMs: 3_200 },
            { tool: 'write', summary: 'hello.py', state: 'ok', durationMs: 5 },
            { tool: 'bash', summary: 'sleep 75', state: 'running' },
          ],
        },
      },
      partial: true,
    })!
    // The row keeps its own text: the tool and the brief of its intent.
    expect(live.label).toBe('fusion_wait Waiting for Sidekick report')
    expect(live.rows.map(row => typeof row === 'string' ? row : row.map(span => span.t).join(''))).toEqual([
      'Sidekick · deepseek-v4.1-flash · round 1 · steps 3/150 · 11s',
      '\u{f00d} bash     pnpm typecheck  3.2s',
      '\u{f00c} write    hello.py  0.0s',
      '⠋ bash     sleep 75',
    ])
    // The header is one muted span; each step colours only its marker, the rest stays muted.
    expect(live.rows[0]).toEqual([{ t: 'Sidekick · deepseek-v4.1-flash · round 1 · steps 3/150 · 11s', s: 'muted' }])
    expect(live.rows[1]).toEqual([{ t: '\u{f00d}', s: 'error' }, { t: ' bash     pnpm typecheck  3.2s', s: 'muted' }])
    expect(live.rows[2]).toEqual([{ t: '\u{f00c}', s: 'success' }, { t: ' write    hello.py  0.0s', s: 'muted' }])
    expect(live.rows[3]).toEqual([{ t: '⠋' }, { t: ' bash     sleep 75', s: 'muted' }])
    // Every marker is one UTF-16 unit, and no span smuggles an ANSI escape instead of a theme token.
    for (const row of live.rows.slice(1)) {
      expect(typeof row === 'string' ? row : row[0]!.t).toHaveLength(1)
    }
    for (const row of live.rows) {
      for (const span of typeof row === 'string' ? [{ t: row }] : row) expect(span.t).not.toContain('\x1b')
    }
    // After the wait the same call keeps one line, and nothing of the live steps.
    expect(waitCardPresentation({ intent: 'Waiting for Sidekick report', details: { fusionLive: { calls: [] }, fusionRound: { calls: 3, seconds: 80, ended: 'settled' } }, partial: false }))
      .toEqual({ label: 'fusion_wait Waiting for Sidekick report', rows: [[{ t: 'Sidekick · 3 calls · waited 1m20s · delivered', s: 'muted' }]] })
  })

  it('a live wait with only a running call shows a spinner marker with no colour token', () => {
    const live = waitCardPresentation({
      details: { fusionLive: { calls: [{ tool: 'bash', summary: 'sleep 75', state: 'running' }] } },
      partial: true,
    })!
    expect(live.rows).toHaveLength(2)
    expect(live.rows[1]).toEqual([{ t: '⠋' }, { t: ' bash     sleep 75', s: 'muted' }])
  })

  it('widget: phase, Sidekick, rounds, steps and both roles', () => {
    const view: StatusView = {
      state: reduce(envelope('intent/chosen', 2, { intent: 'DELEGATE' })), usage, reworkRounds: 1,
      childId: 'Sidekick', steps: { spent: 12, limit: 150 }, lastResult: 'review-ready',
    }
    const lines = renderWidget(view)
    expect(lines.join('\n')).toContain('planning')
    expect(lines.join('\n')).toContain('Sidekick: Sidekick')
    expect(lines.join('\n')).toContain('12/150')
    expect(lines.join('\n')).toContain('review-ready')
    expect(lines.some(line => line.startsWith('Lead:'))).toBe(true)
    expect(lines.some(line => line.startsWith('Sidekick:'))).toBe(true)
  })

  const input: StatusInput = {
    state: reduce(envelope('intent/chosen', 2, { intent: 'DELEGATE' })),
    runtime: { schemaVersion: 1, taskId: TASK, root: '/repo', baseRef: 'base:wo-1', checks: [], reworkRounds: 1, continuationRounds: 0, briefRevision: 1, validation: { briefRevision: 1, at: 'now', status: 'review-ready', payload: '{}' } },
    usage, steps: { spent: 4, limit: 150 },
  }

  it('names the workflow in the status', () => {
    expect(statusText({ ...input, workflow: 'strict' })).toContain('Mode: strict (frozen work orders)')
    expect(statusText({ ...input, workflow: 'direct' })).toContain('Mode: direct')
    expect(statusText(input)).not.toContain('Mode:')
  })

  it('/fusion: every subcommand has a description, and the palette carries it with omp\'s ghost text and live value', () => {
    expect(SUBCOMMANDS.map(item => item.name)).toEqual(['status', 'setup', 'mode', 'keepalive', 'ui', 'recover', 'history', 'cache', 'log'])
    for (const item of SUBCOMMANDS) expect(item.description.length).toBeGreaterThan(0)

    const all = subcommandCompletions('', { mode: 'strict' })!
    expect(all.map(item => item.label)).toEqual(SUBCOMMANDS.map(item => item.name))
    expect(all.every(item => item.description && item.value === `${item.label} `)).toBe(true)
    expect(all.find(item => item.label === 'mode')).toMatchObject({ state: 'strict', hint: 'mode' })
    expect(all.find(item => item.label === 'log')).toMatchObject({ hint: 'log [N]' })

    expect(subcommandCompletions('k')).toEqual([expect.objectContaining({ label: 'keepalive', hint: 'eepalive', state: undefined })])
    expect(subcommandCompletions('status')).toEqual([expect.objectContaining({ label: 'status', hint: '' })])
    expect(subcommandCompletions('zzz')).toBeNull()
    expect(subcommandCompletions('log 5')).toBeNull()

    const help = helpText()
    for (const item of SUBCOMMANDS) expect(help).toContain(`${item.name} `)
  })

  it('/fusion status names the frozen scope, the round and both role costs', () => {
    const text = statusText(input)
    expect(text).toContain('planning')
    expect(text).toContain('Rework rounds: 1')
    expect(text).toContain('$0.012')
    expect(text).toContain('$0.0031')
    expect(text).toContain('review-ready')
    expect(text).toContain('4/150')
  })

  it('/fusion history lists tasks newest first with phase and cost; cache lists both roles', () => {
    const history = historyText([
      { taskId: 'fusion-b', phase: 'COMPLETED', title: 'second task', usage },
      { taskId: 'fusion-a', phase: 'FAILED', title: 'first task', usage: { ...usage, total: { ...usage.total, usd: null } } },
    ])
    expect(history.indexOf('second task')).toBeLessThan(history.indexOf('first task'))
    expect(history).toContain('completed')
    expect(history).toContain('unknown')
    const cache = cacheText(usage)
    expect(cache).toContain('Lead')
    expect(cache).toContain('Sidekick')
    expect(cache).toContain('4.6k')
  })

  it('picks the Chinese copy only when fusion.json asks for it, never by locale', () => {
    const prior = process.env.LANG
    process.env.LANG = 'zh_CN.UTF-8'
    try {
      expect(bi('中文', 'English')).toBe('English')
      withChineseCopy(() => expect(bi('中文', 'English')).toBe('中文'))
      expect(bi('中文', 'English')).toBe('English')
    } finally { process.env.LANG = prior }
  })

  it('/fusion setup reports unresolved roles and a Sidekick that is not much cheaper', () => {
    const lead = { provider: 'p', id: 'frontier', cost: { input: 10, output: 30, cacheRead: 1, cacheWrite: 1 } } as never
    const sidekick = { provider: 'p', id: 'cheap', cost: { input: 4, output: 9, cacheRead: 0.1, cacheWrite: 0.1 } } as never
    const report = setupReport({ lead, sidekick, leadSpec: 'p/frontier', sidekickSpec: 'p/cheap' })
    expect(report).toContain('lead: p/frontier')
    expect(report).toContain('sidekick: p/cheap')
    expect(report).toContain('5×')
    const missing = setupReport({ lead, sidekick: undefined, leadSpec: '@lead', sidekickSpec: '@sidekick' })
    expect(missing).toContain('delegation does not')
  })

  it('/fusion shows a refused fusion.json value above everything, naming the key and the file', () => {
    const issue = { key: 'cacheKeepalive', file: '/home/u/.omp/agent/fusion.json' }
    const input: StatusInput = { state: reduce(envelope('intent/chosen', 2, { intent: 'DELEGATE' })), usage, warning: settingWarning(issue) }
    const text = statusText(input)
    expect(text.split('\n')[0]).toBe('⚠ Invalid cacheKeepalive in /home/u/.omp/agent/fusion.json; using defaults until the key is fixed.')
    expect(text).toContain('Phase:')
    withChineseCopy(() => {
      expect(statusText({ ...input, warning: settingWarning(issue) }).split('\n')[0]).toBe('⚠ /home/u/.omp/agent/fusion.json 里的 cacheKeepalive 无效，已改用默认值；修正该键后此提示消失。')
    })
  })

  it('/fusion adds one keepalive line: off, scheduled, the ping record, or stopped with the reason', () => {
    const input: StatusInput = {
      state: reduce(envelope('intent/chosen', 2, { intent: 'DELEGATE' })), usage,
      keepalive: { mode: 'auto', state: 'scheduled', seconds: 285, attempts: 5, successes: 4 },
    }
    expect(statusText(input)).toContain('Cache keepalive: scheduled in 285s · 5 pings, 4 hits')
    expect(statusText({ ...input, keepalive: { mode: 'off', state: 'off' } })).toContain('Cache keepalive: off')
    expect(statusText({ ...input, keepalive: { mode: 'auto', state: 'idle' } })).toContain('Cache keepalive: idle')
    expect(statusText({ ...input, keepalive: { mode: 'auto', state: 'stopped', reason: 'inactive', attempts: 2, successes: 1 } }))
      .toContain('Cache keepalive: stopped: inactive · 2 pings, 1 hits')
    withChineseCopy(() => {
      expect(statusText(input)).toContain('缓存保活: 已排定，285 秒后 · 5 次保活，4 次命中')
      expect(statusText({ ...input, keepalive: { mode: 'off', state: 'off' } })).toContain('缓存保活: off')
      expect(statusText({ ...input, keepalive: { mode: 'auto', state: 'stopped', reason: 'inactive' } })).toContain('缓存保活: 已停止：inactive')
    })
  })

  it('/fusion keepalive shows the effective values, their sources, the vendor default and the observations', () => {
    const row: KeepaliveRouteView = {
      provider: 'openai', model: 'gpt-6.2-astra', role: 'lead', mode: 'auto', intervalSeconds: 285,
      modeSource: 'family', intervalSource: 'learned',
      defaults: {
        mode: 'auto', intervalSeconds: 285, source: 'family',
        family: { label: 'OpenAI', lifetime: { zh: '空闲 5–10 分钟', en: '5–10 min idle' }, discount: '1/10' },
      },
      totals: { waits: 2, waitHits: 1, pings: 5, pingHits: 4, pingTokens: 40_000 },
      learnedIntervalSeconds: 214, suggestion: 900,
    }
    const en = keepaliveRouteText(row)
    expect(en).toContain('openai/gpt-6.2-astra · Lead')
    expect(en).toContain('effective: auto (vendor default) · 285s (learned)')
    expect(en).toContain('OpenAI · 5–10 min idle · cached input 1/10')
    expect(en).toContain('waits 2, hits 1')
    expect(en).toContain('pings 5, hits 4, 40.0k in')
    expect(en).toContain('learned 214s')
    expect(en).toContain('suggested 900s')
    withChineseCopy(() => {
      const zh = keepaliveRouteText(row)
      expect(zh).toContain('生效: auto (厂商默认) · 285s (自动学习)')
      expect(zh).toContain('OpenAI · 空闲 5–10 分钟 · 缓存价 1/10')
      expect(zh).toContain('等待 2 次，命中 1 次')
      expect(zh).toContain('保活 5 次，命中 4 次，40.0k 输入')
      expect(zh).toContain('学习间隔 214s · 建议间隔 900s')
    })
    expect(keepaliveLine({ mode: 'off', state: 'off' })).toBe('Cache keepalive: off')
  })
})

describe('wrapCells', () => {
  it('wraps to the cell width without losing a single character, wide ones included', () => {
    const text = 'Verified by running `python3 -c "from calc import add; assert add(2,3)==5"` && echo "EXIT_OK"; 中文也保留。'
    for (const width of [10, 20, 40]) {
      const parts = wrapCells(text, width)
      // Every character survives, and no line exceeds the width in terminal cells.
      expect(parts.join('')).toBe(text)
      for (const part of parts) expect(cellWidth(part)).toBeLessThanOrEqual(width)
      expect(parts.length).toBeGreaterThan(1)
    }
    // A wide character is never split across two lines.
    for (const part of wrapCells('ab中文cd', 3)) expect(part).toMatch(/^[\x00-\uffff]*$/)
  })
})
