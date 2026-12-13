import type { ArtifactRef, WorkOrder } from '../core/contracts.js'
import type { FusionStore } from '../core/task/store.js'
import { saveChangeManifest } from './change-evidence.js'
import type { ChangeBase } from './change-evidence.js'
import type { FrozenCheck } from './checks.js'
import { missingLiteralSpans, rewrittenTests } from './rules.js'
import { changedPaths, gitIgnoredPaths, pathAllowed, snapshotWorkspace } from './workspace.js'
import type { SnapshotScope, WorkspaceSnapshot } from './workspace.js'

export interface AuditResult {
  /** False when the audit could not be completed; the candidate must not be accepted. */
  complete: boolean
  failure?: string
  candidate?: WorkspaceSnapshot
  manifest?: ArtifactRef
  changedPaths: string[]
  /** Changed paths outside allowedPaths and definitionPaths that git does not ignore. Block acceptance. */
  scopeViolations: string[]
  /** Changed paths outside scope that the repository's ignore rules cover. Reported, not blocking. */
  ignoredPathChanges: string[]
  /** Protected acceptance files whose bytes differ from the delegation base. */
  definitionChanged: string[]
  /**
   * Changed files whose pre-edit bytes were not frozen at delegation, so the manifest
   * records them as `unavailable-base` (after content and no patch). Only out-of-scope
   * paths can land here; an in-scope file without frozen bytes fails the audit instead.
   */
  unavailableBase: string[]
  literalSpansMissing: { requirement: number; span: string }[]
  rewrittenTests: { path: string; removedLines: number; deleted?: boolean }[]
}

/**
 * Whole-workspace before/after audit of a Sidekick candidate. The snapshot covers
 * every file in the tree, git-ignored ones included, so a write through `bash` or
 * into an ignored path is visible here even though no file tool was used.
 *
 * Pre-edit bytes come only from what was frozen at delegation (allowedPaths,
 * definitionPaths and any scope the Lead widened). Nothing is re-read from the
 * live workspace afterwards: by then the file already holds the candidate's bytes.
 * An out-of-scope change without frozen bytes is still reported (and still blocks
 * when git does not ignore it); an in-scope one fails the audit, because the Lead
 * would have no diff to review.
 */
export function auditCandidate(input: {
  store: FusionStore
  root: string
  order: WorkOrder
  base: WorkspaceSnapshot
  changeBase?: ChangeBase
  checks: readonly FrozenCheck[]
  requirements: readonly { text: string }[]
  /** What the candidate snapshot covers: the allowed paths under confinement, the whole tree otherwise. */
  scope?: SnapshotScope
  /** Workspace-relative paths the Lead wrote itself; the manifest attributes them to `lead`. */
  leadPaths?: readonly string[]
}): AuditResult {
  const { store, root, order, base, changeBase, checks, requirements } = input
  const result: AuditResult = {
    complete: false, changedPaths: [], scopeViolations: [], ignoredPathChanges: [], definitionChanged: [],
    unavailableBase: [], literalSpansMissing: [], rewrittenTests: [],
  }
  let candidate: WorkspaceSnapshot
  try {
    candidate = snapshotWorkspace(root, input.scope)
  } catch (error) {
    result.failure = error instanceof Error ? error.message : String(error)
    return result
  }
  result.candidate = candidate
  const changes = changedPaths(base, candidate)
  result.changedPaths = changes

  const definitionPaths = [...new Set(checks.flatMap(check => check.definition.definitionPaths))]
  const inScope = (path: string) => pathAllowed(path, order.allowedPaths) || definitionPaths.includes(path)
  const outside = changes.filter(path => !inScope(path))
  const ignored = gitIgnoredPaths(root, outside)
  result.scopeViolations = outside.filter(path => !ignored.has(path))
  result.ignoredPathChanges = outside.filter(path => ignored.has(path))

  const baseDigests = new Map(base.entries.map(entry => [entry.path, entry.digest]))
  const candidateDigests = new Map(candidate.entries.map(entry => [entry.path, entry.digest]))
  result.definitionChanged = definitionPaths.filter(path => baseDigests.get(path) !== candidateDigests.get(path))

  result.literalSpansMissing = missingLiteralSpans(root, requirements, changes)
  result.rewrittenTests = rewrittenTests(store, order.taskId, root, changeBase, changes)

  const frozen = changeBase?.contents ?? {}
  const uncovered = changes.filter(path => baseDigests.has(path) && !Object.hasOwn(frozen, path))
  const uncoveredInScope = uncovered.filter(inScope)
  if (uncoveredInScope.length) {
    result.failure = `Pre-edit bytes of in-scope files were not frozen at delegation, so no diff can be produced: ${uncoveredInScope.join(', ')}`
    return result
  }
  result.unavailableBase = uncovered
  try {
    result.manifest = saveChangeManifest(store, order.taskId, base, candidate, changeBase, { allowUnavailableBase: true, leadPaths: input.leadPaths })
    result.complete = true
  } catch (error) {
    result.failure = error instanceof Error ? error.message : String(error)
  }
  return result
}
