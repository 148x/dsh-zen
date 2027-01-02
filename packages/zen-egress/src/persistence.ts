/** Locked, atomically written rotation history, burned identities, usage, and rotation cap. */
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { burnExpiresAt, canonicalEgressIdentity, nextFreeReset } from './identity.js'
import type { BurnedIpEntry, IpUsageEntry, RotationHistoryEntry } from './types.js'

export const MAX_ROTATIONS = 100
export const MAX_BURNED = 200
export const MAX_USAGE = 200
export const BURNED_IP_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_MAX_ROTATIONS_PER_HOUR = 30

export function resolveEgressDataDir(configured?: string, dshHome?: string): string {
  if (configured && configured.trim().length > 0) return resolve(configured)
  return dshPath({ category: 'data', ...(dshHome === undefined ? {} : { dshHome }) }, 'zen', 'egress')
}

interface Store {
  rotations: RotationHistoryEntry[]
  burned: BurnedIpEntry[]
  usage: IpUsageEntry[]
}

function identityOf(ip: string): string {
  return canonicalEgressIdentity(ip) || ip.trim()
}

function sanitizeRotation(value: unknown): RotationHistoryEntry | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Partial<RotationHistoryEntry>
  if (typeof item.at !== 'number' || typeof item.status !== 'string' || typeof item.mode !== 'string') return undefined
  return {
    at: item.at,
    mode: item.mode,
    status: item.status,
    ipBefore: typeof item.ipBefore === 'string' ? item.ipBefore : null,
    ipAfter: typeof item.ipAfter === 'string' ? item.ipAfter : null,
    ...(typeof item.step === 'string' ? { step: item.step } : {}),
    ...(typeof item.error === 'string' ? { error: item.error } : {}),
    ...(typeof item.retryAfterMs === 'number' ? { retryAfterMs: item.retryAfterMs } : {}),
    ...(isPoolProbeVerdict(item.probeVerdict) ? { probeVerdict: item.probeVerdict } : {}),
  }
}

function isPoolProbeVerdict(value: unknown): value is NonNullable<RotationHistoryEntry['probeVerdict']> {
  return value === 'pass' || value === 'limited' || value === 'auth' || value === 'shape' || value === 'rate-limit' || value === 'error'
}

function sanitizeBurned(value: unknown): BurnedIpEntry | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Partial<BurnedIpEntry>
  if (typeof item.ip !== 'string' || typeof item.at !== 'number' || typeof item.reason !== 'string') return undefined
  const ip = identityOf(item.ip)
  if (!ip) return undefined
  return {
    ip,
    at: item.at,
    reason: item.reason,
    ...(typeof item.mode === 'string' ? { mode: item.mode } : {}),
  }
}

function normalizeBurned(entries: readonly BurnedIpEntry[], now: number): BurnedIpEntry[] {
  const byIdentity = new Map<string, BurnedIpEntry>()
  for (const entry of entries) {
    const canonical = identityOf(entry.ip)
    if (!canonical) continue
    const next = { ...entry, ip: canonical }
    if (burnExpiresAt(next) <= now) continue
    const existing = byIdentity.get(canonical)
    if (!existing || next.at >= existing.at) byIdentity.set(canonical, next)
  }
  return [...byIdentity.values()].sort((a, b) => b.at - a.at).slice(0, MAX_BURNED)
}

function sanitizeUsage(value: unknown): IpUsageEntry | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Partial<IpUsageEntry>
  if (typeof item.ip !== 'string' || typeof item.requests !== 'number' || typeof item.firstAt !== 'number') return undefined
  return {
    ip: item.ip,
    requests: Math.max(0, Math.floor(item.requests)),
    tokens: typeof item.tokens === 'number' && Number.isFinite(item.tokens) ? Math.max(0, Math.floor(item.tokens)) : 0,
    firstAt: item.firstAt,
    lastAt: typeof item.lastAt === 'number' ? item.lastAt : item.firstAt,
    ...(typeof item.burnedAt === 'number' ? { burnedAt: item.burnedAt } : {}),
  }
}

async function readStore(file: string, now: number): Promise<Store> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch {
    return { rotations: [], burned: [], usage: [] }
  }
  const value = raw && typeof raw === 'object' ? raw as Partial<Store> : {}
  const rotations = Array.isArray(value.rotations)
    ? value.rotations.map(sanitizeRotation).filter((item): item is RotationHistoryEntry => item !== undefined)
    : []
  const burned = Array.isArray(value.burned)
    ? normalizeBurned(
        value.burned.map(sanitizeBurned).filter((item): item is BurnedIpEntry => item !== undefined),
        now,
      )
    : []
  const usage = Array.isArray(value.usage)
    ? value.usage.map(sanitizeUsage).filter((item): item is IpUsageEntry => item !== undefined)
    : []
  return {
    rotations: rotations.slice(0, MAX_ROTATIONS),
    burned: burned.slice(0, MAX_BURNED),
    usage: usage.slice(0, MAX_USAGE),
  }
}

async function writeStore(file: string, store: Store): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

export class EgressHistoryStore {
  readonly file: string

  constructor(readonly dataDir: string) {
    this.file = join(dataDir, 'history.json')
  }

  async snapshot(now = Date.now()): Promise<Store> {
    return readStore(this.file, now)
  }

  async rotations(limit = 20, now = Date.now()): Promise<RotationHistoryEntry[]> {
    return (await this.snapshot(now)).rotations.slice(0, Math.max(1, limit))
  }

  async recordRotation(entry: RotationHistoryEntry, now = Date.now()): Promise<RotationHistoryEntry[]> {
    return withFileLock(this.file, async () => {
      const store = await readStore(this.file, now)
      store.rotations = [entry, ...store.rotations].slice(0, MAX_ROTATIONS)
      await writeStore(this.file, store)
      return store.rotations
    })
  }

  async burnedIps(now = Date.now()): Promise<BurnedIpEntry[]> {
    return (await this.snapshot(now)).burned
  }

  async isBurnedIp(ip: string | undefined | null, now = Date.now()): Promise<boolean> {
    const identity = identityOf(ip ?? '')
    if (!identity) return false
    return (await this.snapshot(now)).burned.some(entry => entry.ip === identity)
  }

  async burnIp(ip: string | undefined | null, reason: string, mode?: string, now = Date.now()): Promise<BurnedIpEntry[]> {
    const identity = identityOf(ip ?? '')
    if (!identity) return this.burnedIps(now)
    return withFileLock(this.file, async () => {
      const store = await readStore(this.file, now)
      const existing = store.burned.find(entry => entry.ip === identity)
      if (existing) {
        store.burned = store.burned.map(entry => entry.ip === identity
          ? { ...entry, at: now, reason, ...(mode ? { mode } : {}) }
          : entry)
      } else {
        store.burned.unshift({ ip: identity, at: now, reason, ...(mode ? { mode } : {}) })
      }
      store.burned = normalizeBurned(store.burned, now)
      for (const usage of store.usage) {
        if (identityOf(usage.ip) === identity) usage.burnedAt = now
      }
      await writeStore(this.file, store)
      return store.burned
    })
  }

  async clearBurnedIps(now = Date.now()): Promise<void> {
    await withFileLock(this.file, async () => {
      const store = await readStore(this.file, now)
      store.burned = []
      for (const entry of store.usage) delete entry.burnedAt
      await writeStore(this.file, store)
    })
  }

  async ipUsage(now = Date.now()): Promise<IpUsageEntry[]> {
    return (await this.snapshot(now)).usage
  }

  async noteIpUsage(ip: string | undefined | null, options: { tokens?: number; requests?: number } = {}, now = Date.now()): Promise<IpUsageEntry[]> {
    if (!ip) return this.ipUsage(now)
    return withFileLock(this.file, async () => {
      const store = await readStore(this.file, now)
      const requests = Math.max(0, Math.floor(options.requests ?? 1))
      const existing = store.usage.find(entry => entry.ip === ip)
      if (existing) {
        existing.requests += requests
        if (options.tokens) existing.tokens += Math.max(0, Math.floor(options.tokens))
        existing.lastAt = now
      } else {
        store.usage.unshift({
          ip,
          requests,
          tokens: options.tokens ? Math.max(0, Math.floor(options.tokens)) : 0,
          firstAt: now,
          lastAt: now,
        })
      }
      store.usage = store.usage.slice(0, MAX_USAGE)
      await writeStore(this.file, store)
      return store.usage
    })
  }

  async reset(now = Date.now()): Promise<void> {
    await withFileLock(this.file, async () => {
      await writeStore(this.file, { rotations: [], burned: [], usage: [] })
    })
  }

  /** Clear only usage counters while preserving rotation history and burned identities. */
  async resetUsage(now = Date.now()): Promise<void> {
    await withFileLock(this.file, async () => {
      const store = await readStore(this.file, now)
      store.usage = []
      await writeStore(this.file, store)
    })
  }
}

export type RotationReservation =
  | { readonly ok: true; readonly used: number; readonly limit: number }
  | { readonly ok: false; readonly used: number; readonly limit: number; readonly retryAfterMs: number }

interface RotationFile {
  timestamps: number[]
}

function isRetryableFileLock(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { code?: unknown }).code === 'FILE_LOCK_TIMEOUT'
}

export class RotationLimiter {
  readonly file: string

  constructor(readonly dataDir: string) {
    this.file = join(dataDir, 'rotations.json')
  }

  async timestamps(now = Date.now()): Promise<number[]> {
    const cutoff = now - 3_600_000
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as unknown
      const list = Array.isArray(raw) ? raw : ((raw as Partial<RotationFile> | null)?.timestamps ?? [])
      if (!Array.isArray(list)) return []
      return list.filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > cutoff)
    } catch {
      return []
    }
  }

  /**
   * Reserve one rotation slot in the rolling hour. The lock serializes
   * concurrent callers and the file survives restarts.
   */
  async reserve(limit = DEFAULT_MAX_ROTATIONS_PER_HOUR, now = Date.now()): Promise<RotationReservation> {
    const max = Math.max(1, Math.floor(limit))
    try {
      return await withFileLock(this.file, async () => {
        const timestamps = await this.timestamps(now)
        if (timestamps.length >= max) {
          const oldest = Math.min(...timestamps)
          return {
            ok: false as const,
            used: timestamps.length,
            limit: max,
            retryAfterMs: Math.max(0, oldest + 3_600_000 - now),
          }
        }
        timestamps.push(now)
        await writeFileAtomic(this.file, `${JSON.stringify({ timestamps }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        return { ok: true as const, used: timestamps.length, limit: max }
      }, { waitMs: 5_000 })
    } catch (error) {
      if (!isRetryableFileLock(error)) throw error
      return { ok: false, used: 0, limit: max, retryAfterMs: 5_000 }
    }
  }

  async reset(): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify({ timestamps: [] }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
  }
}

export { nextFreeReset }
