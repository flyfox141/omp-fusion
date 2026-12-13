import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isLeadFileEdit, takeFusionNotice, takeLeadEditReminder } from '../src/activation.js'
import { commandWords, decideLeadToolCall, decideLeadToolCallWithoutTask, decideSidekickToolCall, shellRemoval, targetPaths } from '../src/gates.js'
import type { LeadGateContext } from '../src/gates.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'fusion-gates-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'src/a.ts'), 'export const a = 1\n')
  writeFileSync(join(root, 'docs/b.md'), '# docs\n')
  mkdirSync(join(root, 'outside'))
  writeFileSync(join(root, 'outside/secret.txt'), 'secret\n')
  symlinkSync(join(root, 'outside/secret.txt'), join(root, 'src/link.txt'))
  return root
}

const lead = (root: string, extra: Partial<LeadGateContext> = {}): LeadGateContext => ({
  root, takeover: false, allowedPaths: ['src'], strict: false, foreignCommands: ['eval', 'ast_edit', 'lsp', 'debug', 'computer', 'github'], ...extra,
})

describe('Lead tool gate', () => {
  it('refuses every tool outside the whitelist', () => {
    const ctx = lead('/repo')
    for (const toolName of ['eval', 'ast_edit', 'lsp', 'computer', 'debug', 'browser', 'github', 'mcp__x__y', 'edit']) {
      expect(decideLeadToolCall({ toolName, input: {} }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('FUSION_LEAD_READ_ONLY') })
    }
  })

  it('lets read-only tools through', () => {
    const ctx = lead('/repo')
    for (const toolName of ['read', 'grep', 'glob', 'find', 'web_search', 'ask', 'todo', 'wait', 'bash', 'fusion_wait', 'fusion_read_state']) {
      expect(decideLeadToolCall({ toolName, input: { path: 'src/a.ts' } }, ctx)).toBeUndefined()
    }
  })

  it("refuses omp's wait tool while a Sidekick round is in flight", () => {
    const reason = expect.stringContaining('fusion_wait')
    expect(decideLeadToolCall({ toolName: 'wait', input: { handles: ['Sidekick'] } }, lead('/repo', { roundInFlight: true }))).toMatchObject({ block: true, reason })
    // Outside a round the Lead waits for its own jobs with it, as before.
    expect(decideLeadToolCall({ toolName: 'wait', input: {} }, lead('/repo'))).toBeUndefined()
  })

  it('refuses a bash line that invokes a tool the Lead does not hold', () => {
    const ctx = lead('/repo')
    expect(decideLeadToolCall({ toolName: 'bash', input: { command: 'git status --short && cat a.txt' } }, ctx)).toBeUndefined()
    expect(decideLeadToolCall({ toolName: 'bash', input: { command: 'eval "1+1"' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('eval') })
    expect(decideLeadToolCall({ toolName: 'bash', input: { command: 'git status; ast_edit src/a.ts' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('ast_edit') })
    expect(decideLeadToolCall({ toolName: 'bash', input: { command: 'report_issue "x"' } }, ctx)).toMatchObject({ block: true })
    // A word in argument position is not a command.
    expect(decideLeadToolCall({ toolName: 'bash', input: { command: 'echo eval' } }, ctx)).toBeUndefined()
    expect(commandWords('ls | grep x && echo "a;b"')).toEqual(['ls', 'grep', 'echo'])
    expect(commandWords('FOO=1 eval x; env -u PATH ast_edit y\nnohup lsp')).toEqual(['eval', 'ast_edit', 'lsp'])
  })

  it('refuses a file write and allows only the frozen rework text to the bound Sidekick', () => {
    const frozen = { agentId: 'Kid-1', text: 'fix the failing case', token: 'fusion-rework:task-1:1' }
    const ctx = lead('/repo', { frozenRework: frozen })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: 'src/a.ts', content: 'x' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('FUSION_LEAD_READ_ONLY') })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: 'agent://Other', content: frozen.token } }, ctx)).toMatchObject({ block: true })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: 'agent://Kid-1', content: 'something else' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('frozen') })
    // The token the Lead passes is replaced by the frozen feedback, so the Lead never repeats it.
    expect(decideLeadToolCall({ toolName: 'write', input: { path: 'agent://Kid-1', content: frozen.token } }, ctx))
      .toEqual({ input: { path: 'agent://Kid-1', content: 'fix the failing case' } })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: 'agent://Kid-1', content: 'fix the failing case' } }, ctx))
      .toEqual({ input: { path: 'agent://Kid-1', content: 'fix the failing case' } })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: 'agent://Kid-1', content: frozen.token } }, lead('/repo'))).toMatchObject({ block: true })
  })

  it('lets the Lead dispatch a Sidekick directly and still rewrites a frozen token', () => {
    // Devin shape: no pending order is required; only the two Fusion agents may be spawned.
    expect(decideLeadToolCall({ toolName: 'task', input: { agent: 'scout', task: 'look around' } }, lead('/repo')))
      .toMatchObject({ block: true, reason: expect.stringContaining('fusion-sidekick') })
    expect(decideLeadToolCall({ toolName: 'task', input: { agent: 'fusion-sidekick', name: 'Sidekick', task: 'write the brief yourself', solutionSpace: 'one fix' } }, lead('/repo')))
      .toBeUndefined()
    const ctx = lead('/repo', { pendingDispatch: { brief: 'FROZEN BRIEF', agent: 'fusion-sidekick', name: 'Sidekick', token: 'wo-1' } })
    // The Lead passes the token; everything else it wrote (agent, name, model) is discarded.
    expect(decideLeadToolCall({ toolName: 'task', input: { agent: 'scout', name: 'x', task: 'look around', solutionSpace: 'one fix' } }, ctx))
      .toMatchObject({ block: true, reason: expect.stringContaining('wo-1') })
    expect(decideLeadToolCall({ toolName: 'task', input: { agent: 'scout', name: 'x', task: 'wo-1', model: 'expensive', solutionSpace: 'one fix' } }, ctx))
      .toEqual({ input: { agent: 'fusion-sidekick', name: 'Sidekick', task: 'FROZEN BRIEF', schemaMode: 'strict', solutionSpace: 'one fix' } })
    expect(decideLeadToolCall({ toolName: 'task', input: { context: 'c', tasks: [{ agent: 'scout', task: 'wo-1' }, { agent: 'scout', task: 'wo-1' }] } }, ctx)).toMatchObject({ block: true })
    // The batch shape needs a shared context; it is kept when the Lead wrote one, and the work order stands in otherwise.
    expect(decideLeadToolCall({ toolName: 'task', input: { context: 'shared background', tasks: [{ agent: 'scout', task: 'wo-1' }] } }, ctx))
      .toEqual({ input: { context: 'shared background', tasks: [{ agent: 'fusion-sidekick', name: 'Sidekick', task: 'FROZEN BRIEF', schemaMode: 'strict' }] } })
    expect(decideLeadToolCall({ toolName: 'task', input: { tasks: [{ agent: 'scout', task: 'wo-1' }] } }, ctx))
      .toMatchObject({ input: { context: expect.stringContaining('Fusion work order wo-1') } })
    expect(decideLeadToolCall({ toolName: 'task', input: { task: 'wo-1', isolated: true } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('isolated') })
  })

  it('strict mode refuses a direct task until a frozen dispatch exists', () => {
    const call = { toolName: 'task', input: { agent: 'fusion-sidekick', name: 'Sidekick', task: 'Lead brief', solutionSpace: 'narrow' } }
    const strict = decideLeadToolCall(call, lead('/repo', { strict: true }))
    expect(strict?.block).toBe(true)
    expect(strict?.reason).toContain('fusion_delegate')
    expect(decideLeadToolCall(call, lead('/repo', { strict: false }))).toBeUndefined()
    const frozen = decideLeadToolCall({ toolName: 'task', input: { agent: 'fusion-sidekick', task: 'wo-1' } }, lead('/repo', {
      strict: true, pendingDispatch: { token: 'wo-1', brief: 'FROZEN', agent: 'fusion-sidekick', name: 'Sidekick' },
    }))
    expect(frozen?.input?.task).toBe('FROZEN')
  })

  it('strict mode refuses a direct task with no open task, whatever the arguments', () => {
    const ctx = lead('/repo', { strict: true, allowedPaths: [] })
    const single = { agent: 'fusion-sidekick', name: 'Sidekick', task: 'Lead brief', solutionSpace: 'narrow' }
    const batch = { context: 'c', tasks: [{ agent: 'fusion-sidekick', task: 'x' }, { agent: 'fusion-sidekick', task: 'y' }] }
    const token = { agent: 'fusion-sidekick', task: 'wo-1' }
    for (const input of [single, batch, token]) {
      expect(decideLeadToolCallWithoutTask({ toolName: 'task', input }, ctx))
        .toMatchObject({ block: true, reason: expect.stringContaining('No Fusion task is open') })
    }
    expect(decideLeadToolCallWithoutTask({ toolName: 'task', input: single }, lead('/repo', { strict: false, allowedPaths: [] }))).toBeUndefined()
    expect(decideLeadToolCallWithoutTask({ toolName: 'bash', input: { command: 'git status --short' } }, ctx)).toBeUndefined()
    expect(decideLeadToolCallWithoutTask({ toolName: 'write', input: { path: '/repo/a.ts', content: 'x' } }, ctx))
      .toMatchObject({ block: true, reason: expect.stringContaining('FUSION_LEAD_READ_ONLY') })
  })

  it('lets the Lead edit only inside the declared scope of a confined order', () => {
    const root = workspace()
    const ctx = lead(root, { editScope: { root, allowedPaths: ['src'] } })
    // Inside the scope the Lead holds write and edit, under the Sidekick's own path gate.
    expect(decideLeadToolCall({ toolName: 'write', input: { path: join(root, 'src/new.ts'), content: 'x' } }, ctx)).toBeUndefined()
    expect(decideLeadToolCall({ toolName: 'edit', input: { input: `[${join(root, 'src/a.ts')}#1A2B]\nPUT 1.=1:\n+export const a = 2` } }, ctx)).toBeUndefined()
    // Outside it, the refusal is the Sidekick's own message.
    expect(decideLeadToolCall({ toolName: 'write', input: { path: join(root, 'docs/b.md'), content: 'x' } }, ctx))
      .toMatchObject({ block: true, reason: expect.stringContaining('allowedPaths') })
    expect(decideLeadToolCall({ toolName: 'edit', input: { input: `[${join(root, 'docs/b.md')}#1A2B]\nPUT 1.=1:\n+# x` } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('allowedPaths') })
    // No declared scope: the Lead has no write or edit tool at all.
    expect(decideLeadToolCall({ toolName: 'write', input: { path: join(root, 'src/new.ts'), content: 'x' } }, lead(root)))
      .toMatchObject({ block: true, reason: expect.stringContaining('FUSION_LEAD_READ_ONLY') })
    expect(decideLeadToolCall({ toolName: 'edit', input: { input: `[${join(root, 'src/a.ts')}#1A2B]\nPUT 1.=1:\n+x` } }, lead(root)))
      .toMatchObject({ block: true, reason: expect.stringContaining('FUSION_LEAD_READ_ONLY') })
  })

  it('announces Fusion once per switch and reminds after the first direct edit', () => {
    // session_start with a Fusion model: shown. The next turn in the same switch: not shown.
    const notice = {}
    expect(takeFusionNotice(notice, false)).toBe(false)
    expect(takeFusionNotice(notice, true)).toBe(true)
    expect(takeFusionNotice(notice, true)).toBe(false)
    // Switching away and back is a new switch and announces again; a non-Fusion model never does.
    expect(takeFusionNotice(notice, false)).toBe(false)
    expect(takeFusionNotice(notice, true)).toBe(true)
    expect(takeFusionNotice({ announced: true }, false)).toBe(false)

    const edit = {}
    // The rework delivery (`write agent://…`) is not a direct file edit.
    expect(takeLeadEditReminder(edit, isLeadFileEdit('write', 'agent://Kid-1'))).toBeUndefined()
    expect(takeLeadEditReminder(edit, isLeadFileEdit('write', 'src/a.ts'))).toContain('delegating')
    // Not a second time, and not for a later `edit`.
    expect(takeLeadEditReminder(edit, isLeadFileEdit('edit', 'src/a.ts'))).toBeUndefined()
  })

  it('confines takeover writes to allowedPaths', () => {
    const root = workspace()
    const ctx = lead(root, { takeover: true })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: join(root, 'src/new.ts'), content: 'x' } }, ctx)).toBeUndefined()
    expect(decideLeadToolCall({ toolName: 'write', input: { path: join(root, 'docs/b.md'), content: 'x' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('allowedPaths') })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: join(root, 'src/../docs/b.md'), content: 'x' } }, ctx)).toMatchObject({ block: true })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: join(root, 'src/link.txt'), content: 'x' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('allowedPaths') })
    expect(decideLeadToolCall({ toolName: 'write', input: { path: '/etc/hosts', content: 'x' } }, ctx)).toMatchObject({ block: true })
    expect(decideLeadToolCall({ toolName: 'write', input: { content: 'x' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('cannot establish') })
    expect(decideLeadToolCall({ toolName: 'edit', input: { input: `[${join(root, 'src/a.ts')}#1A2B]\nPUT 1.=1:\n+export const a = 2` } }, ctx)).toBeUndefined()
    expect(decideLeadToolCall({ toolName: 'edit', input: { input: `[${join(root, 'docs/b.md')}#1A2B]\nPUT 1.=1:\n+# x` } }, ctx)).toMatchObject({ block: true })
    // ast_edit is never on the Lead's whitelist, even during a takeover.
    expect(decideLeadToolCall({ toolName: 'ast_edit', input: { paths: [join(root, 'src/a.ts')], dryRun: true } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('FUSION_LEAD_READ_ONLY') })
    expect(decideSidekickToolCall({ toolName: 'ast_edit', input: { paths: [join(root, 'docs/b.md')] } }, { root, allowedPaths: ['src'] })).toMatchObject({ block: true })
  })
})

describe('target path extraction', () => {
  it('prefers the host derived fields and otherwise parses the payload', () => {
    expect(targetPaths('write', { path: 'src/a.ts' })).toEqual(['src/a.ts'])
    expect(targetPaths('ast_edit', { paths: ['a', 'b'] })).toEqual(['a', 'b'])
    expect(targetPaths('edit', { input: '[src/a.ts#1A2B]\nPUT 1.=1:\n+x\nMV "src/b.ts"\n[src/c.ts#3C4D]\nCUT 1.=2' })).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
    expect(targetPaths('edit', { input: '*** Begin Patch\n*** Update File: src/d.ts\n@@\n-a\n+b\n*** End Patch' })).toEqual(['src/d.ts'])
    expect(targetPaths('edit', { input: 'no header here' })).toEqual([])
    // The dialect omp's own edit tool documents: an `@@:open` line names each file.
    expect(targetPaths('edit', { input: '@@:open src/a.ts\n@@:find\n-x\n@@:rep\n+y\n@@:open "src/b.ts"\nCUT 1.=1\n' })).toEqual(['src/a.ts', 'src/b.ts'])
    expect(decideSidekickToolCall({ toolName: 'edit', input: { input: '@@:open src/a.ts\n@@:find\n-x\n@@:rep\n+y\n' } }, { root: workspace(), allowedPaths: ['src'] })).toBeUndefined()
    expect(decideSidekickToolCall({ toolName: 'edit', input: { input: '@@:open docs/b.md\n@@:find\n-x\n@@:rep\n+y\n' } }, { root: workspace(), allowedPaths: ['src'] })).toMatchObject({ block: true })
    expect(targetPaths('bash', { command: 'ls' })).toEqual([])
  })

  it('refuses the auto-loaded configuration even when it is inside the allowed paths', () => {
    const root = workspace()
    // The whole workspace is allowed: a config file is still protected, as Devin's sandbox does.
    for (const path of ['.bashrc', '.gitconfig', '.git/hooks/pre-commit', '.mcp.json', '.vscode/settings.json']) {
      expect(decideSidekickToolCall({ toolName: 'write', input: { path: join(root, path), content: 'x' } }, { root, allowedPaths: ['.'] }))
        .toMatchObject({ block: true, reason: expect.stringContaining('auto-loaded') })
    }
    // An ordinary file in the same scope is unaffected.
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: join(root, 'a.txt'), content: 'x' } }, { root, allowedPaths: ['.'] })).toBeUndefined()
  })
})

describe('Sidekick path guard', () => {
  it('allows in-scope file tools and refuses symlink escapes, traversal and out-of-scope paths', () => {
    const root = workspace()
    const ctx = { root, allowedPaths: ['src'] }
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: join(root, 'src/new.ts'), content: 'x' } }, ctx)).toBeUndefined()
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: 'src/new.ts', content: 'x' } }, ctx)).toBeUndefined()
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: join(root, 'src/link.txt'), content: 'x' } }, ctx)).toMatchObject({ block: true })
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: join(root, 'docs/b.md'), content: 'x' } }, ctx)).toMatchObject({ block: true })
    expect(decideSidekickToolCall({ toolName: 'edit', input: { input: `[${join(root, 'docs/b.md')}#1A2B]\nPUT 1.=1:\n+# x` } }, ctx)).toMatchObject({ block: true })
    expect(decideSidekickToolCall({ toolName: 'bash', input: { command: 'echo x > docs/b.md' } }, ctx)).toBeUndefined()
    expect(decideSidekickToolCall({ toolName: 'read', input: { path: join(root, 'docs/b.md') } }, ctx)).toBeUndefined()
  })
})

describe('shell removal gate', () => {
  const refusal = (command: string, root: string, allowedPaths: readonly string[] = ['src', 'docs']): string | undefined => {
    const result = shellRemoval(command, { root, allowedPaths })
    if (!result || !('refusal' in result)) return undefined
    return result.refusal
  }

  it('accepts plain deletions of allowed files and directories', () => {
    const root = workspace()
    expect(shellRemoval('rm src/a.ts', { root, allowedPaths: ['src', 'docs'] })).toEqual({ paths: ['src/a.ts'], command: `rm '${root}/src/a.ts'` })
    expect(shellRemoval('rm -rf src', { root, allowedPaths: ['src', 'docs'] })).toEqual({ paths: ['src'], command: `rm -rf '${root}/src'` })
    expect(shellRemoval('rmdir src docs', { root, allowedPaths: ['src', 'docs'] })).toEqual({ paths: ['src', 'docs'], command: `rmdir '${root}/src' '${root}/docs'` })
    expect(shellRemoval(`rm ${join(root, 'src/a.ts')}`, { root, allowedPaths: ['src', 'docs'] })).toEqual({ paths: ['src/a.ts'], command: `rm '${root}/src/a.ts'` })
    expect(shellRemoval('ls -la', { root, allowedPaths: ['src', 'docs'] })).toBeUndefined()
  })

  it('refuses deletions that are not one plain command inside the allowed paths', () => {
    const root = workspace()
    mkdirSync(join(root, 'src/.git'), { recursive: true })
    expect(refusal('rm outside/secret.txt', root)).toContain('allowedPaths')
    expect(refusal('rm src/a.ts; echo done', root)).toContain('plain path')
    expect(refusal('rm --no-preserve-root src/a.ts', root)).toContain('-r, -f and -v')
    expect(refusal('rm -i src/a.ts', root)).toContain('-r, -f and -v')
    expect(refusal('rmdir -p src', root)).toContain('no flags')
    expect(refusal('rm src/../docs/b.md', root)).toContain('..')
    expect(refusal('rm -r src/', root)).toContain('trailing slash')
    expect(refusal('rm src/link.txt', root)).toContain('symlink')
    expect(refusal('rm -r src/.git', root)).toContain('.git')
    expect(refusal('rm', root)).toContain('names no path')
  })
})

describe('a Sidekick whose working directory is not the work-order root', () => {
  it('resolves a relative path against the root, and refuses one given another way', () => {
    const root = workspace()
    const elsewhere = mkdtempSync(join(tmpdir(), 'fusion-elsewhere-'))
    cleanup.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    const ctx = { root, allowedPaths: ['src'], cwd: elsewhere }
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: 'src/new.ts', content: 'x' } }, ctx)).toEqual({ input: { path: join(root, 'src/new.ts'), content: 'x' } })
    expect(decideSidekickToolCall({ toolName: 'read', input: { path: 'docs/b.md' } }, ctx)).toEqual({ input: { path: join(root, 'docs/b.md') } })
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: 'docs/b.md', content: 'x' } }, ctx)).toMatchObject({ block: true })
    expect(decideSidekickToolCall({ toolName: 'edit', input: { input: '[src/a.ts#1A2B]\nPUT 1.=1:\n+x' } }, ctx)).toMatchObject({ block: true, reason: expect.stringContaining('absolute') })
    // In the root itself a relative path already names the right file.
    expect(decideSidekickToolCall({ toolName: 'write', input: { path: 'src/new.ts', content: 'x' } }, { root, allowedPaths: ['src'], cwd: root })).toBeUndefined()
  })
})
