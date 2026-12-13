import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { keepaliveChoice, keepalivePolicy } from '../src/host/cache-policy.js'
import { cacheModels, cacheSetting, loadSettings, saveSettings, withCacheSetting, workflowMode } from '../src/settings.js'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })

describe('cache keepalive choice', () => {
  it('accepts on, off and auto per role; unset stays unset (Lead auto, Worker off at runtime)', () => {
    expect(keepaliveChoice(undefined)).toBeUndefined()
    expect(keepaliveChoice({ lead: 'auto', worker: false })).toEqual({ lead: 'auto', worker: false })
    expect(keepaliveChoice({ lead: true, worker: true })).toEqual({ lead: true, worker: true })
    expect(() => keepaliveChoice({ lead: 'yes', worker: false })).toThrow()
    expect(() => keepaliveChoice({ lead: true })).toThrow()
    expect(() => keepaliveChoice({ lead: true, worker: true, extra: true })).toThrow()
    expect(() => keepaliveChoice([])).toThrow()
  })

  it('defaults the Lead to auto and the Worker to off when fusion.json has no choice', () => {
    expect(keepalivePolicy(undefined, 'lead')).toBe('auto')
    expect(keepalivePolicy(undefined, 'worker')).toBe(false)
    expect(keepalivePolicy({ cacheKeepalive: { lead: false, worker: 'auto' } }, 'lead')).toBe(false)
    expect(keepalivePolicy({ cacheKeepalive: { lead: false, worker: 'auto' } }, 'worker')).toBe('auto')
  })

  it('round-trips cacheKeepalive through fusion.json and drops a refused choice instead of failing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fusion-settings-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    expect(loadSettings(dir)).toEqual({})
    saveSettings(dir, { cacheKeepalive: { lead: 'auto', worker: false } })
    expect(loadSettings(dir).cacheKeepalive).toEqual({ lead: 'auto', worker: false })
    writeFileSync(join(dir, 'fusion.json'), JSON.stringify({ cacheKeepalive: { lead: true } }))
    const loaded = loadSettings(dir)
    expect(loaded.cacheKeepalive).toBeUndefined()
    expect(loaded.invalid).toEqual({ key: 'cacheKeepalive', file: join(dir, 'fusion.json') })
    saveSettings(dir, loaded)
    const persisted = JSON.parse(readFileSync(join(dir, 'fusion.json'), 'utf8')) as { invalid?: unknown; cacheKeepalive?: unknown }
    expect(persisted.invalid).toBeUndefined()
    expect(persisted.cacheKeepalive).toBeUndefined()
    expect(loadSettings(dir).invalid).toBeUndefined()
    expect(() => saveSettings(dir, { cacheKeepalive: { lead: true } as never })).toThrow()
  })

  it('defaults to direct workflow and persists strict mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fusion-settings-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    expect(workflowMode(loadSettings(dir))).toBe('direct')
    saveSettings(dir, { workflow: 'strict' })
    expect(workflowMode(loadSettings(dir))).toBe('strict')
    saveSettings(dir, { workflow: 'direct' })
    expect(workflowMode(loadSettings(dir))).toBe('direct')
  })

  it('keys a per-model choice by provider/model, keeping a model id that contains slashes', () => {
    const saved = withCacheSetting({ lead: 'p/lead' }, 'magpie', 'kimi/k3.1-pro', { mode: 'on', intervalSeconds: 600 })
    expect(saved.cache).toEqual({ 'magpie/kimi/k3.1-pro': { mode: 'on', intervalSeconds: 600 } })
    expect(saved.lead).toBe('p/lead')
    expect(cacheSetting(saved, 'magpie', 'kimi/k3.1-pro')).toEqual({ mode: 'on', intervalSeconds: 600 })
    expect(cacheModels(saved)).toEqual([{ provider: 'magpie', model: 'kimi/k3.1-pro' }])
    expect(withCacheSetting(saved, 'magpie', 'kimi/k3.1-pro', null).cache).toEqual({})
  })
})
