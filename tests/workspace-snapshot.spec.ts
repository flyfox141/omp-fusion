import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { changedPaths, snapshotWorkspace } from '../src/host/workspace.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
function project(git: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'fusion-snapshot-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'app.py'), 'print(1)\n')
  mkdirSync(join(root, '.venv/lib'), { recursive: true })
  writeFileSync(join(root, '.venv/lib/big.so'), 'x')
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: root })
    writeFileSync(join(root, '.git/info/exclude'), '.venv/\nbuild/\n')
  }
  return root
}

describe('workspace snapshot scope (whole tree, git and non-git alike)', () => {
  it('covers only the named paths when asked, and sees a change there as a tree snapshot would', () => {
    const root = project(false)
    mkdirSync(join(root, 'src')); writeFileSync(join(root, 'src/app.py'), 'print(1)\n')
    const tree = snapshotWorkspace(root)
    const scope = { kind: 'paths', paths: ['src', 'app.py', 'missing.py'] } as const
    const scoped = snapshotWorkspace(root, scope)
    expect(scoped.scope).toEqual(['app.py', 'missing.py', 'src'])
    expect(scoped.entries.map(entry => entry.path)).toEqual(['app.py', 'src/app.py'])
    expect(tree.scope).toBeUndefined()
    expect(scoped.id).not.toBe(tree.id)
    // The order and repetition of the names do not matter; the content does.
    expect(snapshotWorkspace(root, { kind: 'paths', paths: ['app.py', 'src', 'app.py', 'missing.py'] }).id).toBe(scoped.id)
    // A write outside the scope leaves the snapshot as it is.
    writeFileSync(join(root, 'late.py'), 'print(2)\n')
    expect(snapshotWorkspace(root, scope).id).toBe(scoped.id)
    expect(changedPaths(scoped, snapshotWorkspace(root, scope))).toEqual([])
    writeFileSync(join(root, 'src/app.py'), 'print(3)\n')
    expect(changedPaths(scoped, snapshotWorkspace(root, scope))).toEqual(['src/app.py'])
    // A path that did not exist is absent here and present in the snapshot that first sees it.
    writeFileSync(join(root, 'missing.py'), '')
    expect(changedPaths(scoped, snapshotWorkspace(root, scope))).toEqual(['missing.py', 'src/app.py'])
  })

  it('includes git-ignored files so a write into build output or a virtualenv is visible', () => {
    const root = project(true)
    mkdirSync(join(root, 'build')); writeFileSync(join(root, 'build/out.bin'), 'y')
    writeFileSync(join(root, 'untracked.py'), 'print(2)\n')
    const snap = snapshotWorkspace(root)
    expect(snap.ignoreRules).toBeUndefined()
    expect(snap.excludedDirectoryNames).toEqual(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv', '.tox', '.nox', '.eggs', '.gradle', '.next', '.turbo', '.cache'])
    expect(snap.entries.map(entry => entry.path)).toEqual(['app.py', 'build/out.bin', 'untracked.py'])
    writeFileSync(join(root, 'app.py'), 'print(3)\n')
    expect(changedPaths(snap, snapshotWorkspace(root))).toEqual(['app.py'])
  })

  it('walks a non-git root with the same rule', () => {
    const snap = snapshotWorkspace(project(false))
    expect(snap.entries.map(entry => entry.path)).toEqual(['app.py'])
  })

  it.skipIf(process.platform === 'win32')('records a FIFO by type without reading it, and still sees it appear and disappear', () => {
    const root = project(false)
    execFileSync('mkfifo', [join(root, 'pipe')])
    const snap = snapshotWorkspace(root)
    expect(snap.entries.find(entry => entry.path === 'pipe')).toEqual({ path: 'pipe', kind: 'special', digest: 'special:fifo', executable: false })
    unlinkSync(join(root, 'pipe'))
    expect(changedPaths(snap, snapshotWorkspace(root))).toEqual(['pipe'])
  })

  it('fingerprints a very large file by metadata instead of refusing the workspace', () => {
    const root = project(true)
    writeFileSync(join(root, 'data.bin'), ''); truncateSync(join(root, 'data.bin'), 200 * 1024 * 1024)
    const snap = snapshotWorkspace(root)
    expect(snap.entries.map(entry => entry.path)).toEqual(['app.py', 'data.bin'])
  })
})
