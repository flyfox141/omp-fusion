import { it, expect } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { host } from './host.js'
import fusion from '../src/index.js'
const msg = (total?: number) => ({
  type: 'message',
  message: { role: 'assistant', usage: { cost: { total } } },
})
const aux = (purpose: string, total: number) => ({ type: 'model_usage', purpose, usage: { cost: { total } } })
it('includes assistant, auxiliary and advisor costs exactly once across reused workers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-'))
  try {
    const h = host()
    fusion(h.pi)
    h.entries.push(
      msg(0.1),
      aux('title', 0.03),
      { type: 'custom', customType: 'omp-fusion-lite.child', data: { id: 'P', sidekick: 'magpie/worker' } },
      { type: 'custom', customType: 'omp-fusion-lite.child', data: { id: 'P', sidekick: 'magpie/worker' } },
    )
    Object.assign(h.ctx.sessionManager, { getEntries: () => h.entries, getArtifactsDir: () => dir })
    await writeFile(
      join(dir, 'P.jsonl'),
      [msg(0.2), msg(0.1), aux('task-completion-probe', 0.04)].map((x) => JSON.stringify(x)).join('\n'),
    )
    await writeFile(join(dir, '__advisor.jsonl'), JSON.stringify(msg(0.15)))
    await h.cmd('fusion', 'usage')
    const text = h.ctx.ui.notify.mock.calls.at(-1)?.[0]
    for (const part of [
      'Lead $0.1000',
      'Sidekick $0.3000',
      'Advisor $0.1500',
      'title $0.0300',
      'task-completion-probe $0.0400',
      '$0.6200',
    ])
      expect(text).toContain(part)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
it('reports missing assistant prices as incomplete', async () => {
  const h = host()
  fusion(h.pi)
  Object.assign(h.ctx.sessionManager, { getEntries: () => [msg()], getArtifactsDir: () => null })
  await h.cmd('fusion', 'usage')
  expect(h.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain('incomplete')
})
