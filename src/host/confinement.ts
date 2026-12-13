import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { FALLBACK_EXCLUSIONS, normalizeRelativePath, workspacePath } from './workspace.js'

/**
 * Confinement for the Sidekick's shell. The allowlist used to be audited: a whole-tree snapshot
 * before and after showed what a command wrote outside it. A sandbox enforces it instead: only
 * the allowed paths, one scratch directory and the well-known dependency caches are writable,
 * so an out-of-scope write fails where it happens and the snapshot can cover the allowed paths
 * alone.
 */

/** Dependency caches under HOME: installation needs to write them, and they hold no project state. */
export const HOME_CACHES = [
  '.cache', '.npm', '.bun/install/cache', '.deno', '.gradle/caches', '.m2/repository', '.cargo/registry', '.cargo/git',
  '.local/share/pnpm', '.local/share/uv', '.yarn/berry/cache', 'go/pkg/mod',
] as const
/** More read-only re-bindings than this under the allowed paths is not a scope worth describing. */
const MAX_PROTECTED = 500

let available: boolean | undefined

/** Whether this host can confine a shell with bubblewrap; decided once per process. */
export function bwrapAvailable(): boolean {
  if (available === undefined) {
    available = process.platform === 'linux' && spawnSync('bwrap', ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0
  }
  return available
}

/** One shell word: single quotes, with each embedded quote closed, escaped and reopened. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/** Cache directories under HOME that exist on this host. */
export function hostCacheDirectories(): string[] {
  return HOME_CACHES.map(cache => join(homedir(), cache)).filter(path => { try { return lstatSync(path).isDirectory() } catch { return false } })
}

/** The directory at `path`, or undefined when no directory is there. */
const directoryAt = (path: string): Stats | undefined => {
  try { const stat = lstatSync(path); return stat.isDirectory() ? stat : undefined } catch { return undefined }
}

/**
 * Version-control metadata and dependency trees below the allowed paths. Nothing in a work
 * order edits them, and later runs execute what they hold, so they stay read-only even when an
 * allowed directory contains them.
 */
export function protectedDirectories(root: string, allowedPaths: readonly string[]): string[] {
  const names = [...FALLBACK_EXCLUSIONS] as readonly string[]
  const found = new Set<string>()
  for (const allowed of allowedPaths) {
    let stat: Stats
    try { stat = lstatSync(workspacePath(root, allowed)) } catch { continue }
    if (!stat.isDirectory()) continue
    const start = workspacePath(root, allowed)
    if (normalizeRelativePath(allowed) === '') {
      // The whole workspace is in scope. Walking it for VCS and dependency directories costs
      // seconds on a large root (/tmp, a home directory) on every shell call, so only the
      // top-level ones are protected; the auto-loaded paths are masked separately either way.
      for (const name of names) {
        if (lstatSync(join(start, name), { throwIfNoEntry: false })) found.add(name)
      }
      continue
    }
    let listing: string
    // Each name is an alternative: without `-o` find would AND them and match nothing.
    const alternatives = names.flatMap((name, index) => [...(index ? ['-o'] : []), '-name', name])
    // find exits non-zero when a directory below the root cannot be read (another user's files in
    // /tmp, a system directory). It still lists the rest, and those entries are what must stay
    // read-only, so a partial listing is used instead of failing the whole dispatch.
    const result = spawnSync('find', [start, '-type', 'd', '(', ...alternatives, ')', '-prune', '-print'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 })
    if (result.error) throw new Error(`The directories that must stay read-only below ${allowed} could not be listed: ${result.error.message}`)
    listing = result.stdout ?? ''
    for (const line of listing.split('\n').filter(Boolean)) found.add(line.slice(root.length + 1))
    if (found.size > MAX_PROTECTED) throw new Error(`More than ${MAX_PROTECTED} version-control or dependency directories lie below the allowed paths; narrow allowedPaths`)
  }
  return [...found].sort()
}

/**
 * Create the paths an allowlist names so that each can be bound on its own: an existing path is
 * left alone, a missing one with a file extension becomes an empty file, any other a directory.
 * Binding a parent instead would make its other children writable too. Returns what was created.
 */
export function precreateAllowedPaths(root: string, allowedPaths: readonly string[]): string[] {
  const created: string[] = []
  for (const allowed of allowedPaths) {
    const full = workspacePath(root, allowed)
    if (lstatSync(full, { throwIfNoEntry: false })) continue
    if (extname(basename(full)) !== '') {
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, '')
    } else mkdirSync(full, { recursive: true })
    created.push(allowed)
  }
  return created
}

/** Remove the empty files pre-created for an allowlist that the Sidekick never wrote. */
export function removeUnusedPrecreated(root: string, created: readonly string[] | undefined): void {
  for (const path of created ?? []) {
    try {
      const full = workspacePath(root, path)
      const stat = lstatSync(full)
      if (stat.isFile() && stat.size === 0) unlinkSync(full)
    } catch { /* gone, or no longer a plain file: nothing to undo */ }
  }
}

/** A fresh writable directory from the task scratch mounted over a read-only path for one check. */
export interface Overlay { target: string; source: string }

/** The caches vite and vitest write during a run of this repository. */
export const VITE_WRITE_DIRS = ['node_modules/.vite', 'node_modules/.vite-temp'] as const

/**
 * Fresh writable stand-ins for the package-manager caches under `node_modules` that a plain
 * `npx vitest run` writes: the sandbox covers only the allowed paths, so without this the
 * command dies with EROFS before the first test. The Sidekick's own shell and its acceptance
 * commands both get them.
 *
 * A project sits at the root, at an allowed directory or anywhere between: a work order may
 * name a root above the project, or the project itself as its allowed path. So each directory
 * from an allowed path up to the root is looked at, the allowed path included.
 *
 * Vite makes the two directories on its first run in a project. Inside the sandbox it cannot,
 * `node_modules` being read-only there, so a project new to vite would fail its first run: the
 * mount point is made here instead and stays empty under the stand-in.
 */
export function writableOverlays(root: string, scratch: string, id: string, allowedPaths: readonly string[]): Overlay[] {
  const bases = ['']
  for (const raw of allowedPaths) {
    // A file holds no cache, and neither does anything below one.
    for (let base = normalizeRelativePath(raw); base && !bases.includes(base); base = base.includes('/') ? base.slice(0, base.lastIndexOf('/')) : '') {
      if (directoryAt(workspacePath(root, base))) bases.push(base)
    }
  }
  return bases.flatMap((base, baseIndex) => VITE_WRITE_DIRS.flatMap((name, index) => {
    const target = join(root, base, name)
    if (!directoryAt(target)) {
      if (!directoryAt(dirname(target))) return []
      try { mkdirSync(target, { recursive: true }) } catch { return [] }
    }
    const source = `${scratch}/overlays/${id}-${baseIndex}-${index}`
    mkdirSync(source, { recursive: true })
    return [{ target, source }]
  }))
}

export interface Confinement {
  /** Canonical workspace root. */
  root: string
  allowedPaths: readonly string[]
  /** Task-private directory for temporary files; TMPDIR, TMP and TEMP point at it inside. */
  scratch: string
  /** Caches and protected directories; resolved from the host when omitted. */
  caches?: readonly string[]
  protected?: readonly string[]
  /**
   * Root-relative deletion targets. Their parent directory accepts writes for the duration of
   * this one command, because unlinking a directory entry needs write access to the directory.
   */
  /** Auto-loaded paths masked with a read-only /dev/null, after the read-only binds. */
  masked?: readonly string[]
  unlink?: readonly string[]
  /** Fresh sources mounted over their targets, after the read-only binds. */
  overlays?: readonly Overlay[]
}

/**
 * Files and directories a tool loads or runs on its own: the shell's startup files, the VCS and
 * MCP configuration, the IDE's. Each existing one is masked with a read-only `/dev/null`, as Devin's
 * sandbox does, so a Sidekick cannot plant a hook or a command that a later command would run.
 */
export const AUTO_LOADED_PATHS = ['.bashrc', '.bash_profile', '.profile', '.zshrc', '.zprofile',
  '.gitconfig', '.gitmodules', '.mcp.json', 'mcp.json', '.ripgreprc',
  '.git/hooks', '.git/config', '.vscode', '.idea', '.claude'] as const

/** The scratch, with the empty directory used to mask auto-loaded directories. */
export function prepareScratch(scratch: string): void {
  mkdirSync(join(scratch, 'empty'), { recursive: true })
}

/** The auto-loaded paths below the root that exist, as root-relative names. */
export function autoLoadedPaths(root: string): string[] {
  const found: string[] = []
  for (const name of AUTO_LOADED_PATHS) {
    if (lstatSync(workspacePath(root, name), { throwIfNoEntry: false })) found.push(name)
  }
  return found
}

/**
 * The command, wrapped so that only the allowed paths, the scratch directory and the dependency
 * caches accept writes. Everything else is a read-only bind, `.git` and `node_modules` included,
 * so a write outside the scope fails with EROFS at the call that makes it. A path that hardcodes
 * `/tmp` instead of honouring TMPDIR fails the same way.
 *
 * A deletion needs its parent directory writable. `unlink` names root-relative targets that
 * `shellRemoval` has already accepted as a bare `rm`, `rmdir` or `unlink` of paths inside the
 * scope, so each target's parent is bound writable only for that one command: the command
 * cannot touch anything else in it.
 *
 * The mounts land in this order: the allowed paths, a deletion's parent directories, the
 * read-only binds, then the overlays. A later mount covers an earlier one at and below its path.
 */
export function confinedCommand(options: Confinement, command: string): string {
  const { root, allowedPaths, scratch } = options
  const caches = options.caches ?? hostCacheDirectories()
  const protectedPaths = options.protected ?? protectedDirectories(root, allowedPaths)
  const masked = options.masked ?? autoLoadedPaths(root)
  // A file is masked with /dev/null, a directory with an empty one: a file cannot be mounted over a
  // directory. It has to exist before the sandbox is entered: bwrap resolves a bind's source when
  // it mounts it. The caller that runs the sandbox creates the scratch; building the command never
  // writes, so a caller that only describes one may pass a scratch that does not exist.
  const emptyDir = join(scratch, 'empty')
  // The read-only bind of `/` covers every mount below it, a tmpfs or network mount included.
  // Binding those one by one instead aborts the sandbox on one this user may not even stat.
  // Devin's sandbox also leaves /tmp writable, so a tool that hardcodes it keeps working. It is
  // not bound when the workspace lies inside /tmp AND the scope is narrowed: a writable /tmp would
  // then let the Sidekick write outside allowedPaths. A whole-workspace scope keeps /tmp writable.
  const wholeWorkspace = allowedPaths.some(path => normalizeRelativePath(path) === '')
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']
  if (wholeWorkspace || (!root.startsWith('/tmp/') && root !== '/tmp')) args.push('--bind', '/tmp', '/tmp')
  const unlinkTargets = new Set((options.unlink ?? []).map(target => normalizeRelativePath(target)))
  // Allowed paths first: a read-only bind mounted later covers only the directory named. A
  // target itself is left out: a bind would mount it, and a mount point cannot be unlinked.
  // bind-try skips a path the Sidekick deleted, so the check that verifies the deletion still
  // runs. It also avoids an existence-check race when the path appears only when bwrap runs.
  for (const allowed of allowedPaths) {
    if (unlinkTargets.has(normalizeRelativePath(allowed))) continue
    args.push('--bind-try', workspacePath(root, allowed), workspacePath(root, allowed))
  }
  // A target's parent is normally read-only, so unlinking inside it would fail. It already
  // accepts writes when it is an allowed directory or lies below one; bind it otherwise.
  const parents = new Set<string>()
  for (const target of options.unlink ?? []) {
    const normalized = normalizeRelativePath(target)
    if (normalized === undefined || normalized === '') continue
    const parent = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
    let writable = false
    for (const raw of allowedPaths) {
      const allowed = normalizeRelativePath(raw)
      if (allowed === undefined) continue
      if (parent === allowed) {
        if (allowed === '') { writable = true; break }
        try { writable = lstatSync(workspacePath(root, allowed)).isDirectory() } catch { writable = false }
      } else writable = allowed === '' || parent.startsWith(`${allowed}/`)
      if (writable) break
    }
    if (!writable) parents.add(parent)
  }
  for (const parent of parents) {
    const full = parent === '' ? root : workspacePath(root, parent)
    args.push('--bind', full, full)
  }
  for (const path of protectedPaths) args.push('--ro-bind', workspacePath(root, path), workspacePath(root, path))
  // A path an editor, a shell or git would load on its own is empty and read-only in here.
  for (const path of masked) {
    const target = workspacePath(root, path)
    let directory = false
    try { directory = lstatSync(target).isDirectory() } catch { continue }
    // A directory needs an empty directory, which only exists once the caller made the scratch.
    if (directory && !existsSync(emptyDir)) continue
    args.push('--ro-bind', directory ? emptyDir : '/dev/null', target)
  }
  // After the read-only binds: an allowed directory's own `node_modules` is bound read-only just
  // above, and a stand-in mounted earlier would be covered by it.
  for (const overlay of options.overlays ?? []) args.push('--bind', overlay.source, overlay.target)
  args.push('--bind', scratch, scratch)
  for (const cache of caches) args.push('--bind-try', cache, cache)
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) args.push('--setenv', name, scratch)
  // The shell starts in the workspace, as it does outside the sandbox.
  args.push('--chdir', root, '--die-with-parent', '--new-session', '--', 'bash', '-c', command)
  return ['bwrap', ...args.map(shellQuote)].join(' ')
}

/** The Sidekick's own shell, with the same vite cache stand-ins as its acceptance commands. */
export function sidekickCommand(options: Omit<Confinement, 'overlays'>, id: string, command: string): string {
  return confinedCommand({ ...options, overlays: writableOverlays(options.root, options.scratch, id, options.allowedPaths) }, command)
}
