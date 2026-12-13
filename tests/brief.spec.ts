import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '../src/core/contracts.js'
import { order } from './helpers.js'
import { buildBrief, buildReworkText, bumpSteps, latestBriefHeader, mergeYield, normalizeReport, parseBriefHeader, pendingUsage, readFailure, readReport, readSteps, reportFile, appendUsage, readYieldRecords, writeFailure, writeReport, YieldCollector } from '../src/sidekick.js'
import type { BriefHeader } from '../src/sidekick.js'

const cleanup: string[] = []
afterEach(() => { for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const headerOf = (brief: string): BriefHeader => parseBriefHeader(brief)!
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'fusion-brief-')); cleanup.push(dir); return dir }

describe('Sidekick brief', () => {
  const work = {
    ...order(), mode: 'implement' as const, allowedPaths: ['src'],
    constraints: [{ id: 'requirement-0', text: 'the message is `hello`', mandatory: true, provenance: 'user' as const, source: { sessionId: SessionId('parent-1'), eventSeq: 0 } }],
  }

  it('starts with a machine header the Sidekick session can read back', () => {
    const dir = temp()
    const brief = buildBrief({ order: work, root: '/repo', brief: 'Make add total its arguments', checks: [{ id: 'tests', description: 'tests', command: 'npm test', kind: 'test', parser: 'exit-code', definitionPaths: [] }],
      knownFailures: [], userTexts: ['please make `hello` appear'], dir, briefRevision: 0, spentSteps: 0 })
    const header = parseBriefHeader(brief)
    expect(header).toMatchObject({ fusion: 1, workOrderId: 'wo-1', workOrderRevision: 1, briefRevision: 0, mode: 'implement', root: '/repo', dir, allowedPaths: ['src'], steps: { spent: 0, limit: 40 } })
    expect(brief.split('\n')[0]).toBe(JSON.stringify(header))
    // The user's own words and the frozen order are in the brief verbatim.
    expect(brief).toContain('please make `hello` appear')
    expect(brief).toContain('"allowedPaths":["src"]')
    expect(brief).toContain('Make add total its arguments')
    expect(brief).toContain('npm test')
    // The host prefixes a task prompt, and an IRC wake wraps the body: the header is still found.
    expect(latestBriefHeader(['hello', brief])?.workOrderId).toBe('wo-1')
    expect(parseBriefHeader(`Complete assignment thoroughly:\n\n${brief}`)?.workOrderId).toBe('wo-1')
    expect(parseBriefHeader(`<irc from="parent" agent="Main">\n${buildReworkText(headerOf(brief), 'x')}\n</irc>`)?.briefRevision).toBe(0)
    expect(parseBriefHeader('not a brief')).toBeUndefined()
    expect(parseBriefHeader('{"fusion":1,"taskId":"t"}')).toBeUndefined()
  })

  it('names pre-existing baseline failures and read-only rules where they apply', () => {
    const dir = temp()
    const brief = buildBrief({ order: work, root: '/repo', brief: 'b', checks: [], knownFailures: [{ check: 'suite', preExisting: ['test_old'] }], userTexts: [], dir, briefRevision: 0, spentSteps: 0 })
    expect(brief).toContain('suite: ["test_old"]')
    const explore = buildBrief({ order: { ...work, mode: 'explore', allowedPaths: [] }, root: '/repo', brief: 'find the parser', checks: [], knownFailures: [], userTexts: [], dir, briefRevision: 0, spentSteps: 0 })
    expect(explore).toContain('Read-only exploration')
    expect(explore).toContain('1–12')
    expect(explore).not.toContain('Acceptance commands')
  })

  it('carries the current header on rework text and keeps the report channel per round', () => {
    const dir = temp()
    const header = { ...parseBriefHeader(buildBrief({ order: work, root: '/repo', brief: 'b', checks: [], knownFailures: [], userTexts: [], dir, briefRevision: 0, spentSteps: 0 }))!, briefRevision: 2, allowedPaths: ['src', 'docs'] }
    const text = buildReworkText(header, 'The add function must total both arguments.')
    expect(parseBriefHeader(text)).toMatchObject({ briefRevision: 2, allowedPaths: ['src', 'docs'] })
    expect(text).toContain('The add function must total both arguments.')

    expect(readReport(dir, 'wo-1', 2)).toBeUndefined()
    writeReport(dir, 'wo-1', 2, { summary: 'fixed add', status: 'completed', unresolved: [] })
    expect(readReport(dir, 'wo-1', 2)).toEqual({ summary: 'fixed add', status: 'completed', unresolved: [] })
    expect(readReport(dir, 'wo-1', 1), 'a report belongs to exactly one brief revision').toBeUndefined()
    expect(reportFile(dir, 'wo-1', 2)).toContain('wo-1-2.json')

    expect(bumpSteps(dir, 'wo-1', 0)).toBe(1)
    expect(readSteps(dir, 'wo-1', 2)).toBe(0)
    expect(bumpSteps(dir, 'wo-1', 2)).toBe(2)
    expect(readSteps(dir, 'wo-1', 2)).toBe(2)
    expect(readSteps(dir, 'wo-1')).toBe(2)
    expect(readSteps(dir, 'wo-other')).toBe(0)
  })

  it('the example in the report section parses through mergeYield and normalizeReport', () => {
    const match = /`\{"data":(\{.+\})\}`/.exec(buildBrief({ order: order(), root: '/repo', dir: mkdtempSync(join(tmpdir(), 'fusion-brief-')), briefRevision: 0, spentSteps: 0, brief: 'b', checks: [], knownFailures: [], userTexts: [], sandbox: 'bwrap' }).replace(/\n+/g, ' '))
    expect(match).not.toBeNull()
    const inner = match![1].replace(/\s+/g, ' ')
    const parsed = JSON.parse(inner) as Record<string, unknown>
    // The model copies the example verbatim: every field in it must already be a valid report.
    const merged = mergeYield(undefined, { data: parsed })
    const report = normalizeReport(merged)
    expect(report).toEqual({ summary: expect.any(String), status: 'completed', unresolved: [] })
  })

  it('records only a host-confirmed yield: success writes the report, everything else stays a diagnosis', () => {
    const dir = temp()
    const header = headerOf(buildBrief({ order: work, root: '/repo', brief: 'b', checks: [], knownFailures: [], userTexts: [], dir, briefRevision: 0, spentSteps: 0 }))
    const collector = new YieldCollector()
    const call = (input: unknown, toolCallId = 'call-1') => collector.call(header, toolCallId, input)
    const result = (event: { toolCallId?: string; input?: unknown; content?: unknown; isError?: boolean; details?: unknown }) =>
      collector.result(header, {
        toolCallId: event.toolCallId ?? 'call-1',
        input: event.input ?? {},
        content: event.content ?? [],
        isError: event.isError ?? false,
        details: event.details,
      })

    // The repro session's two error-only yields: the host answered aborted, no report may exist.
    for (const toolCallId of ['yield-2', 'yield-4']) {
      call({ error: 'The tool call failed' }, toolCallId)
      const verdict = result({ toolCallId, input: { error: 'The tool call failed' }, isError: false, details: { status: 'aborted', error: 'The tool call failed' }, content: [{ type: 'text', text: 'Task aborted: The tool call failed' }] })
      expect(verdict.outcome).toBe('aborted')
      expect(verdict.ok).toBe(false)
      expect(readReport(dir, 'wo-1', 0)).toBeUndefined()
    }
    const aborted = readYieldRecords(dir, 'wo-1', 0)
    expect(aborted.map(record => ({ toolCallId: record.toolCallId, outcome: record.outcome, reason: record.reason }))).toEqual([
      { toolCallId: 'yield-2', outcome: 'aborted', reason: 'The tool call failed' },
      { toolCallId: 'yield-4', outcome: 'aborted', reason: 'The tool call failed' },
    ])

    // A report-shaped error is the same abort: prose never becomes a report through the error channel.
    call({ error: 'Implemented the patch, but 8 tests failed; blocked' }, 'yield-5')
    expect(result({ toolCallId: 'yield-5', input: { error: 'Implemented the patch, but 8 tests failed; blocked' }, isError: false, details: { status: 'aborted', error: 'Implemented the patch, but 8 tests failed; blocked' } }).outcome).toBe('aborted')
    expect(readReport(dir, 'wo-1', 0)).toBeUndefined()

    // data+error is a rejected, retriable call; the same toolCallId then succeeding writes the report.
    const data = { summary: 'created marker.txt', status: 'completed', unresolved: [] }
    call({ error: 'The yield call requires data, not an error.', data }, 'yield-6')
    const rejected = result({ toolCallId: 'yield-6', input: { error: 'x', data }, isError: true, content: [{ type: 'text', text: 'yield cannot contain both data and error' }], details: {} })
    expect(rejected.outcome).toBe('rejected')
    expect(readReport(dir, 'wo-1', 0)).toBeUndefined()
    // omp normalizes ["result"] to a terminal marker for a schema without a result field.
    call({ data, type: ['result'] }, 'yield-7')
    expect(result({ toolCallId: 'yield-7', input: { data, type: ['result'] }, details: { status: 'success', type: 'result', data } })).toMatchObject({ outcome: 'report', ok: true })
    expect(readReport(dir, 'wo-1', 0)).toEqual(data)
    const record = readYieldRecords(dir, 'wo-1', 0).find(item => item.toolCallId === 'yield-7')
    expect(record).toMatchObject({ outcome: 'report', workOrderId: 'wo-1', briefRevision: 0 })
  })

  it('keeps confirmed yield segments staged until the whole report is confirmed, and drops them on abort or a new round', () => {
    const dir = temp()
    const brief = buildBrief({ order: work, root: '/repo', brief: 'b', checks: [], knownFailures: [], userTexts: [], dir, briefRevision: 0, spentSteps: 0 })
    const header = headerOf(brief)
    const collector = new YieldCollector()
    const segment = (toolCallId: string, input: { type: string[]; data: Record<string, unknown> }) => {
      collector.call(header, toolCallId, input)
      return collector.result(header, { toolCallId, input, content: [], isError: false, details: { status: 'success', type: input.type, data: input.data } })
    }
    // Confirmed segments stage but never write a report on their own.
    expect(segment('s1', { type: ['summary'], data: { summary: 'first' } }).outcome).toBe('ignored')
    expect(segment('s2', { type: ['unresolved'], data: { unresolved: 'missing A' } }).outcome).toBe('ignored')
    expect(segment('s3', { type: ['status'], data: { status: 'blocked' } }).outcome).toBe('ignored')
    expect(readReport(dir, 'wo-1', 0)).toBeUndefined()
    // The host's terminal success assembles the confirmed segments into the whole report.
    collector.call(header, 's4', { data: { summary: 'first', status: 'blocked', unresolved: ['missing A'] } })
    expect(collector.result(header, { toolCallId: 's4', input: { data: { summary: 'first', status: 'blocked', unresolved: ['missing A'] } }, content: [], isError: false, details: { status: 'success', data: { summary: 'first', status: 'blocked', unresolved: ['missing A'] } } }).outcome).toBe('report')
    expect(readReport(dir, 'wo-1', 0)).toEqual({ summary: 'first', status: 'blocked', unresolved: ['missing A'] })
  })

  it('an abort after confirmed segments writes no report, and success that is not a report is invalid', () => {
    const dir = temp()
    const brief = buildBrief({ order: work, root: '/repo', brief: 'b', checks: [], knownFailures: [], userTexts: [], dir, briefRevision: 0, spentSteps: 0 })
    const header = headerOf(brief)
    const collector = new YieldCollector()
    const deliver = (toolCallId: string, input: unknown, details: unknown, isError = false) => {
      collector.call(header, toolCallId, input)
      return collector.result(header, { toolCallId, input, content: [], isError, details })
    }
    deliver('p1', { type: ['summary'], data: { summary: 'part' } }, { status: 'success', type: ['summary'], data: { summary: 'part' } })
    deliver('p2', { error: 'The tool call failed' }, { status: 'aborted', error: 'The tool call failed' })
    expect(readReport(dir, 'wo-1', 0)).toBeUndefined()
    // Success whose data is not a well-formed report, an overridden schema and an unknown status are not reports.
    expect(deliver('p3', { data: { note: 'no status' } }, { status: 'success', data: { note: 'no status' } }).outcome).toBe('invalid')
    expect(deliver('p4', { data: { summary: 's', status: 'completed', unresolved: [] } }, { status: 'success', schemaOverridden: true, data: { summary: 's', status: 'completed', unresolved: [] } }).outcome).toBe('invalid')
    expect(deliver('p5', { data: 1 }, { status: 'surprise' }).outcome).toBe('invalid')
    expect(readReport(dir, 'wo-1', 0)).toBeUndefined()
    const outcomes = readYieldRecords(dir, 'wo-1', 0).map(record => record.outcome)
    expect(outcomes).toEqual(['aborted', 'invalid', 'invalid', 'invalid'])
    // A new round starts clean: nothing staged under revision 0 leaks into revision 1.
    const next = { ...header, briefRevision: 1 }
    collector.call(next, 'n1', { type: ['status'], data: { status: 'completed' } })
    collector.result(next, { toolCallId: 'n1', input: { type: ['status'], data: { status: 'completed' } }, content: [], isError: false, details: { status: 'success', type: ['status'], data: { status: 'completed' } } })
    collector.call(next, 'n2', { error: 'crash' })
    collector.result(next, { toolCallId: 'n2', input: { error: 'crash' }, content: [], isError: false, details: { status: 'aborted', error: 'crash' } })
    expect(readReport(dir, 'wo-1', 1)).toBeUndefined()
  })

  it('accepts only a well-formed structured report', () => {
    expect(normalizeReport({ summary: 'done', status: 'completed', unresolved: ['x'], sources: [{ path: 'a.py', startLine: 1, endLine: 3 }] }))
      .toEqual({ summary: 'done', status: 'completed', unresolved: ['x'], sources: [{ path: 'a.py', startLine: 1, endLine: 3 }] })
    expect(normalizeReport({ summary: 'done', status: 'fine' })).toBeUndefined()
    expect(normalizeReport({ status: 'completed' })).toBeUndefined()
    expect(normalizeReport({ summary: 'done', status: 'completed', unresolved: [1, 'a'] })).toEqual({ summary: 'done', status: 'completed', unresolved: ['a'] })
    expect(normalizeReport({ summary: 'done', status: 'completed', sources: [{ path: 'a.py' }] })).toBeUndefined()
  })

  it('merges incremental yield sections into one report and replaces a full object', () => {
    // A full object is the whole report; a section contributes one array element or one scalar.
    let data = mergeYield(undefined, { type: ['summary'], data: { summary: 'first' } })
    data = mergeYield(data, { type: ['unresolved'], data: { unresolved: 'missing A' } })
    data = mergeYield(data, { type: ['unresolved'], data: { unresolved: 'missing B' } })
    data = mergeYield(data, { type: ['status'], data: { status: 'blocked' } })
    expect(normalizeReport(data)).toEqual({ summary: 'first', status: 'blocked', unresolved: ['missing A', 'missing B'] })
    // A JSON string the model sent instead of an object, and a later full object that replaces the parts.
    expect(normalizeReport(mergeYield(undefined, { data: '{"summary":"s","status":"completed","unresolved":[]}' }))).toEqual({ summary: 's', status: 'completed', unresolved: [] })
    expect(normalizeReport(mergeYield(data, { data: { summary: 'whole', status: 'completed', unresolved: [] } }))).toEqual({ summary: 'whole', status: 'completed', unresolved: [] })
    // Nothing usable is not a report: a data-less finalize keeps what exists, garbage is ignored.
    expect(mergeYield(data, { type: 'result' })).toBe(data)
    expect(mergeYield(undefined, { data: 'not json' })).toBeUndefined()
    expect(normalizeReport(mergeYield(undefined, { type: ['summary'], data: { summary: 'only' } }))).toBeUndefined()
  })

  it('carries usage and provider failures from the Sidekick session through files', () => {
    const dir = temp()
    expect(pendingUsage(dir, 'task-1', 0)).toEqual({ records: [], consumed: 0 })
    appendUsage(dir, 'task-1', { role: 'worker', requests: 1, provider: 'p', model: 'm', input: 10, output: 2, cacheRead: 4, usd: '0.001', at: 'now' })
    appendUsage(dir, 'task-1', { role: 'worker', requests: 1, provider: 'p', model: 'm', input: 20, output: 3, cacheRead: 0, usd: null, at: 'later' })
    const first = pendingUsage(dir, 'task-1', 0)
    expect(first.records.map(record => record.usd)).toEqual(['0.001', null])
    expect(pendingUsage(dir, 'task-1', first.consumed).records).toEqual([])
    expect(readFailure(dir, 'task-1', 0)).toBeUndefined()
    writeFailure(dir, 'task-1', 0, { message: 'insufficient_quota: plan limit', at: 'now' })
    expect(readFailure(dir, 'task-1', 0)?.message).toContain('insufficient_quota')
    expect(readFailure(dir, 'task-1', 1)).toBeUndefined()
  })
})
