import { lstatSync, readFileSync } from 'node:fs'
import type { TaskId } from '../core/contracts.js'
import type { FusionStore } from '../core/task/store.js'
import type { ChangeBase } from './change-evidence.js'
import type { CheckDefinition } from './checks.js'
import { workspacePath } from './workspace.js'

const STUB_REVIEW = /^(?:placeholder|todo|tbd|n\/?a|none|ok|okay|lgtm|done|accept(?:ed)?|looks good|fine|test)\.?$/i

/** At least a sentence that is not a stock stub. */
export function substantiveReview(reason: string): boolean {
  const text = reason.trim()
  return text.length >= 20 && !STUB_REVIEW.test(text)
}

type LooseCheck = { command: string; id?: string; description?: string; parser?: CheckDefinition['parser'];
  timeoutSeconds?: number; definitionPaths?: readonly string[]; baseline?: CheckDefinition['baseline'] }

/** The parser determines which evidence the frozen check must produce. */
export function normalizeChecks(raw: readonly LooseCheck[]): CheckDefinition[] {
  return raw.map((check, index) => {
    const parser = check.parser ?? 'exit-code'
    return { id: check.id?.trim() || `check-${index + 1}`, description: check.description?.trim() || check.command,
      command: check.command, kind: parser === 'exit-code' ? 'static-check' : 'test', parser, definitionPaths: check.definitionPaths ?? [],
      ...(check.timeoutSeconds === undefined ? {} : { timeoutSeconds: check.timeoutSeconds }),
      ...(check.baseline === undefined ? {} : { baseline: check.baseline }) }
  })
}
/** Whitespace-insensitive, otherwise exact: a requirement must be the user's own words. */
export const normalizeQuote = (text: string) => text.replace(/\s+/g, ' ').trim()
const BARE_CONTINUATION = /^(?:please\s+)?(?:continue|go on|carry on|keep going|proceed|resume|cont|继续|接着做|接着来|接着|往下做|往下|请继续)[.!。！…]*$/i

export function isBareContinuation(text: string): boolean {
  return BARE_CONTINUATION.test(normalizeQuote(text))
}
const IMPLEMENTATION_REQUEST = /(?:\b(?:fix|implement|refactor|patch|repair|correct)\b|\brun\b[\s\S]{0,48}\btests?\b|修复|实现|改正|重构|跑测试|运行测试|不要只(?:做)?计划|do not stop after planning)/i
const PLANNING_REPLY = /(?:\b(?:i will|i'll|i'm going to|i am going to|let me)\b[\s\S]{0,180}\b(?:inspect|delegate|implement|fix|explore|correct|continue|look|check|read|hand(?:\s|-)?off)\b|我将|我会|接下来我会|让我(?:先)?|我先(?:去)?(?:查看|看看|看一下|检查|阅读)(?!了)|准备(?:去)?(?:检查|查看|交给|委托)|交给\s*Sidekick)/i
const DEFINITIONAL_QUESTION = /(?:\bwhat(?:'s|\s+is|\s+are)\b|\bwhat\s+does\b[\s\S]{0,240}\bmeans?\b|\bexplain\b|\bhow\s+do\s+i\b|\bhow\s+does\b|\bwhy\s+(?:do|does|is|are|should)\b|是什么|什么意思|什么是|怎么理解|如何理解|是啥)/i
const NON_MUTATION = /(?:\bwithout\s+changing\s+any\s+files\b|\bexplain\s+only\b|\bdo\s+not\s+edit\s+any\s+files\b|\bwithout\s+editing\s+files\b|\bwithout\s+executing\s+anything\b|\banswer\s+conceptually\b|只讲原理|不要修改文件|只解释概念|不改文件|不要实际执行命令)/i
const EN_COMMAND = String.raw`(?:fix|implement|patch|refactor|repair|correct|change|edit|update|apply|write)\b`
const ZH_COMMAND = String.raw`(?:修复|实现|改正|重构)`
const ZH_COMMAND_LINK = String.raw`(?:然后|并且|并|以及|再|接着)`
/** An imperative to change the workspace. A mention inside "what does X mean" or "如何运行测试" is not one. */
const COMMAND_ACTION = new RegExp([
  String.raw`(?:^|[.!?。！？]\s*)(?:please\s+)?${EN_COMMAND}`,
  String.raw`(?:^|[.!?。！？]\s*)(?:请\s*)?${ZH_COMMAND}`,
  String.raw`\b(?:and then|then)\s+(?:please\s+)?${EN_COMMAND}`,
  String.raw`\band\s+(?:please\s+)?${EN_COMMAND}`,
  String.raw`,?\s*(?:and\s+)?then\s+(?:please\s+)?${EN_COMMAND}`,
  String.raw`(?:然后|并且)(?:请\s*)?${ZH_COMMAND}`,
  String.raw`(?:[，,]\s*)?(?:并|以及|再|接着)(?:请\s*)?${ZH_COMMAND}`,
  String.raw`(?:^|[.!?。！？]\s*|\b(?:and|then)\s+)(?:please\s+)?run\b[\s\S]{0,48}\btests?\b`,
  String.raw`(?:^|[.!?。！？]\s*|(?:[，,]\s*)?${ZH_COMMAND_LINK})(?:请\s*)?(?:跑测试|运行测试)`,
  String.raw`do not stop after planning`,
  String.raw`不要只(?:做)?计划`,
].join('|'), 'i')

/**
 * Drop a definitional or explanation-only clause. The subject of a prefix question
 * ("什么是运行测试") follows the marker; the subject of a suffix question ("实现是什么")
 * precedes it. A trailing imperative ("and fix", "，并实现") stays in place.
 */
function stripDefinitionSubject(sentence: string): string {
  return sentence
    .replace(/\bwhat\s+does\b[\s\S]{0,240}?\bmeans?\b/gi, ' ')
    .replace(/\bwhat(?:'s|\s+is|\s+are)\b[\s\S]{0,240}?[?？]/gi, ' ')
    .replace(/\bexplain\s+what\b[^,.!?。！？]{0,240}?\b(?:is|means|does)\b/gi, ' ')
    .replace(/请?解释(?:一下)?(?:什么是[^，,。！？?!]+|[^，,。！？?!]*?(?:是什么|什么意思))/g, ' ')
    .replace(/(?:什么是|怎么理解|如何理解)[^，,。！？?!]*/g, ' ')
    .replace(/[^，,。！？?!]*?(?:是什么|什么意思|是啥)/g, ' ')
    .replace(/\b(?:please\s+)?explain\s+how\s+to\b(?:(?!\b(?:and|then)\s+)(?![，,]\s*(?:并|以及|再|接着|然后|并且))[\s\S]){0,240}/gi, ' ')
    .replace(/\bhow\s+do\s+i\b(?:(?!\b(?:and|then)\s+)[^?？])*[?？]?/gi, ' ')
    .replace(/\bhow\s+does\b(?:(?!\b(?:and|then)\s+)[^?？])*[?？]?/gi, ' ')
    .replace(/\bwhy\s+(?:do|does|is|are|should)\b(?:(?!\b(?:and|then)\s+)[^?？])*[?？]?/gi, ' ')
    .replace(/请?解释(?:一下)?如何(?:(?![，,]\s*(?:并|以及|再|接着|然后|并且))[^。！？?!])*/g, ' ')
    .replace(/(?:^|[。！？?!]\s*)如何(?:(?![，,]\s*(?:并|以及|再|接着|然后|并且))[^，,。！？?!])*/g, ' ')
    .replace(NON_MUTATION, ' ')
}

/** Sentence breaks. A dot followed by a letter, as in calc.py, stays inside the sentence. */
function sentencesOf(text: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    const cjk = char === '。' || char === '！' || char === '？'
    const latinEnd = (char === '.' || char === '!' || char === '?') && (i === text.length - 1 || /\s/.test(text[i + 1] ?? ''))
    if (!cjk && !latinEnd) continue
    parts.push(text.slice(start, i + 1))
    start = i + 1
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts.map(sentence => sentence.trim()).filter(Boolean)
}

/**
 * True when the user asked for a workspace change. A definitional question that
 * only mentions words like patch or implement is not a change request.
 */
function concreteImplementationRequest(text: string): boolean {
  const normalized = normalizeQuote(text)
  if (!IMPLEMENTATION_REQUEST.test(normalized)) return false
  for (const sentence of sentencesOf(normalized)) {
    const stripped = stripDefinitionSubject(sentence)
    if (COMMAND_ACTION.test(stripped)) return true
    if (!DEFINITIONAL_QUESTION.test(sentence) && IMPLEMENTATION_REQUEST.test(stripped)) return true
  }
  return false
}

export function directTurnLeavesWorkOpen(userTexts: readonly string[], assistantText: string): boolean {
  return PLANNING_REPLY.test(assistantText) || userTexts.some(concreteImplementationRequest)
}

/** Literal code spans (`like this`) a requirement asks for; a candidate that omits them gets flagged. */
export const literalSpans = (text: string) => [...new Set([...text.matchAll(/`([^`\n]{2,120})`/g)].map(match => match[1]!))]
/** Test files by common conventions (Python, JS/TS, Go, Rust and generic test directories). */
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)conftest\.py$/i

/**
 * Existing test files whose original lines were removed or changed (pure additions are not listed). A Worker
 * that rewrites an old test to fit its change hides a regression the maintainers' test would catch
 * (round 4, canvasapi): the Lead must look at these before accepting.
 */
export function rewrittenTests(store: FusionStore, taskId: TaskId, root: string, changeBase: ChangeBase | undefined, changes: readonly string[]): { path: string; removedLines: number; deleted?: boolean }[] {
  if (!changeBase) return []
  return changes.filter(path => TEST_FILE.test(path) && Object.hasOwn(changeBase.contents, path)).flatMap(path => {
    const original = Buffer.from(store.readArtifacts(taskId, [changeBase.contents[path]!.id])[0]!).toString('utf8')
    const removedAll = () => [{ path, removedLines: original.split('\n').filter(line => line.trim()).length, deleted: true }]
    let current: string
    try {
      const target = workspacePath(root, path)
      // A socket or FIFO has no text, and opening one for reading would block: treat it as deleted.
      if (!lstatSync(target).isFile()) return removedAll()
      current = readFileSync(target, 'utf8')
    } catch { return removedAll() }
    const remaining = new Map<string, number>()
    for (const line of current.split('\n')) if (line.trim()) remaining.set(line.trim(), (remaining.get(line.trim()) ?? 0) + 1)
    let removed = 0
    for (const line of original.split('\n')) {
      const key = line.trim(); if (!key) continue
      const count = remaining.get(key) ?? 0
      if (count) remaining.set(key, count - 1); else removed++
    }
    return removed ? [{ path, removedLines: removed }] : []
  })
}

/** Literal `code` spans from user requirements that appear in none of the changed files. */
export function missingLiteralSpans(root: string, requirements: readonly { text: string }[], changes: readonly string[]): { requirement: number; span: string }[] {
  const texts = changes.flatMap(path => {
    try {
      const target = workspacePath(root, path)
      // A socket or FIFO has no text, and reading one would block.
      if (!lstatSync(target).isFile()) return []
      return [readFileSync(target, 'utf8')]
    } catch { return [] }
  })
  return requirements.flatMap((item, index) => literalSpans(item.text)
    .filter(span => !texts.some(text => text.includes(span))).map(span => ({ requirement: index + 1, span })))
}

/** Rework rounds after which a still-failing work order unlocks Lead takeover (enforced-v3). */
export const ESCALATE_AFTER_REWORKS = 2
/** Lead takeover submissions allowed per escalated work order. */
export const MAX_LEAD_SUBMISSIONS = 3
/** The Sidekick is the cheap model: a real task needs room to explore, run and fix. */
export const DEFAULT_POLICY = { maxWorkerSteps: 150, maxReworkRounds: 3, commandMaxSeconds: 600 } as const
