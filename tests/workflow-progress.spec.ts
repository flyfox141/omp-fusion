import { describe, expect, it } from 'vitest'
import { advanceProgress, type ProgressWindow } from '../src/host/workflow.js'

describe('enforced workflow progress', () => {
  it('recognizes alternating repetitions without treating unrelated successes as amnesty', () => {
    let window: ProgressWindow | undefined
    const stalled = ['a', 'b', 'a', undefined, 'b', 'a'].map(fingerprint => {
      const next = advanceProgress(window, { milestone: 'one', fingerprint, role: 'lead' })
      window = next.window
      return next.stalled
    })
    expect(stalled).toEqual([false, false, false, false, false, true])
    expect(advanceProgress(window, { milestone: 'two', fingerprint: 'a', role: 'lead' }).stalled).toBe(false)
  })

  it('allows substantial distinct reading beyond the old arbitrary read limit', () => {
    let window: ProgressWindow | undefined
    for (let i = 0; i < 100; i++) {
      const next = advanceProgress(window, { milestone: 'one', fingerprint: `file-${i}`, role: 'lead' })
      expect(next.stalled).toBe(false)
      expect(next.window.recent.length).toBeLessThanOrEqual(8)
      window = next.window
    }
  })

  it('detects tiny successive reads even when their arguments differ', () => {
    let window: ProgressWindow | undefined
    for (let i = 0; i < 12; i++) {
      const next = advanceProgress(window, { milestone: 'one', fingerprint: `offset-${i}`, tinyPath: 'large.py', role: 'lead' })
      expect(next.stalled).toBe(i === 11)
      window = next.window
    }
  })
})
