/** Detect provider-wide shared free-pool refusals across distinct exits. */

/** Reset hints within this window are treated as the same provider reset. */
export const POOL_REFUSAL_MATCH_MS = 5_000
/** Distinct exits with refusals inside this window confirm a persistent limit. */
export const POOL_REPEAT_THRESHOLD = 2
export const POOL_REPEAT_WINDOW_MS = 5 * 60_000
/** Window used when refusals carry no reset hint. */
export const POOL_FALLBACK_WINDOW_MS = 5 * 60_000
/** Observations older than this are dropped before comparison. */
export const POOL_OBSERVATION_TTL_MS = 10 * 60_000
const MAX_OBSERVATIONS = 32

export interface PoolRefusalObservation {
  readonly exitIp?: string
  readonly retryAfterMs?: number
  readonly resetAt?: number
  readonly observedAt?: number
  readonly source?: 'request' | 'probe' | 'manual'
}

export type PoolLimitEvidence = 'matching-reset' | 'repeated-refusal'

export interface PoolLimitState {
  readonly resetAt: number
  readonly observedAt: number
  /** Remaining wait in milliseconds, computed for the query time. */
  readonly retryAfterMs: number
  readonly evidence: PoolLimitEvidence
  readonly exits: readonly string[]
}

export interface SharedPoolLimitOptions {
  readonly now?: () => number
  readonly matchMs?: number
  readonly repeatThreshold?: number
  readonly repeatWindowMs?: number
  readonly fallbackWindowMs?: number
  readonly observationTtlMs?: number
}

interface Observation {
  readonly exitIp: string
  readonly retryAfterMs?: number
  readonly resetAt?: number
  readonly observedAt: number
  readonly source?: string
}

interface LimitWindow {
  readonly resetAt: number
  readonly observedAt: number
  readonly evidence: PoolLimitEvidence
  readonly exits: readonly string[]
}

function positiveMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  const rounded = Math.ceil(value)
  return rounded > 0 ? rounded : undefined
}

function canonicalExit(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Tracks limited-probe outcomes per exit. A provider-wide shared-pool refusal
 * is confirmed when two distinct fresh exits report refusals with matching
 * reset times (within 5 seconds), or as a fallback when two distinct exits are
 * refused inside the repeat window without usable reset hints. While a window
 * is active callers must skip rotation and exit burning.
 */
export class SharedPoolLimitTracker {
  private readonly now: () => number
  private readonly matchMs: number
  private readonly repeatThreshold: number
  private readonly repeatWindowMs: number
  private readonly fallbackWindowMs: number
  private readonly observationTtlMs: number
  private observations: Observation[] = []
  private window: LimitWindow | undefined

  constructor(options: SharedPoolLimitOptions = {}) {
    this.now = options.now ?? Date.now
    this.matchMs = Math.max(0, options.matchMs ?? POOL_REFUSAL_MATCH_MS)
    this.repeatThreshold = Math.max(2, Math.floor(options.repeatThreshold ?? POOL_REPEAT_THRESHOLD))
    this.repeatWindowMs = Math.max(1, options.repeatWindowMs ?? POOL_REPEAT_WINDOW_MS)
    this.fallbackWindowMs = Math.max(1, options.fallbackWindowMs ?? POOL_FALLBACK_WINDOW_MS)
    this.observationTtlMs = Math.max(1, options.observationTtlMs ?? POOL_OBSERVATION_TTL_MS)
  }

  /** Return the active shared-pool window, clearing it once its reset passes. */
  active(now = this.now()): PoolLimitState | undefined {
    if (this.window === undefined) return undefined
    if (now >= this.window.resetAt) {
      this.clear()
      return undefined
    }
    return {
      resetAt: this.window.resetAt,
      observedAt: this.window.observedAt,
      retryAfterMs: Math.max(1, this.window.resetAt - now),
      evidence: this.window.evidence,
      exits: this.window.exits,
    }
  }

  /**
   * Record a refusal observed on one exit. Returns the active window when this
   * observation confirms or extends a provider-wide shared-pool limit.
   */
  observeRefusal(observation: PoolRefusalObservation): PoolLimitState | undefined {
    const now = observation.observedAt ?? this.now()
    const current = this.active(now)
    if (current !== undefined) return current
    const exitIp = canonicalExit(observation.exitIp)
    if (exitIp === undefined) return undefined
    this.prune(now)
    const retryAfterMs = positiveMs(observation.retryAfterMs)
    const resetAt = positiveMs(observation.resetAt)
      ?? (retryAfterMs !== undefined ? now + retryAfterMs : undefined)
    const record: Observation = {
      exitIp,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
      observedAt: now,
      ...(observation.source !== undefined ? { source: observation.source } : {}),
    }
    const differentExits = this.observations.filter(item => item.exitIp !== exitIp)
    const matchingReset = resetAt === undefined
      ? undefined
      : differentExits.find(item => item.resetAt !== undefined && Math.abs(item.resetAt - resetAt) <= this.matchMs)
    // Keep only the latest observation per exit so repeated refusals from one
    // exit can never evict evidence gathered from distinct exits.
    this.observations = this.observations.filter(item => item.exitIp !== exitIp)
    this.observations.push(record)
    if (this.observations.length > MAX_OBSERVATIONS) {
      this.observations = this.observations.slice(-MAX_OBSERVATIONS)
    }
    if (matchingReset !== undefined) {
      const until = Math.max(matchingReset.resetAt ?? now, resetAt ?? now)
      this.window = {
        resetAt: until,
        observedAt: now,
        evidence: 'matching-reset',
        exits: [matchingReset.exitIp, exitIp],
      }
      return this.active(now)
    }
    const recent = this.observations.filter(item => now - item.observedAt <= this.repeatWindowMs)
    const distinct = [...new Set(recent.map(item => item.exitIp))]
    if (distinct.length >= this.repeatThreshold) {
      const hintedUntil = Math.max(0, ...recent.map(item => item.resetAt ?? 0))
      const until = hintedUntil > now ? hintedUntil : now + this.fallbackWindowMs
      this.window = {
        resetAt: until,
        observedAt: now,
        evidence: 'repeated-refusal',
        exits: distinct.slice(0, 8),
      }
      return this.active(now)
    }
    return undefined
  }

  /** Clear the window and all observations after a pass or successful request. */
  clear(): void {
    this.window = undefined
    this.observations = []
  }

  reset(): void {
    this.clear()
  }

  private prune(now: number): void {
    const cutoff = now - this.observationTtlMs
    this.observations = this.observations.filter(item => item.observedAt >= cutoff)
  }
}

export function formatPoolLimitWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}
