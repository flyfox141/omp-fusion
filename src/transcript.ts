import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { stripVTControlCharacters as plain } from 'node:util'
import { bi } from './preferences.js'

// OMP runs in Bun. Node-based test hosts use the same wide ranges as the archived panel.
const runtime = globalThis as typeof globalThis & { Bun?: { stringWidth: (text: string) => number } }
export function cells(text: string) {
  if (runtime.Bun) return runtime.Bun.stringWidth(text)
  let size = 0
  for (const ch of plain(text))
    size +=
      /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\p{Extended_Pictographic}]/u.test(ch)
        ? 2
        : 1
  return size
}
export function cut(text: string, width: number) {
  if (cells(text) <= width) return text
  let out = '',
    used = 0
  for (const ch of text) {
    used += cells(ch)
    if (used > width) break
    out += ch
  }
  return out
}
function spans(raw: string, index: number) {
  const t = plain(raw)
  if (!index) return [{ t, s: 'muted' }]
  const style = raw.startsWith('\x1b[32m')
    ? 'success'
    : raw.startsWith('\x1b[31m')
      ? 'error'
      : raw.startsWith('\x1b[36m')
        ? 'accent'
        : undefined
  if (style) {
    const end = t.indexOf(' ')
    if (end > 0)
      return [
        { t: t.slice(0, end), s: style },
        { t: t.slice(end), s: 'muted' },
      ]
  }
  return [{ t, s: raw.startsWith('\x1b[33m') ? 'warning' : 'muted' }]
}
type Round = { child: string; count: number; since: number; todo?: { items: string[]; done: number } }

function checklist(ctx: ExtensionContext, todo: NonNullable<Round['todo']>) {
  const { items, done } = todo
  const { symbols } = ctx.ui.theme
  const branch = symbols.symbol('tree.branch')
  const vertical = symbols.symbol('tree.vertical')
  const tail = Array.from(symbols.symbol('tree.hook') + symbols.symbol('tree.horizontal').repeat(5)).slice(
    0,
    6,
  )
  const filled = Math.round((done * (items.length + 1 + tail.length)) / items.length)
  const rows = [
    [{ t: 'TODO', s: 'accent strong' }],
    [
      { t: ` ${branch} `, s: filled ? 'accent' : 'dim' },
      { t: 'Tasks', s: 'accent strong' },
      { t: ` · ${done}/${items.length}`, s: 'dim' },
    ],
  ]
  items.forEach((item, i) => {
    const twig = i === items.length - 1 ? symbols.symbol('tree.last') : branch
    const state = i < done ? 'success' : i === done ? 'accent' : 'dim'
    const box = symbols.symbol(i < done ? 'checkbox.checked' : 'checkbox.unchecked')
    rows.push([
      { t: ` ${vertical}  `, s: i + 1 < filled ? 'accent' : 'dim' },
      { t: `${twig} `, s: 'dim' },
      { t: `${box} `, s: state },
      { t: item, s: i < done ? 'success strike' : state },
    ])
  })
  const bend = Math.max(0, filled - items.length - 1)
  rows.push([
    { t: ' ' + tail.slice(0, bend).join(''), s: 'accent' },
    { t: tail.slice(bend).join(''), s: 'dim' },
  ])
  return rows
}
export function transcript(pi: ExtensionAPI) {
  let current: string | undefined,
    seen = false,
    rows: ReturnType<typeof spans>[] = []
  let tree: ReturnType<typeof checklist> = []
  const rounds = new Map<string, Round>()
  const summaries = new Map<string, string>()
  pi.registerTranscriptPresenter((block) => {
    if (block.type !== 'toolCall' || block.toolName !== 'wait' || block.isError) return
    const intent = (block.args as { i?: unknown })?.i
    const brief = typeof intent === 'string' ? intent.split(':')[0].trim() : ''
    const label = brief ? 'wait ' + brief : 'wait'
    if (block.id === current && (block.isPartial || !block.result)) {
      seen = true
      return { compact: { label, rows } }
    }
    const summary = summaries.get(block.id)
    const round = rounds.get(block.id)
    if (!round || !summary || block.isPartial || block.result?.content.length !== 1) return
    const text = (block.result.content[0] as { text?: unknown } | undefined)?.text
    // A native wait can deliver several jobs. Only fold a single successful partner receipt.
    if (
      typeof text !== 'string' ||
      !text.startsWith('## Completed (1)\n\n### ' + round.child + ' [task] — completed\n') ||
      !text.includes('\n<task-result id="' + round.child + '" agent="fusion-sidekick" status="completed"') ||
      /\n##+ /.test(text.slice(text.indexOf('[task]')))
    )
      return
    if (text.includes('[Fusion recovery]'))
      return {
        compact: {
          label,
          rows: [[{ t: bi('助手异常回复已隔离', 'Sidekick output quarantined'), s: 'warning' }]],
        },
      }
    return { compact: { label, rows: [[{ t: summary, s: 'muted' }]] } }
  })
  function detach(ctx: ExtensionContext) {
    const old = current
    current = undefined
    seen = false
    rows = []
    if (old) ctx.ui.refreshTranscript([old])
  }
  return {
    display(ctx: ExtensionContext, id: string | undefined, round: Round, lines: string[]) {
      if (current !== id) detach(ctx)
      if (!id) return false
      current = id
      rounds.set(id, { child: round.child, count: round.count, since: round.since })
      rows = lines.map(spans)
      tree = round.todo ? checklist(ctx, round.todo) : []
      rows.splice(1, 0, ...tree)
      ctx.ui.refreshTranscript([id])
      return seen
    },
    widgetRows(ctx: ExtensionContext, lines: string[], width: number) {
      // Reuse the same themed spans when the host cannot present an inline wait.
      if (!tree.length) return lines
      const rendered = tree.map((row) => {
        let remaining = width
        return row
          .map(({ t, s }) => {
            const text = cut(t, remaining)
            remaining -= cells(text)
            return ctx.ui.theme.style(s, text)
          })
          .join('')
      })
      lines.splice(1, 0, ...rendered)
      return lines
    },
    finish(ctx: ExtensionContext, id: string, elapsed: (since: number, now: number) => string) {
      const round = rounds.get(id)
      if (!round) return
      const time = elapsed(round.since, Date.now())
      summaries.set(
        id,
        [
          'Sidekick',
          round.count + bi(' 次调用', round.count === 1 ? ' call' : ' calls'),
          bi('耗时 ' + time, 'elapsed ' + time),
          bi('已交付', 'delivered'),
        ].join(' · '),
      )
      if (current === id) detach(ctx)
      else ctx.ui.refreshTranscript([id])
    },
    detach,
    clear(ctx: ExtensionContext) {
      const ids = [...rounds.keys()]
      rounds.clear()
      summaries.clear()
      current = undefined
      seen = false
      rows = []
      if (ids.length) ctx.ui.refreshTranscript(ids)
    },
  }
}
