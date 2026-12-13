import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hostShellExec, leadShellCommand, leadShellWorks, renderShellResult } from '../src/lead-shell.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'fusion-shell-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/a.txt'), 'hello\n')
  return root
}

const hasBwrap = (() => { try { execFileSync('bwrap', ['--version'], { stdio: 'ignore' }); return true } catch { return false } })()

describe('lead shell command', () => {
  it('builds a read-only bubblewrap argv that keeps the workspace reachable under /tmp', () => {
    const root = workspace()
    const shell = leadShellCommand('git status', root, { PATH: '/usr/bin:/bin' }, 'linux')
    expect('unavailable' in shell).toBe(false)
    if ('unavailable' in shell) return
    expect(shell.argv.slice(1, 11)).toEqual(['--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'])
    expect(shell.argv).toContain('--ro-bind')
    expect(shell.argv.slice(-6)).toEqual(['--chdir', root, '--', 'bash', '-lc', 'git status'])
  })

  it('is unavailable without bwrap or off Linux', () => {
    const root = workspace()
    expect(leadShellCommand('ls', root, { PATH: '' }, 'linux')).toEqual({ unavailable: expect.stringContaining('bwrap') })
    expect(leadShellCommand('ls', root, { PATH: '/usr/bin' }, 'darwin')).toEqual({ unavailable: expect.stringContaining('bwrap') })
  })
})

describe.runIf(hasBwrap)('lead shell in bubblewrap', () => {
  it('reads the workspace and cannot write to it', async () => {
    const root = workspace()
    const shell = leadShellCommand('cat src/a.txt', root)
    if ('unavailable' in shell) throw new Error('bwrap expected')
    const read = await hostShellExec(shell.argv, { cwd: root, timeoutMs: 30_000 })
    expect(read.exitCode).toBe(0)
    expect(read.stdout).toContain('hello')

    const write = leadShellCommand('echo x > src/a.txt', root)
    if ('unavailable' in write) throw new Error('bwrap expected')
    const result = await hostShellExec(write.argv, { cwd: root, timeoutMs: 30_000 })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toMatch(/Read-only file system/)
    expect(execFileSync('cat', [join(root, 'src/a.txt')]).toString()).toBe('hello\n')
  })

  it('reports a missing program as a non-zero exit instead of hanging', async () => {
    const root = workspace()
    const shell = leadShellCommand('definitely-not-a-program', root)
    if ('unavailable' in shell) throw new Error('bwrap expected')
    const result = await hostShellExec(shell.argv, { cwd: root, timeoutMs: 30_000 })
    expect(result.exitCode).toBe(127)
    expect(renderShellResult(result)).toContain('exit=127')
  })

  it('starts here, so the shell is offered', () => {
    expect(leadShellWorks()).toBe(true)
  })
})
