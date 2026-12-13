import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

export type LeadShell = { argv: string[] } | { unavailable: string }

const UNSUPPORTED = 'Fusion runs the Lead shell in a read-only bubblewrap sandbox, which is only available on Linux with bwrap on PATH. The Lead shell is refused here; read, grep, glob and find still work.'

function bwrapPath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.BWRAP && existsSync(env.BWRAP)) return env.BWRAP
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, 'bwrap')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Read-only argv for a Lead shell command: the root filesystem is bound
 * read-only, /tmp is a private tmpfs, and the working directory is bound at its
 * own path so a workspace under /tmp still exists inside the sandbox.
 */
export function leadShellCommand(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): LeadShell {
  if (platform !== 'linux') return { unavailable: UNSUPPORTED }
  const bwrap = bwrapPath(env)
  if (!bwrap) return { unavailable: UNSUPPORTED }
  const root = resolve(cwd)
  const argv = [bwrap, '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp']
  // Overlapping read-only binds are fine; this one restores a workspace that lives under the tmpfs.
  if (root !== '/' && isAbsolute(root)) argv.push('--ro-bind', root, root)
  argv.push('--chdir', root, '--', 'bash', '-lc', command)
  return { argv }
}

export interface ShellResult {
  stdout: string
  stderr: string
  exitCode: number
  killed: boolean
}

export type ShellExec = (argv: string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<ShellResult>

export const hostShellExec: ShellExec = (argv, { cwd, timeoutMs, signal }) => new Promise<ShellResult>((resolvePromise) => {
  const [program, ...args] = argv
  execFile(program!, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, signal }, (error, stdout, stderr) => {
    const killed = Boolean(error && (error.killed || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT' || error.name === 'AbortError'))
    // A spawn failure (bwrap missing, EACCES) carries its reason on the error, not on stderr.
    const spawnFailure = error && typeof error.code !== 'number' && !killed ? `\n${error.message}` : ''
    resolvePromise({
      stdout, stderr: `${stderr}${spawnFailure}`,
      exitCode: error ? (typeof error.code === 'number' ? error.code : killed ? -1 : 1) : 0,
      killed,
    })
  })
})

/** Text a Lead shell call returns to the model. */
export function renderShellResult(result: ShellResult): string {
  return `exit=${result.exitCode}${result.killed ? ' (killed)' : ''}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
}

export interface LeadShellOutcome {
  text: string
  isError: boolean
  details: { exitCode: number; killed: boolean }
}

export const LEAD_SHELL_TIMEOUT = { defaultMs: 120_000, minMs: 1_000, maxMs: 600_000 } as const

/** Run one Lead shell command in the read-only sandbox, or explain why it cannot run. */
export async function runLeadShell(
  command: string,
  cwd: string,
  options: { timeoutMs: number; signal?: AbortSignal },
  exec: ShellExec = hostShellExec,
): Promise<LeadShellOutcome> {
  const shell = leadShellCommand(command, cwd)
  if ('unavailable' in shell) return { text: shell.unavailable, isError: true, details: { exitCode: 127, killed: false } }
  const timeoutMs = Math.min(LEAD_SHELL_TIMEOUT.maxMs, Math.max(LEAD_SHELL_TIMEOUT.minMs, options.timeoutMs))
  const result = await exec(shell.argv, { cwd, timeoutMs, signal: options.signal })
  return { text: renderShellResult(result), isError: result.exitCode !== 0, details: { exitCode: result.exitCode, killed: result.killed } }
}

/** True when bwrap can actually start here; used to decide whether to offer the shell at all. */
export function leadShellWorks(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const shell = leadShellCommand('true', process.cwd(), env, platform)
  if ('unavailable' in shell) return false
  try {
    execFileSync(shell.argv[0]!, shell.argv.slice(1), { stdio: 'ignore', timeout: 10_000 })
    return true
  } catch { return false }
}
