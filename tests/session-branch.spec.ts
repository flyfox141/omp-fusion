import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { expect, it } from 'vitest'
import { briefTexts, lastAssistantText, promptBoundary, stopReasonOf, textOf, userMessages } from '../src/host/session-branch.js'

const context = (...entries: unknown[]) => ({ sessionManager: { getBranch: () => entries } }) as unknown as ExtensionContext
const user = (id: string, content: string, synthetic = false) => ({ type: 'message', id, message: { role: 'user', content, synthetic } })
const assistant = (id: string) => ({ type: 'message', id, message: {
  role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: id }, { type: 'toolCall', id }],
} })

it('does not invent requests or review evidence on an empty branch', () => {
  const ctx = context()
  expect(userMessages(ctx)).toEqual([])
  expect(promptBoundary(ctx, 'start')).toBeUndefined()
  expect(lastAssistantText(ctx)).toBe('')
  expect(stopReasonOf(ctx, 'call')).toBeNull()
  expect(briefTexts(ctx)).toEqual([])
})

it('uses only real user text for requirements and preserves text block boundaries', () => {
  expect(userMessages(context(user('one', 'original'), user('two', 'aside', true), assistant('answer'))))
    .toEqual([{ id: 'one', text: 'original' }])
  expect(textOf([{ type: 'text', text: 'a' }, { type: 'thinking', text: 'private' }, { type: 'text', text: 'b' }])).toBe('a\nb')
})

it('assigns the same prompt to one boundary before and after append', () => {
  const prior = assistant('prior')
  expect(promptBoundary(context(prior), 'fix')).toBe('prior')
  expect(promptBoundary(context(prior, { ...user('next', 'fix'), parentId: 'prior' }), 'fix')).toBe('prior')
})

it('keeps incoming rework after the brief and skips unrelated custom entries', () => {
  const incoming = { type: 'custom_message', customType: 'irc:incoming', content: [{ type: 'text', text: 'correction' }] }
  expect(briefTexts(context(user('1', 'brief'), { ...incoming, customType: 'notice' }, assistant('2'), incoming)))
    .toEqual(['brief', 'correction'])
})

it('looks back six assistant messages even with intervening user messages', () => {
  const ctx = context(...Array.from({ length: 7 }, (_, i) => [assistant(`tool-${i}`), user(`u-${i}`, 'continue')]).flat())
  expect(lastAssistantText(ctx)).toBe('tool-6')
  expect(stopReasonOf(ctx, 'tool-1')).toBe('toolUse')
  expect(stopReasonOf(ctx, 'tool-0')).toBeNull()
})
