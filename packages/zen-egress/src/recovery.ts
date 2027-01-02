/** Bounded recovery waves shared by provider requests. */
import type { RotationMode, RotationOutcome } from './types.js'

export const AUTO_WAVE_COOLDOWN_MS = 5_000
export const AUTO_WINDOW_MS = 10 * 60_000
export const AUTO_MAX_WAVES_PER_WINDOW = 120
export const AUTO_ROTATE_MAX_ATTEMPTS = 5
export const AUTO_ROTATE_RETRY_DELAY_MS = 1_000
export const AUTO_SETTLE_WAIT_MS = 5_000
export const AUTO_SETTLE_POLL_MS = 100
export const AUTO_PARTICIPANT_CAP = 32
export const AUTO_PARENT_MAX_DEPTH = 16
export const AUTO_PROMPT_TEXT = 'continue'
/** Consecutive limit failures per session before recovery stands down. */
export const RECOVERY_MAX_STRIKES = 12
/** Strikes expire this long after the first failure of the streak. */
export const RECOVERY_STRIKE_TTL_MS = 15 * 60_000
export const READINESS_WAIT_MS = 15_000
export const READINESS_POLL_MS = 250
export const TURN_LATCH_MS = 10 * 60_000

export interface RecoveryWaveOptions {
  readonly cooldownMs?: number
  readonly windowMs?: number
  readonly maxWavesPerWindow?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly participantCap?: number
  readonly maxParentDepth?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /** Optional pre-rotation hook run once per admitted wave before rotation or continue handling. */
  readonly beforeWave?: (participant: RecoveryParticipant) => Promise<void> | void
}

export interface RecoveryWaveResult {
  readonly ok: boolean
  readonly reason?: string
  readonly occurredAt: number
  readonly rotations: readonly RotationOutcome[]
  readonly meter: RotationMode
  readonly prompt?: typeof AUTO_PROMPT_TEXT
  readonly action: 'rotate' | 'continue' | 'skip'
  readonly retryAfterMs?: number
}

export interface RecoveryParticipant {
  readonly sessionId: string
  readonly parentDepth: number
  readonly mode: RotationMode
  readonly autoReset: boolean
  readonly autoRotate: boolean
  readonly autoContinue: boolean
  readonly allowContinue?: boolean
}

export interface RotationDriver {
  rotate(mode: RotationMode, sessionId?: string): Promise<RotationOutcome>
}

export interface RecoveryStrikeOptions {
  readonly maxStrikes?: number
  readonly ttlMs?: number
  readonly now?: () => number
}

/**
 * Per-session consecutive-failure gate. When one session keeps hitting the same
 * free-pool limit despite fresh exit IPs, further waves cannot help (the limit
 * is time- or account-scoped, not exit-IP-scoped), so admission stops until the
 * TTL expires or a successful request clears the streak.
 */
export class RecoveryStrikeGate {
  private readonly strikes = new Map<string, { count: number; startedAt: number }>()
  private readonly maxStrikes: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: RecoveryStrikeOptions = {}) {
    this.maxStrikes = Math.max(1, options.maxStrikes ?? RECOVERY_MAX_STRIKES)
    this.ttlMs = Math.max(1, options.ttlMs ?? RECOVERY_STRIKE_TTL_MS)
    this.now = options.now ?? Date.now
  }

  /** Record one limit failure for the session; true when a recovery wave may proceed. */
  admit(sessionId: string): boolean {
    const now = this.now()
    let entry = this.strikes.get(sessionId)
    if (entry === undefined || now - entry.startedAt > this.ttlMs) {
      entry = { count: 0, startedAt: now }
      this.strikes.set(sessionId, entry)
    }
    entry.count += 1
    return entry.count <= this.maxStrikes
  }

  /** A request finished successfully; the current route works again. */
  clear(sessionId: string): void {
    this.strikes.delete(sessionId)
  }

  reset(): void {
    this.strikes.clear()
  }
}

export interface RecoveryWaveInput {
  readonly participant: RecoveryParticipant
  readonly failedRequestId: string
  readonly detect: boolean
  readonly rotate?: RotationDriver
  readonly requestId?: string
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
}

/**
 * One-wave-at-a-time recovery coordinator. It enforces dedupe, cooldown,
 * rolling window cap, participant cap, and parent depth cap. Rotation attempts
 * are bounded and separated by retryDelayMs. If rotation cannot run, a
 * synthetic invisible `continue` may still be queued when enabled.
 */
export class RecoveryWaveEngine {
  private active = false
  private driver: RotationDriver | undefined
  private readonly waveTimes: number[] = []
  private readonly seen = new Set<string>()
  private readonly seenOrder: string[] = []
  private readonly inFlight = new Map<string, Promise<RecoveryWaveResult>>()
  private readonly cooldownMs: number
  private readonly windowMs: number
  private readonly maxWavesPerWindow: number
  private readonly maxAttempts: number
  private readonly retryDelayMs: number
  private readonly participantCap: number
  private readonly maxParentDepth: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly beforeWave: ((participant: RecoveryParticipant) => Promise<void> | void) | undefined

  constructor(options: RecoveryWaveOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? AUTO_WAVE_COOLDOWN_MS
    this.windowMs = options.windowMs ?? AUTO_WINDOW_MS
    this.maxWavesPerWindow = options.maxWavesPerWindow ?? AUTO_MAX_WAVES_PER_WINDOW
    this.maxAttempts = options.maxAttempts ?? AUTO_ROTATE_MAX_ATTEMPTS
    this.retryDelayMs = options.retryDelayMs ?? AUTO_ROTATE_RETRY_DELAY_MS
    this.participantCap = options.participantCap ?? AUTO_PARTICIPANT_CAP
    this.maxParentDepth = options.maxParentDepth ?? AUTO_PARENT_MAX_DEPTH
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? defaultSleep
    this.beforeWave = options.beforeWave
  }

  private skip(reason: string): RecoveryWaveResult {
    return { ok: false, reason, occurredAt: this.now(), rotations: [], meter: 'warp', action: 'skip' }
  }

  async handle(input: RecoveryWaveInput): Promise<RecoveryWaveResult> {
    if (input.detect !== true) return this.skip('not-limit')
    const p = input.participant
    if (!p.autoReset) return this.skip('auto-reset-disabled')
    if (p.parentDepth > this.maxParentDepth) return this.skip('parent-depth')
    if (this.inFlight.size >= this.participantCap) return this.skip('participant-cap')
    const dedupeKey = `${p.sessionId}\u0000${input.failedRequestId}`
    if (this.seen.has(dedupeKey)) return this.skip('duplicate-request')
    this.remember(dedupeKey)
    const existing = this.inFlight.get(p.sessionId)
    if (existing) return existing

    const now = this.now()
    if (this.active) return this.skip('wave-active')
    const lastWaveAt = this.waveTimes.at(-1)
    if (lastWaveAt !== undefined && now < lastWaveAt + this.cooldownMs) return this.skip('cooldown')
    this.pruneWindow(now)
    if (this.waveTimes.length >= this.maxWavesPerWindow) {
      return { ...this.skip('window-cap'), retryAfterMs: Math.max(0, (this.waveTimes[0] ?? now) + this.windowMs - now) }
    }
    this.active = true
    this.waveTimes.push(now)
    const wave = this.run(p)
    this.inFlight.set(p.sessionId, wave)
    try {
      return await wave
    } finally {
      this.inFlight.delete(p.sessionId)
      this.active = false
    }
  }

  private remember(key: string): void {
    this.seen.add(key)
    this.seenOrder.push(key)
    if (this.seenOrder.length > 1024) {
      const oldest = this.seenOrder.shift()
      if (oldest !== undefined) this.seen.delete(oldest)
    }
  }

  private pruneWindow(now: number): void {
    const cutoff = now - this.windowMs
    while (this.waveTimes.length > 0 && this.waveTimes[0]! < cutoff) this.waveTimes.shift()
  }

  private async run(p: RecoveryParticipant): Promise<RecoveryWaveResult> {
    if (this.beforeWave !== undefined) {
      try { await this.beforeWave(p) } catch { /* pre-wave bookkeeping failures must not block recovery */ }
    }
    const rotations: RotationOutcome[] = []
    if (!p.autoRotate) {
      return this.finish(p, rotations, false, 'rotate-disabled')
    }
    if ((p.mode as string) === 'direct') {
      return this.finish(p, rotations, false, 'no-tunnel')
    }
    const mode = p.mode
    const driver = this.driver
    let last: RotationOutcome | undefined
    let attempts = 0
    if (driver !== undefined) {
      for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
        attempts += 1
        try {
          last = await driver.rotate(mode, p.sessionId)
        } catch (error) {
          last = {
            status: 'failed',
            ipBefore: null,
            ipAfter: null,
            steps: [],
            error: error instanceof Error ? error.message : String(error),
            retryable: true,
          }
        }
        rotations.push(last)
        if (last.status === 'rotated') break
        if (last.status === 'cancelled') break
        if (last.retryable === false) break
        if (last.probeVerdict !== undefined && last.probeVerdict !== 'pass' && last.probeVerdict !== 'limited') break
        if (attempt + 1 < this.maxAttempts) await this.sleep(this.retryDelayMs)
      }
    }
    return this.finish(p, rotations, last?.status === 'rotated', last?.error, last)
  }

  private finish(
    p: RecoveryParticipant,
    rotations: readonly RotationOutcome[],
    rotated: boolean,
    reason?: string,
    last?: RotationOutcome,
  ): RecoveryWaveResult {
    const base = { occurredAt: this.now(), rotations, meter: p.mode }
    if (rotated) return { ...base, ok: true, action: 'rotate' }
    const nonRetryable = last?.retryable === false
      || (last?.probeVerdict !== undefined && last.probeVerdict !== 'pass' && last.probeVerdict !== 'limited')
    if (p.autoContinue && !nonRetryable) {
      return { ...base, ok: true, action: 'continue', prompt: AUTO_PROMPT_TEXT, ...(reason ? { reason } : {}) }
    }
    return {
      ...base,
      ok: false,
      action: 'skip',
      ...(reason ? { reason } : {}),
      ...(last?.retryAfterMs !== undefined ? { retryAfterMs: last.retryAfterMs } : {}),
    }
  }

  bindDriver(driver: RotationDriver): void {
    this.driver = driver
  }

  reset(): void {
    this.active = false
    this.waveTimes.length = 0
    this.seen.clear()
    this.seenOrder.length = 0
    this.inFlight.clear()
  }
}
