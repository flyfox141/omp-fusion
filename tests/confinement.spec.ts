import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { shellRemoval } from '../src/gates.js'
import { bwrapAvailable, confinedCommand, precreateAllowedPaths, prepareScratch, protectedDirectories, removeUnusedPrecreated, shellQuote } from '../src/host/confinement.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })

function project(parent: string = tmpdir()): string {
  const root = realpathSync(mkdtempSync(join(parent, 'fusion-confine-')))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** What the gate would hand the sandbox for a deletion inside the scope. */
function removal(command: string, root: string, allowedPaths: readonly string[]): { paths: string[]; command: string } {
  const result = shellRemoval(command, { root, allowedPaths })
  if (!result || 'refusal' in result) throw new Error(`Expected a deletion, got ${JSON.stringify(result)}`)
  return result
}

describe('shell confinement', () => {
  it('quotes a command as one shell word, whatever it contains', () => {
    const text = `it's "here" $HOME; rm -rf -- /*\nline two`
    const out = execFileSync('sh', ['-c', `printf %s ${shellQuote(text)}`], { encoding: 'utf8' })
    expect(out).toBe(text)
    expect(shellQuote(`a'b`)).toBe(`'a'\\''b'`)
  })

  it('names the version-control and dependency directories below the allowed paths, each once', () => {
    const root = project()
    mkdirSync(join(root, 'src/pkg/node_modules/inner'), { recursive: true })
    mkdirSync(join(root, 'src/.git'), { recursive: true })
    mkdirSync(join(root, 'docs/.venv/lib'), { recursive: true })
    writeFileSync(join(root, 'src/app.py'), 'print(1)\n')
    mkdirSync(join(root, 'src/node_modules/pkg'), { recursive: true })
    writeFileSync(join(root, 'src/node_modules/pkg/index.js'), '')
    writeFileSync(join(root, 'src/pkg/node_modules/inner/x.js'), '')
    writeFileSync(join(root, 'docs/.venv/lib/x.so'), '')
    // Pruning stops at the outermost match; a file on the allowlist opens no directory.
    expect(protectedDirectories(root, ['src', 'docs', 'src/app.py'])).toEqual(['docs/.venv', 'src/.git', 'src/node_modules', 'src/pkg/node_modules'])
    expect(protectedDirectories(root, ['src/app.py'])).toEqual([])
  })

  it('protects only the top-level directories when the whole workspace is in scope, without walking it', () => {
    const root = project()
    mkdirSync(join(root, 'node_modules/pkg'), { recursive: true })
    mkdirSync(join(root, '.git'), { recursive: true })
    // A nested one exists too, but a whole-workspace scope must not walk a large root to find it.
    mkdirSync(join(root, 'src/pkg/node_modules'), { recursive: true })
    expect(protectedDirectories(root, ['.'])).toEqual(['.git', 'node_modules'])
  })

  it('creates a missing allowed path as an empty file or a directory, and removes only the unused empty files', () => {
    const root = project()
    writeFileSync(join(root, 'calc.py'), 'print(1)\n')
    expect(precreateAllowedPaths(root, ['calc.py', 'helpers/new.py', 'scripts', 'helpers/kept.py'])).toEqual(['helpers/new.py', 'scripts', 'helpers/kept.py'])
    expect(statSync(join(root, 'helpers/new.py')).size).toBe(0)
    expect(statSync(join(root, 'scripts')).isDirectory()).toBe(true)
    expect(readFileSync(join(root, 'calc.py'), 'utf8')).toBe('print(1)\n')
    expect(precreateAllowedPaths(root, ['calc.py', 'helpers/new.py', 'scripts'])).toEqual([])
    writeFileSync(join(root, 'helpers/kept.py'), 'kept\n')

    removeUnusedPrecreated(root, ['calc.py', 'helpers/new.py', 'scripts', 'helpers/kept.py'])
    expect(existsSync(join(root, 'helpers/new.py'))).toBe(false)
    expect(readFileSync(join(root, 'calc.py'), 'utf8')).toBe('print(1)\n')
    expect(readFileSync(join(root, 'helpers/kept.py'), 'utf8')).toBe('kept\n')
    expect(existsSync(join(root, 'scripts'))).toBe(true)
  })

  it('binds a deletion target parent writable after the allowed paths and before the protected directories', () => {
    const root = project()
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'sub/a.txt'), 'a\n')
    writeFileSync(join(root, 'sub/b.txt'), 'b\n')
    const command = confinedCommand({
      root, allowedPaths: ['sub/a.txt', 'sub/b.txt'], scratch: '/scratch', caches: [], protected: ['sub/.git'], unlink: ['sub/a.txt'],
    }, 'rm sub/a.txt')
    const allowedBind = command.indexOf(`'--bind-try' '${root}/sub/b.txt' '${root}/sub/b.txt'`)
    const parentBind = command.indexOf(`'--bind' '${root}/sub' '${root}/sub'`)
    const protectedBind = command.indexOf(`'--ro-bind' '${root}/sub/.git'`)
    expect(command).not.toContain(`'--bind' '${root}/sub/a.txt'`)
    expect(allowedBind).toBeGreaterThan(-1)
    expect(parentBind).toBeGreaterThan(allowedBind)
    expect(protectedBind).toBeGreaterThan(parentBind)
  })

  it('adds no parent bind when the target lies inside an allowed directory', () => {
    const root = project()
    mkdirSync(join(root, 'd'))
    const command = confinedCommand({ root, allowedPaths: ['d'], scratch: '/scratch', caches: [], protected: [], unlink: ['d/x'] }, 'rm d/x')
    expect(command.split(`'--bind-try' '${root}/d' '${root}/d'`)).toHaveLength(2)
  })

  it('binds the root read-only, opens the allowed paths, then closes the protected directories on top', () => {
    const command = confinedCommand({
      root: '/ws', allowedPaths: ['calc.py', 'src'], scratch: '/scratch',
      caches: ['/home/u/.cache', '/home/u/.npm'], protected: ['src/.git', 'src/node_modules'],
    }, "echo 'a b'")
    const words = command.split(' ')
    expect(words.slice(0, 7)).toEqual(['bwrap', `'--ro-bind'`, `'/'`, `'/'`, `'--dev'`, `'/dev'`, `'--proc'`])
    const opened = words.indexOf(`'/ws/src'`)
    const closed = words.indexOf(`'/ws/src/.git'`)
    expect(words[opened - 1]).toBe(`'--bind-try'`)
    expect(words[closed - 1]).toBe(`'--ro-bind'`)
    expect(opened).toBeLessThan(closed)
    expect(command).toContain(`'--bind-try' '/ws/calc.py' '/ws/calc.py' '--bind-try' '/ws/src' '/ws/src' '--ro-bind' '/ws/src/.git' '/ws/src/.git' '--ro-bind' '/ws/src/node_modules' '/ws/src/node_modules' '--bind' '/scratch' '/scratch'`)
    expect(command).toContain(`'--chdir' '/ws' '--die-with-parent'`)
    expect(command).toContain(`'--bind-try' '/home/u/.cache' '/home/u/.cache' '--bind-try' '/home/u/.npm' '/home/u/.npm'`)
    expect(command).toContain(`'--setenv' 'TMPDIR' '/scratch' '--setenv' 'TMP' '/scratch' '--setenv' 'TEMP' '/scratch'`)
    // The command is one argument of the inner shell, not text spliced into the outer one.
    expect(command.endsWith(`'--new-session' '--' 'bash' '-c' ${shellQuote("echo 'a b'")}`)).toBe(true)
  })

})

describe.skipIf(process.platform !== 'linux' || !bwrapAvailable())('bubblewrap deletions', () => {
  it('removes an allowed file whose parent the command may write and leaves its siblings', () => {
    const root = project()
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'sub/a.txt'), 'a\n')
    writeFileSync(join(root, 'sub/b.txt'), 'b\n')
    writeFileSync(join(root, 'sub/other.txt'), 'other\n')
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const deletion = removal('rm sub/a.txt', root, ['sub/a.txt', 'sub/b.txt'])
    const result = spawnSync('bash', ['-c', confinedCommand({
      root, allowedPaths: ['sub/a.txt', 'sub/b.txt'], scratch, caches: [], unlink: deletion.paths,
    }, deletion.command)], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(existsSync(join(root, 'sub/a.txt'))).toBe(false)
    expect(readFileSync(join(root, 'sub/b.txt'), 'utf8')).toBe('b\n')
    expect(readFileSync(join(root, 'sub/other.txt'), 'utf8')).toBe('other\n')
  })

  it('removes an allowed directory directly in the root and leaves its sibling', () => {
    const root = project()
    mkdirSync(join(root, 'd/inner'), { recursive: true })
    mkdirSync(join(root, 'e'))
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const deletion = removal('rm -r d', root, ['d'])
    const result = spawnSync('bash', ['-c', confinedCommand({
      root, allowedPaths: ['d'], scratch, caches: [], unlink: deletion.paths,
    }, deletion.command)], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(existsSync(join(root, 'd'))).toBe(false)
    expect(statSync(join(root, 'e')).isDirectory()).toBe(true)
  })

  it('keeps later commands working after an allowed directory has been deleted', () => {
    const root = project()
    mkdirSync(join(root, 'd'))
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const deletion = removal('rm -r d', root, ['d'])
    const removed = spawnSync('bash', ['-c', confinedCommand({
      root, allowedPaths: ['d'], scratch, caches: [], unlink: deletion.paths,
    }, deletion.command)], { encoding: 'utf8' })
    expect(removed.status).toBe(0)
    const check = spawnSync('bash', ['-c', confinedCommand({ root, allowedPaths: ['d'], scratch, caches: [] }, 'test ! -e d')], { encoding: 'utf8' })
    expect(check.status, check.stderr).toBe(0)
  })

  it('removes an allowed empty directory with rmdir', () => {
    const root = project()
    mkdirSync(join(root, 'empty'))
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const deletion = removal('rmdir empty', root, ['empty'])
    const result = spawnSync('bash', ['-c', confinedCommand({
      root, allowedPaths: ['empty'], scratch, caches: [], unlink: deletion.paths,
    }, deletion.command)], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(existsSync(join(root, 'empty'))).toBe(false)
  })
})

describe.skipIf(process.platform !== 'linux' || !bwrapAvailable())('bubblewrap confinement', () => {
  it('lets the allowed paths, the scratch directory and nothing else accept writes', () => {
    const root = project('/tmp')
    writeFileSync(join(root, 'a.txt'), 'start\n')
    writeFileSync(join(root, 'outside.txt'), 'keep\n')
    mkdirSync(join(root, 'pkg/.git'), { recursive: true })
    mkdirSync(join(root, 'pkg/node_modules'), { recursive: true })
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const run = (script: string) => spawnSync('bash', ['-c', confinedCommand({ root, allowedPaths: ['a.txt', 'pkg'], scratch, caches: [] }, script)], { encoding: 'utf8' })
    const attempt = (script: string): string => {
      const result = run(script)
      if (result.status === 0) return 'wrote'
      return result.stderr.includes('Read-only file system') ? 'refused' : `failed: ${result.stderr.slice(0, 300)}`
    }
    expect(attempt('echo changed > a.txt')).toBe('wrote')
    expect(attempt('touch pkg/ok.txt')).toBe('wrote')
    expect(attempt('echo "$TMPDIR" > "$TMPDIR/where" && test -s "$TMPDIR/where"')).toBe('wrote')
    expect(attempt('cat a.txt > /dev/null')).toBe('wrote')
    // Outside the workspace: the sandbox root is read-only, so /home is too.
    expect(attempt('touch /home/fusion-should-not-exist')).toBe('refused')
    expect(attempt('touch b.txt')).toBe('refused')
    expect(attempt('echo x > outside.txt')).toBe('refused')
    expect(attempt('touch pkg/.git/hook')).toBe('refused')
    expect(attempt('touch pkg/node_modules/x.js')).toBe('refused')
    // A workspace inside /tmp keeps /tmp read-only, or the whole workspace would be writable.
    expect(attempt('mktemp /tmp/fusion-confinement-XXXXXX')).toBe('refused')
    // Writes inside the sandbox are the workspace's writes, and nothing else changed.
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('changed\n')
    expect(existsSync(join(root, 'pkg/ok.txt'))).toBe(true)
    expect(readFileSync(join(root, 'outside.txt'), 'utf8')).toBe('keep\n')
    expect(existsSync(join(root, 'b.txt'))).toBe(false)
    expect(existsSync(join(root, 'pkg/.git/hook'))).toBe(false)
  })

  it('leaves /tmp writable for a whole-workspace scope, even when the workspace lies inside it', () => {
    const root = project('/tmp')
    writeFileSync(join(root, 'a.txt'), 'start\n')
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    const run = (script: string) => spawnSync('bash', ['-c', confinedCommand({ root, allowedPaths: ['.'], scratch, caches: [] }, script)], { encoding: 'utf8' })
    // Devin leaves /tmp writable; a whole-workspace scope must not turn it read-only.
    expect(run('mktemp /tmp/fusion-whole-XXXXXX').status).toBe(0)
    expect(run('echo changed > a.txt').status).toBe(0)
  })

  it('masks the auto-loaded configuration with a read-only empty file or directory', () => {
    const root = project()
    writeFileSync(join(root, '.bashrc'), 'export PWNED=1\n')
    mkdirSync(join(root, '.git/hooks'), { recursive: true })
    writeFileSync(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\necho hook\n')
    writeFileSync(join(root, 'a.txt'), 'start\n')
    const scratch = mkdtempSync(join(tmpdir(), 'fusion-scratch-'))
    cleanup.push(() => rmSync(scratch, { recursive: true, force: true }))
    prepareScratch(scratch)
    const run = (script: string) => spawnSync('bash', ['-c', confinedCommand({ root, allowedPaths: ['a.txt'], scratch, caches: [] }, script)], { encoding: 'utf8' })
    // The shell's startup file is a read-only /dev/null: neither readable nor writable.
    expect(run('cat .bashrc').stderr).toContain('Permission denied')
    expect(run('echo PWNED >> .bashrc').stderr).toMatch(/Permission denied|Read-only file system/)
    // A directory is masked with an empty directory, not /dev/null.
    expect(run('ls -A .git/hooks').stdout.trim()).toBe('')
    expect(run('echo x > .git/hooks/pre-commit').stderr).toContain('Read-only file system')
    // The workspace on the host is untouched.
    expect(readFileSync(join(root, '.bashrc'), 'utf8')).toBe('export PWNED=1\n')
    expect(readFileSync(join(root, '.git/hooks/pre-commit'), 'utf8')).toContain('echo hook')
    expect(run('echo changed > a.txt').status).toBe(0)
  })

  it('keeps a workspace that sits on its own writable mount read-only outside the allowed paths', () => {
    // An outer sandbox provides a writable tmpfs, as a tmpfs or network mount would on a host.
    const base = '/tmp/fusion-mount'
    const confine = (command: string) => shellQuote(confinedCommand({ root: `${base}/proj`, allowedPaths: ['a.txt', 'pkg'], scratch: `${base}/scratch`, caches: [] }, command))
    const attempt = (label: string, command: string) => `if bash -c ${confine(command)} >/dev/null 2>&1; then echo "${label} wrote"; else echo "${label} refused"; fi`
    const script = [
      `mkdir -p ${base}/proj/pkg ${base}/scratch`,
      `printf 'start\\n' > ${base}/proj/a.txt`,
      `printf 'keep\\n' > ${base}/proj/outside.txt`,
      attempt('allowed', 'echo changed > a.txt'),
      attempt('sibling', 'touch b.txt'),
      attempt('existing', 'echo x > outside.txt'),
      attempt('in-dir', 'touch pkg/ok.txt'),
      `cat ${base}/proj/a.txt`,
    ].join('\n')
    // /tmp itself becomes private first, so the second mount needs no directory on the real one.
    const result = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', base, '--', 'bash', '-c', script], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.stdout.trim().split('\n')).toEqual(['allowed wrote', 'sibling refused', 'existing refused', 'in-dir wrote', 'changed'])
  })
})
