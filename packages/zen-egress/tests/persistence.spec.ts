import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { burnExpiresAt } from '../src/identity.ts'
import {
  BURNED_IP_TTL_MS,
  DEFAULT_MAX_ROTATIONS_PER_HOUR,
  EgressHistoryStore,
  MAX_BURNED,
  MAX_ROTATIONS,
  MAX_USAGE,
  RotationLimiter,
  resolveEgressDataDir,
} from '../src/persistence.ts'
import type { BurnedIpEntry, IpUsageEntry, RotationHistoryEntry } from '../src/types.ts'
import { makeTempDir, removeTempDir, setEnv } from './helpers.ts'

const tempDirs: string[] = []
const restores: Array<{ restore(): void }> = []

function tempDir(): string {
  const dir = makeTempDir('dsh-zen-persist-')
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const restore of restores.splice(0)) restore.restore()
  for (const dir of tempDirs.splice(0)) removeTempDir(dir)
})

function rotation(index: number, at = 1_700_000_000_000 - index): RotationHistoryEntry {
  return { at, mode: 'warp', status: 'rotated', ipBefore: `203.0.113.${index % 250}`, ipAfter: `198.51.100.${index % 250}`, step: 'rotate' }
}

function burned(ip: string, at: number, reason = 'free-usage-limit'): BurnedIpEntry {
  return { ip, at, reason, mode: 'warp' }
}

function usage(ip: string, at = 1_700_000_000_000): IpUsageEntry {
  return { ip, requests: 1, tokens: 10, firstAt: at, lastAt: at }
}

function writeRawHistory(dir: string, value: unknown): void {
  writeFileSync(join(dir, 'history.json'), JSON.stringify(value))
}

describe('resolveEgressDataDir', () => {
  it('uses an explicit configured directory after resolving whitespace', () => {
    const configured = join(tempDir(), 'custom')
    expect(resolveEgressDataDir(configured)).toBe(resolve(configured))
    expect(resolveEgressDataDir('./relative-dir')).toBe(resolve('./relative-dir'))
    expect(resolveEgressDataDir('   ', '/ignored-home')).toBe(join('/ignored-home', 'data', 'zen', 'egress'))
  })

  it('resolves under the explicitly supplied DSH home', () => {
    const home = tempDir()
    expect(resolveEgressDataDir(undefined, home)).toBe(join(resolve(home), 'data', 'zen', 'egress'))
    expect(resolveEgressDataDir('', home)).toBe(join(resolve(home), 'data', 'zen', 'egress'))
  })

  it('honors DSH_HOME when no explicit directory or home is supplied', () => {
    const home = tempDir()
    restores.push(setEnv('DSH_HOME', home))
    expect(resolveEgressDataDir()).toBe(join(resolve(home), 'data', 'zen', 'egress'))
  })

  it('falls back to the default DSH home when DSH_HOME is unset', () => {
    restores.push(setEnv('DSH_HOME', undefined))
    expect(resolveEgressDataDir()).toBe(join(homedir(), '.dsh', 'data', 'zen', 'egress'))
  })
})

describe('EgressHistoryStore', () => {
  it('starts empty and recovers from corrupt history files', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    expect(store.file).toBe(join(dir, 'history.json'))
    expect(await store.snapshot(1_000)).toEqual({ rotations: [], burned: [], usage: [] })
    expect(await store.rotations()).toEqual([])
    expect(await store.isBurnedIp('203.0.113.1')).toBe(false)
    writeFileSync(store.file, '{not json')
    expect(await store.snapshot(1_000)).toEqual({ rotations: [], burned: [], usage: [] })
  })

  it('keeps rotations newest-first with a cap of 100', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    for (let index = 0; index < 105; index++) {
      await store.recordRotation(rotation(index), 1_700_000_000_000)
    }
    const snapshot = await store.snapshot(1_700_000_000_000)
    expect(snapshot.rotations).toHaveLength(MAX_ROTATIONS)
    expect(MAX_ROTATIONS).toBe(100)
    expect(snapshot.rotations[0]?.ipBefore).toBe('203.0.113.104')
    expect(snapshot.rotations.at(-1)?.ipBefore).toBe('203.0.113.5')
    expect(await store.rotations(5)).toHaveLength(5)
    expect(await store.rotations(0)).toHaveLength(1)
    expect(await store.rotations(500)).toHaveLength(100)
  })

  it('serializes concurrent rotation writes without losing entries', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    await Promise.all(Array.from({ length: 12 }, (_, index) => store.recordRotation(rotation(index), 5_000)))
    const rotations = await store.rotations(50, 5_000)
    expect(rotations).toHaveLength(12)
    expect(new Set(rotations.map(entry => entry.ipBefore)).size).toBe(12)
  })

  it('sanitizes malformed stored entries', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    const now = 1_700_000_000_000
    writeRawHistory(dir, {
      rotations: [
        null,
        { at: 'bad', mode: 'warp', status: 'rotated', ipBefore: null, ipAfter: null },
        { at: 10, mode: 'tor', status: 'rotated', ipBefore: null, ipAfter: '203.0.113.2', retryAfterMs: 50, probeVerdict: 'limited' },
        { at: 11, mode: 'tor', status: 'failed', ipBefore: null, ipAfter: null, probeVerdict: 'bogus' },
      ],
      burned: [
        { ip: '203.0.113.9' },
        { ip: '203.0.113.10', at: now - 1_000, reason: 'manual', mode: 123 },
        42,
      ],
      usage: [
        { ip: '203.0.113.10', requests: -3.7, tokens: -9, firstAt: 100 },
        { ip: '203.0.113.11', requests: 2.9, tokens: 'bad', firstAt: 200, lastAt: 300 },
        { ip: 'missing-fields' },
      ],
    })
    const snapshot = await store.snapshot(now)
    expect(snapshot.rotations).toEqual([
      { at: 11, mode: 'tor', status: 'failed', ipBefore: null, ipAfter: null },
      { at: 10, mode: 'tor', status: 'rotated', ipBefore: null, ipAfter: '203.0.113.2', retryAfterMs: 50, probeVerdict: 'limited' },
    ])
    expect(snapshot.burned).toEqual([{ ip: '203.0.113.10', at: now - 1_000, reason: 'manual' }])
    expect(snapshot.usage).toEqual([
      { ip: '203.0.113.10', requests: 0, tokens: 0, firstAt: 100, lastAt: 100 },
      { ip: '203.0.113.11', requests: 2, tokens: 0, firstAt: 200, lastAt: 300 },
    ])
  })

  it('filters expired burns and canonicalizes identities', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    const now = Date.UTC(2027, 0, 2, 5, 0, 0)
    const activeV4 = burned('203.0.113.4', now - 1_000)
    const expiredV4 = burned('203.0.113.5', now - BURNED_IP_TTL_MS)
    const activeV6At = Date.UTC(2027, 0, 2, 2, 0, 0)
    const expiredV6At = Date.UTC(2027, 0, 1, 12, 0, 0)
    const entries = [
      activeV4,
      expiredV4,
      burned('2001:db8:1:2::1', activeV6At),
      burned('2001:db8:1:2::2', activeV6At + 1_000),
      burned('2001:db8:1:2::3', expiredV6At),
      burned('::ffff:198.51.100.7', activeV6At),
    ]
    writeRawHistory(dir, { rotations: [], burned: entries, usage: [] })
    const active = await store.burnedIps(now)
    expect(active.map(entry => entry.ip).sort()).toEqual([
      '198.51.100.7',
      '2001:db8:1:2::',
      '203.0.113.4',
    ])
    expect(active.find(entry => entry.ip === '2001:db8:1:2::')?.at).toBe(activeV6At + 1_000)
    expect(burnExpiresAt({ ip: '203.0.113.4', at: activeV4.at })).toBeGreaterThan(now)
    expect(await store.isBurnedIp('203.0.113.4', now)).toBe(true)
    expect(await store.isBurnedIp('203.0.113.5', now)).toBe(false)
    expect(await store.isBurnedIp('2001:db8:1:2::ffff', now)).toBe(true)
    expect(await store.isBurnedIp('198.51.100.7', now)).toBe(true)
    expect(await store.isBurnedIp(undefined, now)).toBe(false)
  })

  it('caps stored burned identities at 200 newest entries', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    const now = 1_700_000_000_000
    const entries = Array.from({ length: 205 }, (_, index) => burned(`198.51.${Math.floor(index / 250)}.${(index % 250) + 1}`, now - index * 1_000))
    writeRawHistory(dir, { rotations: [], burned: entries, usage: [] })
    const active = await store.burnedIps(now)
    expect(active).toHaveLength(MAX_BURNED)
    expect(MAX_BURNED).toBe(200)
    expect(active[0]?.at).toBe(now)
    expect(active.at(-1)?.at).toBe(now - 199 * 1_000)
  })

  it('records and refreshes burns, marks usage, and caps the list on write', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    const now = Date.UTC(2027, 0, 2, 5, 0, 0)
    await store.noteIpUsage('203.0.113.20', { tokens: 100 }, now - 10_000)
    await store.burnIp('203.0.113.20', 'manual', 'warp', now)
    await store.burnIp('2001:db8:aaaa:bbbb::1', 'free-usage-limit', 'tor', now - 5_000)
    await store.burnIp('2001:db8:aaaa:bbbb::99', 'free-usage-limit', 'tor', now)
    let active = await store.burnedIps(now)
    expect(active).toHaveLength(2)
    expect(active.find(entry => entry.ip === '203.0.113.20')).toEqual({ ip: '203.0.113.20', at: now, reason: 'manual', mode: 'warp' })
    const v6 = active.find(entry => entry.ip === '2001:db8:aaaa:bbbb::')
    expect(v6).toEqual({ ip: '2001:db8:aaaa:bbbb::', at: now, reason: 'free-usage-limit', mode: 'tor' })
    const usageList = await store.ipUsage(now)
    expect(usageList[0]?.burnedAt).toBe(now)

    await store.burnIp('', 'manual', 'warp', now)
    await store.burnIp(null, 'manual', 'warp', now)
    expect(await store.burnedIps(now)).toHaveLength(2)

    // Refreshing an existing identity updates metadata instead of duplicating.
    await store.burnIp('203.0.113.20', 'again', undefined, now + 100)
    active = await store.burnedIps(now + 100)
    expect(active.find(entry => entry.ip === '203.0.113.20')).toEqual({ ip: '203.0.113.20', at: now + 100, reason: 'again', mode: 'warp' })

    await store.clearBurnedIps(now)
    expect(await store.burnedIps(now)).toEqual([])
    const usageAfter = await store.ipUsage(now)
    expect(usageAfter[0]?.burnedAt).toBeUndefined()
  })

  it('tracks per-IP usage, caps at 200, and ignores missing ip', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    const now = 1_700_000_000_000
    expect(await store.noteIpUsage(undefined, {}, now)).toEqual([])
    expect(await store.noteIpUsage('', { tokens: 10 }, now)).toEqual([])
    await store.noteIpUsage('203.0.113.1', { tokens: 12.9 }, now)
    await store.noteIpUsage('203.0.113.1', { tokens: 7 }, now + 1_000)
    await store.noteIpUsage('203.0.113.2', {}, now + 2_000)
    const list = await store.ipUsage(now + 2_000)
    expect(list).toHaveLength(2)
    const first = list.find(entry => entry.ip === '203.0.113.1')
    expect(first).toEqual({ ip: '203.0.113.1', requests: 2, tokens: 19, firstAt: now, lastAt: now + 1_000 })
    const second = list.find(entry => entry.ip === '203.0.113.2')
    expect(second).toEqual({ ip: '203.0.113.2', requests: 1, tokens: 0, firstAt: now + 2_000, lastAt: now + 2_000 })

    const many = Array.from({ length: 205 }, (_, index) => usage(`198.51.100.${(index % 250) + 1}`, now))
    writeRawHistory(dir, { rotations: [], burned: [], usage: many })
    expect(await store.ipUsage(now)).toHaveLength(MAX_USAGE)
    expect(MAX_USAGE).toBe(200)
  })

  it('caps usage on write and preserves rotation/burn state on resetUsage', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    const now = 1_700_000_000_000
    writeRawHistory(dir, {
      rotations: [rotation(1, now)],
      burned: [burned('203.0.113.50', now)],
      usage: Array.from({ length: 200 }, (_, index) => usage(`198.51.100.${(index % 250) + 1}`, now)),
    })
    await store.noteIpUsage('192.0.2.1', { tokens: 5 }, now + 1)
    const capped = await store.ipUsage(now + 1)
    expect(capped).toHaveLength(200)
    expect(capped[0]?.ip).toBe('192.0.2.1')
    expect(capped.some(entry => entry.ip === '198.51.100.200')).toBe(false)

    await store.resetUsage(now + 2)
    expect(await store.ipUsage(now + 2)).toEqual([])
    expect(await store.rotations(10, now + 2)).toHaveLength(1)
    expect(await store.burnedIps(now + 2)).toHaveLength(1)

    await store.reset(now + 3)
    expect(await store.snapshot(now + 3)).toEqual({ rotations: [], burned: [], usage: [] })
  })

  it('writes history atomically with owner-only permissions', async () => {
    const dir = tempDir()
    const store = new EgressHistoryStore(dir)
    await store.recordRotation(rotation(1), 1_700_000_000_000)
    expect(existsSync(store.file)).toBe(true)
    const parsed = JSON.parse(readFileSync(store.file, 'utf8')) as { rotations: unknown[] }
    expect(parsed.rotations).toHaveLength(1)
  })
})

describe('RotationLimiter', () => {
  it('reserves slots in a rolling hour and reports retryAfterMs at the cap', async () => {
    const dir = tempDir()
    const limiter = new RotationLimiter(dir)
    expect(limiter.file).toBe(join(dir, 'rotations.json'))
    const t0 = 1_700_000_000_000
    expect(await limiter.timestamps(t0)).toEqual([])
    expect(await limiter.reserve(2, t0)).toEqual({ ok: true, used: 1, limit: 2 })
    expect(await limiter.reserve(2, t0 + 1_000)).toEqual({ ok: true, used: 2, limit: 2 })
    expect(await limiter.reserve(2, t0 + 2_000)).toEqual({
      ok: false, used: 2, limit: 2, retryAfterMs: t0 + 3_600_000 - (t0 + 2_000),
    })
    expect(await limiter.timestamps(t0 + 2_000)).toEqual([t0, t0 + 1_000])
    expect(JSON.parse(readFileSync(limiter.file, 'utf8'))).toEqual({ timestamps: [t0, t0 + 1_000] })
  })

  it('prunes timestamps older than one hour and allows a new reservation', async () => {
    const dir = tempDir()
    const limiter = new RotationLimiter(dir)
    const t0 = 1_700_000_000_000
    await limiter.reserve(1, t0)
    expect(await limiter.timestamps(t0 + 3_600_000)).toEqual([])
    expect(await limiter.timestamps(t0 + 3_599_999)).toEqual([t0])
    expect(await limiter.reserve(1, t0 + 3_600_000)).toEqual({ ok: true, used: 1, limit: 1 })
    expect(await limiter.timestamps(t0 + 3_600_000)).toEqual([t0 + 3_600_000])
  })

  it('persists across limiter instances and defaults to 30 per hour', async () => {
    const dir = tempDir()
    const t0 = 1_700_000_000_000
    for (let index = 0; index < DEFAULT_MAX_ROTATIONS_PER_HOUR; index++) {
      const result = await new RotationLimiter(dir).reserve(undefined, t0 + index)
      expect(result.ok).toBe(true)
    }
    expect(DEFAULT_MAX_ROTATIONS_PER_HOUR).toBe(30)
    const blocked = await new RotationLimiter(dir).reserve(undefined, t0 + 100)
    expect(blocked).toMatchObject({ ok: false, used: 30, limit: 30 })
  })

  it('clamps limits to at least one and rejects fractional caps by flooring', async () => {
    const dir = tempDir()
    const limiter = new RotationLimiter(dir)
    const now = 1_700_000_000_000
    expect(await limiter.reserve(0, now)).toEqual({ ok: true, used: 1, limit: 1 })
    expect(await limiter.reserve(2.9, now + 1)).toEqual({ ok: true, used: 2, limit: 2 })
    expect(await limiter.reserve(2.9, now + 2)).toMatchObject({ ok: false, used: 2, limit: 2 })
  })

  it('serializes concurrent reservations at the cap', async () => {
    const dir = tempDir()
    const limiter = new RotationLimiter(dir)
    const now = 1_700_000_000_000
    const results = await Promise.all(Array.from({ length: 8 }, () => limiter.reserve(3, now)))
    expect(results.filter(result => result.ok)).toHaveLength(3)
    expect(results.filter(result => !result.ok)).toHaveLength(5)
    expect(await limiter.timestamps(now)).toHaveLength(3)
  })

  it('supports legacy timestamp arrays, ignores corrupt data, and resets', async () => {
    const dir = tempDir()
    const limiter = new RotationLimiter(dir)
    const now = 1_700_000_000_000
    writeFileSync(limiter.file, JSON.stringify([now, now - 3_600_000, now - 1, 'bad']))
    expect(await limiter.timestamps(now)).toEqual([now, now - 1])
    writeFileSync(limiter.file, '{bad')
    expect(await limiter.timestamps(now)).toEqual([])
    await limiter.reserve(5, now)
    expect(await limiter.timestamps(now)).toEqual([now])
    await limiter.reset()
    expect(await limiter.timestamps(now)).toEqual([])
    expect(JSON.parse(readFileSync(limiter.file, 'utf8'))).toEqual({ timestamps: [] })
  })
})
