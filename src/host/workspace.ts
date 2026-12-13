import { execFileSync } from 'node:child_process'
import type { Stats } from 'node:fs'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SnapshotId } from '../core/contracts.js'
import { digestOf, sha256Hex } from '../core/digest.js'

// These directories are never evidence. The manifest records the exclusion contract
// explicitly; callers must not describe this as a whole-disk snapshot.
export const SNAPSHOT_EXCLUSIONS = ['.git', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'] as const
// Snapshots walk the whole tree in git and non-git roots alike, so environment and cache
// directories that no ignore rule covers are skipped by name too.
export const FALLBACK_EXCLUSIONS = [...SNAPSHOT_EXCLUSIONS, '.venv', 'venv', '.tox', '.nox', '.eggs', '.gradle', '.next', '.turbo', '.cache'] as const
/**
 * `kind: 'special'` is a socket, FIFO or device node: it has no contents to fingerprint, and
 * its digest names the type (`special:socket`) so creating, deleting or replacing one stays a
 * visible change without any read.
 */
export interface WorkspaceEntry { path: string; kind: 'file' | 'symlink' | 'special'; digest: string; executable: boolean }
export interface WorkspaceSnapshot {
  schemaVersion: 1
  root: string
  excludedDirectoryNames: readonly string[]
  /** Legacy: the reference listed git-tracked and unignored files. This port always walks the tree. */
  ignoreRules?: 'git-exclude-standard'
  entries: readonly WorkspaceEntry[]
  /** The paths a confined snapshot covers; absent for a whole-tree snapshot (every earlier one). */
  scope?: readonly string[]
  id: SnapshotId
}

/**
 * What a snapshot covers. `tree` is every file below the root. `paths` is the named files and
 * directory subtrees: used when a sandbox makes everything else unwritable, so the rest of the
 * tree cannot change and need not be read.
 */
export type SnapshotScope = { kind: 'tree' } | { kind: 'paths'; paths: readonly string[] }

/**
 * The directory a work order's paths are relative to: the session directory, or the one the
 * Lead named instead. A named one must be an existing directory, so a typo cannot send the
 * Sidekick to a path that is created on the way.
 */
export function resolveWorkRoot(requested: string | undefined, sessionDirectory: string): string {
  if (requested === undefined) return sessionDirectory
  if (!isAbsolute(requested)) throw new Error(`root must be an absolute directory path, not ${JSON.stringify(requested)}`)
  let real: string
  try {
    real = realpathSync.native(requested)
  } catch {
    throw new Error(`root is not an accessible directory: ${requested}`)
  }
  if (!statSync(real).isDirectory()) throw new Error(`root must be a directory, not a file: ${requested}`)
  return real
}

export function workspacePath(root: string, path: string): string {
  if (!path || isAbsolute(path) || path.includes('\0')) throw new Error('Workspace paths must be nonempty relative paths')
  const absolute = resolve(root, path)
  const rel = relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Path escapes the workspace')
  // Never traverse a link when interpreting an allowed path or verifier input.
  let current = root
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part)
    try { if (lstatSync(current).isSymbolicLink()) throw new Error('Workspace path traverses a symlink') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return absolute
}

/**
 * The root-relative form of a model-supplied path ('' for the root itself), or undefined outside the workspace.
 * `root` is the canonical (realpath) workspace, but models write the session's own spelling of it: macOS
 * `/tmp/x` for `/private/tmp/x`, a symlinked checkout, another drive-letter case. So an absolute path is
 * matched by the filesystem identity of its ancestors, not by string. The shortest ancestor that is the root
 * wins, so a link below the root is never followed here; workspacePath still refuses one.
 */
export function workspaceRelative(root: string, path: string): string | undefined {
  const absolute = resolve(root, path)
  const ancestors = [absolute]
  for (let parent = dirname(absolute); parent !== ancestors.at(-1); parent = dirname(parent)) ancestors.push(parent)
  for (const candidate of ancestors.reverse()) {
    let real: string
    try { real = realpathSync.native(candidate) } catch { return undefined }
    if (real === root) return relative(candidate, absolute)
  }
  return undefined
}

const MAX_ENTRIES = 200_000
const LARGE_FILE = 16 * 1024 * 1024

/**
 * Paths the repository's ignore rules cover, among the given workspace-relative paths.
 * Best effort: an empty set outside a git work tree or when git cannot answer, which
 * callers treat as "nothing is ignored" (a scope violation stays a violation).
 */
export function gitIgnoredPaths(root: string, paths: readonly string[]): Set<string> {
  if (!paths.length) return new Set()
  try {
    const out = execFileSync('git', ['-C', root, 'check-ignore', '-z', '--stdin'],
      { input: Buffer.from(paths.join('\0')), encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
    return new Set(out.toString('utf8').split('\0').filter(Boolean))
  } catch {
    // Exit 1 ("none ignored") and every other failure are both inconclusive: nothing is ignored.
    return new Set()
  }
}

/** The node type of a path that has no contents, or undefined for a type the manifest cannot describe. */
function specialType(stat: Stats): 'socket' | 'fifo' | 'char' | 'block' | undefined {
  if (stat.isSocket()) return 'socket'
  if (stat.isFIFO()) return 'fifo'
  if (stat.isCharacterDevice()) return 'char'
  if (stat.isBlockDevice()) return 'block'
  return undefined
}

export function snapshotWorkspace(cwd: string, scope: SnapshotScope = { kind: 'tree' }): WorkspaceSnapshot {
  const root = realpathSync.native(cwd)
  const entries: WorkspaceEntry[] = []
  // Every file in the tree is evidence, hidden and git-ignored ones included.
  function add(full: string, path: string, stat: Stats): void {
    if (stat.isSymbolicLink()) {
      entries.push({ path, kind: 'symlink', digest: sha256Hex(readlinkSync(full)), executable: false })
    } else if (stat.isFile()) {
      // A very large file (dataset, binary asset) is fingerprinted by size and mtime instead of content.
      const large = stat.size > LARGE_FILE
      const contents = large ? undefined : readFileSync(full)
      const after = lstatSync(full)
      if (after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || after.size !== (contents?.length ?? stat.size)) throw new Error('Workspace changed while taking the snapshot')
      entries.push({ path, kind: 'file', digest: contents ? sha256Hex(contents) : sha256Hex(`large:${stat.size}:${stat.mtimeMs}`), executable: Boolean(stat.mode & 0o111) })
    } else if (!stat.isDirectory()) {
      // Reading a FIFO or socket would block, so only the type is recorded. The path stays in the
      // manifest: a node that appears, disappears or changes type is still an auditable change.
      const type = specialType(stat)
      if (!type) throw new Error(`Unsupported source file type: ${path}`)
      entries.push({ path, kind: 'special', digest: `special:${type}`, executable: false })
    }
    if (entries.length > MAX_ENTRIES) throw new Error('Workspace exceeds the bounded file manifest; choose a smaller project root')
  }
  function visit(directory: string): void {
    for (const name of readdirSync(directory).sort()) {
      const full = join(directory, name)
      const stat = lstatSync(full)
      if (stat.isDirectory()) { if (!(FALLBACK_EXCLUSIONS as readonly string[]).includes(name)) visit(full); continue }
      add(full, relative(root, full).split(sep).join('/'), stat)
    }
  }
  if (scope.kind === 'tree') {
    // One rule for git and non-git roots: walk the tree and skip the fixed exclusion names.
    visit(root)
  } else {
    for (const path of [...new Set(scope.paths)].sort()) {
      const stat = lstatSync(workspacePath(root, path), { throwIfNoEntry: false })
      // A path that does not exist yet is absent here and present in the snapshot that first sees it.
      if (!stat) continue
      if (stat.isDirectory()) visit(workspacePath(root, path))
      else add(workspacePath(root, path), path, stat)
    }
  }
  const manifest = {
    schemaVersion: 1 as const, root, excludedDirectoryNames: FALLBACK_EXCLUSIONS, entries,
    ...(scope.kind === 'paths' ? { scope: [...new Set(scope.paths)].sort() } : {}),
  }
  return { ...manifest, id: SnapshotId(`source:${digestOf(manifest)}`) }
}

export function changedPaths(before: WorkspaceSnapshot, after: WorkspaceSnapshot): string[] {
  if (before.root !== after.root) throw new Error('Workspace root changed')
  const old = new Map(before.entries.map(entry => [entry.path, digestOf(entry)]))
  const now = new Map(after.entries.map(entry => [entry.path, digestOf(entry)]))
  return [...new Set([...old.keys(), ...now.keys()])].filter(path => old.get(path) !== now.get(path)).sort()
}

/**
 * Workspace-relative allowlist check. `/` always separates segments; `\` is a
 * separator only on Windows — on POSIX it is a legal filename character, so
 * `src\file.ts` must not match a `src` grant there. `.`/`..` segments then
 * resolve lexically, so `src/../outside` (and its backslash form on Windows)
 * never matches a `src` grant. workspacePath only bounds a path to the
 * workspace root; membership in allowedPaths is decided here. Absolute paths
 * (`/x`, `C:\x`, drive-relative `C:x`, UNC), empty paths and NUL are not
 * workspace-relative and never normalize.
 */
export function normalizeRelativePath(path: string): string | undefined {
  if (!path || path.includes('\0') || isAbsolute(path) || (process.platform === 'win32' && /^[a-z]:/i.test(path))) return undefined
  const segments: string[] = []
  for (const segment of path.split(process.platform === 'win32' ? /[\\/]+/ : /\//)) {
    if (!segment || segment === '.') continue
    if (segment === '..') { if (!segments.pop()) return undefined }
    else segments.push(segment)
  }
  return segments.join('/')
}

export function pathAllowed(path: string, allowed: readonly string[]): boolean {
  const normalized = normalizeRelativePath(path)
  if (normalized === undefined) return false
  // `'.'` normalizes to the root: it is the legitimate whole-workspace grant. An empty
  // or absolute allowed entry instead fails normalization above and never authorizes.
  return allowed.some(raw => {
    const prefix = normalizeRelativePath(raw)
    return prefix !== undefined && (prefix === '' || normalized === prefix || normalized.startsWith(`${prefix}/`))
  })
}
