import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkOrder } from '../src/core/contracts.js'
import type { CheckPlan } from '../src/core/evidence/receipts.js'
import type { FrozenCheck } from '../src/host/checks.js'
import { auditCandidate } from '../src/host/audit.js'
import { captureChangeBase } from '../src/host/change-evidence.js'
import { snapshotWorkspace } from '../src/host/workspace.js'
import { MemoryFusionStore } from '../src/store/memory-store.js'
import { created, order, TASK } from './helpers.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

function project(git: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'fusion-audit-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'tests'))
  writeFileSync(join(root, 'src/calc.py'), 'def add(a, b):\n    return a - b\n')
  writeFileSync(join(root, 'tests/test_calc.py'), 'def test_add():\n    assert add(1, 2) == 3\n')
  if (git) execFileSync('git', ['init', '-q'], { cwd: root })
  return root
}

function fixture(root: string, definitionPaths: readonly string[] = []) {
  const store = new MemoryFusionStore()
  store.create(created())
  const work: WorkOrder = { ...order(), allowedPaths: ['src'], baseSnapshot: snapshotWorkspace(root).id }
  const checks: FrozenCheck[] = definitionPaths.length
    ? [{ definition: { id: 't1', description: 'tests', command: 'true', kind: 'static-check', parser: 'exit-code', definitionPaths }, plan: {} as CheckPlan }]
    : []
  const base = snapshotWorkspace(root)
  const changeBase = captureChangeBase(store, TASK, base, work.allowedPaths)
  return { store, work, checks, base, changeBase }
}

describe('whole-workspace candidate audit', () => {
  it('accepts an in-scope change and stores a manifest with a patch', () => {
    const root = project(true)
    const { store, work, checks, base, changeBase } = fixture(root)
    writeFileSync(join(root, 'src/calc.py'), 'def add(a, b):\n    return a + b\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.complete).toBe(true)
    expect(audit.changedPaths).toEqual(['src/calc.py'])
    expect(audit.scopeViolations).toEqual([])
    expect(audit.ignoredPathChanges).toEqual([])
    expect(audit.definitionChanged).toEqual([])
    const manifest = JSON.parse(Buffer.from(store.readArtifact(TASK, audit.manifest!.id)).toString())
    expect(manifest.changes).toEqual(['src/calc.py'])
    expect(manifest.diffs[0].status).toBe('text')
  })

  it('reports a write outside allowedPaths in a git repository as a scope violation', () => {
    const root = project(true)
    const { store, work, checks, base, changeBase } = fixture(root)
    writeFileSync(join(root, 'src/calc.py'), 'def add(a, b):\n    return a + b\n')
    writeFileSync(join(root, 'docs.md'), 'written through bash\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.scopeViolations).toEqual(['docs.md'])
    expect(audit.ignoredPathChanges).toEqual([])
    // The file is new, so its patch runs against /dev/null and there is nothing to freeze.
    expect(audit.complete).toBe(true)
    expect(audit.unavailableBase).toEqual([])
    const manifest = JSON.parse(Buffer.from(store.readArtifact(TASK, audit.manifest!.id)).toString())
    expect(manifest.diffs.find((item: { path: string }) => item.path === 'docs.md').status).toBe('text')
  })

  it('reports an out-of-scope git-ignored change without blocking', () => {
    const root = project(true)
    writeFileSync(join(root, '.gitignore'), 'build/\n')
    const { store, work, checks, base, changeBase } = fixture(root)
    mkdirSync(join(root, 'build'))
    writeFileSync(join(root, 'build/out.bin'), 'artifact\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.complete).toBe(true)
    expect(audit.scopeViolations).toEqual([])
    expect(audit.ignoredPathChanges).toEqual(['build/out.bin'])
  })

  it('keeps an existing out-of-scope file whose original bytes were not frozen as a scope violation', () => {
    const root = project(true)
    writeFileSync(join(root, 'README.md'), 'before\n')
    const { store, work, checks, base, changeBase } = fixture(root)
    writeFileSync(join(root, 'README.md'), 'after\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    // The live file already holds the candidate's bytes, so the audit must not try to read the
    // "original" from it: it reports the violation and marks the diff as unavailable-base.
    expect(audit.complete).toBe(true)
    expect(audit.scopeViolations).toEqual(['README.md'])
    expect(audit.unavailableBase).toEqual(['README.md'])
    const manifest = JSON.parse(Buffer.from(store.readArtifact(TASK, audit.manifest!.id)).toString())
    const diff = manifest.diffs.find((item: { path: string }) => item.path === 'README.md')
    expect(diff.status).toBe('unavailable-base')
    expect(diff.patch).toBeUndefined()
    expect(Buffer.from(store.readArtifact(TASK, diff.after.content.id)).toString()).toBe('after\n')
  })

  it('keeps an existing git-ignored file whose original bytes were not frozen as an ignored change', () => {
    const root = project(true)
    writeFileSync(join(root, '.gitignore'), 'dist/\n')
    mkdirSync(join(root, 'dist'))
    writeFileSync(join(root, 'dist/bundle.js'), 'v1\n')
    const { store, work, checks, base, changeBase } = fixture(root)
    writeFileSync(join(root, 'dist/bundle.js'), 'v2\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.complete).toBe(true)
    expect(audit.scopeViolations).toEqual([])
    expect(audit.ignoredPathChanges).toEqual(['dist/bundle.js'])
    expect(audit.unavailableBase).toEqual(['dist/bundle.js'])
  })

  it('fails the audit when an in-scope file has no frozen original bytes', () => {
    const root = project(true)
    const { store, work, checks, base } = fixture(root)
    // A change base that never froze src/calc.py: the Lead would have no diff to review.
    const changeBase = captureChangeBase(store, TASK, base, ['tests'])
    writeFileSync(join(root, 'src/calc.py'), 'def add(a, b):\n    return a + b\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.complete).toBe(false)
    expect(audit.failure).toMatch(/src\/calc\.py/)
    expect(audit.manifest).toBeUndefined()
  })

  it('reports an out-of-scope change in a non-git workspace as a scope violation', () => {
    const root = project(false)
    const { store, work, checks, base, changeBase } = fixture(root)
    writeFileSync(join(root, 'notes.txt'), 'stray\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.scopeViolations).toEqual(['notes.txt'])
  })

  it('flags a protected acceptance file whose bytes changed', () => {
    const root = project(true)
    const { store, work, checks, base, changeBase } = fixture(root, ['tests/test_calc.py'])
    writeFileSync(join(root, 'tests/test_calc.py'), 'def test_add():\n    assert add(1, 2) == 3\n\ndef test_sub():\n    assert True\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.definitionChanged).toEqual(['tests/test_calc.py'])
    expect(audit.scopeViolations).toEqual([])
  })

  it('flags a literal span from a user requirement that no changed file contains', () => {
    const root = project(true)
    const { store, work, checks, base, changeBase } = fixture(root)
    writeFileSync(join(root, 'src/calc.py'), 'def add(a, b):\n    return a + b\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks,
      requirements: [{ text: 'rename the helper to `add_numbers`' }] })
    expect(audit.literalSpansMissing).toEqual([{ requirement: 1, span: 'add_numbers' }])
  })

  it('flags an existing test whose original lines were rewritten', () => {
    const root = project(true)
    const { store, work, checks, base } = fixture(root)
    const changeBase = captureChangeBase(store, TASK, base, ['src', 'tests'])
    writeFileSync(join(root, 'tests/test_calc.py'), 'def test_add():\n    assert add(1, 2) == -1\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.rewrittenTests).toEqual([{ path: 'tests/test_calc.py', removedLines: 1 }])
  })

  it.skipIf(process.platform === 'win32')('flags a frozen test file replaced by a FIFO without blocking on the read', () => {
    const root = project(true)
    const { store, work, checks, base } = fixture(root)
    const changeBase = captureChangeBase(store, TASK, base, ['src', 'tests'])
    unlinkSync(join(root, 'tests/test_calc.py'))
    execFileSync('mkfifo', [join(root, 'tests/test_calc.py')])
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.complete).toBe(true)
    expect(audit.rewrittenTests).toEqual([{ path: 'tests/test_calc.py', removedLines: 2, deleted: true }])
  })

  it.skipIf(process.platform === 'win32')('records a pre-existing special node as evidence without reading it', () => {
    const root = project(false)
    execFileSync('mkfifo', [join(root, 'pipe')])
    const { store, work, checks, base, changeBase } = fixture(root)
    expect(base.entries.find(entry => entry.path === 'pipe')).toMatchObject({ kind: 'special', digest: 'special:fifo' })
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.changedPaths).toEqual([])
    expect(audit.complete).toBe(true)
    expect(audit.manifest).toBeDefined()
  })

  it.skipIf(process.platform === 'win32')('blocks acceptance when a special node appears out of scope', () => {
    const root = project(false)
    const { store, work, checks, base, changeBase } = fixture(root)
    execFileSync('mkfifo', [join(root, 'pipe')])
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.scopeViolations).toEqual(['pipe'])
    expect(audit.complete).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('fails closed when a pre-existing in-scope special node is replaced', () => {
    const root = project(false)
    execFileSync('mkfifo', [join(root, 'src/pipe')])
    const { store, work, checks, base, changeBase } = fixture(root)
    unlinkSync(join(root, 'src/pipe'))
    writeFileSync(join(root, 'src/pipe'), 'now a file\n')
    const audit = auditCandidate({ store, root, order: work, base, changeBase, checks, requirements: [] })
    expect(audit.complete).toBe(false)
    expect(audit.failure).toMatch(/not frozen at delegation/)
  })
})
