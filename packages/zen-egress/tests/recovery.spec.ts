import { describe, expect, it, vi } from 'vitest'
import {
  AUTO_MAX_WAVES_PER_WINDOW,
  AUTO_PARENT_MAX_DEPTH,
  AUTO_PARTICIPANT_CAP,
  AUTO_PROMPT_TEXT,
  AUTO_ROTATE_MAX_ATTEMPTS,
  AUTO_ROTATE_RETRY_DELAY_MS,
  AUTO_WAVE_COOLDOWN_MS,
  AUTO_WINDOW_MS,
  RecoveryWaveEngine,
  type RecoveryParticipant,
  type RotationDriver,
} from '../src/recovery.ts'
import type { RotationOutcome, RotationStatus } from '../src/types.ts'

function participant(overrides: Partial<RecoveryParticipant> = {}): RecoveryParticipant {
  return {
    sessionId: 'session-a',
    parentDepth: 0,
    mode: 'warp',
    autoReset: true,
    autoRotate: true,
    autoContinue: true,
    ...overrides,
  }
}

function outcome(status: RotationStatus, overrides: Partial<RotationOutcome> = {}): RotationOutcome {
  return {
    status,
    ipBefore: '198.51.100.1',
    ipAfter: status === 'rotated' ? '198.51.100.2' : '198.51.100.1',
    steps: ['rotate'],
    ...overrides,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('recovery constants', () => {
  it('matches the documented defaults', () => {
    expect(AUTO_WAVE_COOLDOWN_MS).toBe(5_000)
    expect(AUTO_WINDOW_MS).toBe(10 * 60_000)
    expect(AUTO_MAX_WAVES_PER_WINDOW).toBe(120)
    expect(AUTO_ROTATE_MAX_ATTEMPTS).toBe(5)
    expect(AUTO_ROTATE_RETRY_DELAY_MS).toBe(1_000)
    expect(AUTO_PARTICIPANT_CAP).toBe(32)
    expect(AUTO_PARENT_MAX_DEPTH).toBe(16)
    expect(AUTO_PROMPT_TEXT).toBe('continue')
  })
})

describe('RecoveryWaveEngine admission limits', () => {
  it('skips non-limit events and disabled auto-reset', async () => {
    const hook = vi.fn()
    const engine = new RecoveryWaveEngine({ beforeWave: hook, cooldownMs: 0 })
    const driver: RotationDriver = { rotate: vi.fn(async () => outcome('rotated')) }
    engine.bindDriver(driver)
    const notLimit = await engine.handle({ participant: participant(), failedRequestId: 'r1', detect: false })
    expect(notLimit).toMatchObject({ ok: false, action: 'skip', reason: 'not-limit', rotations: [] })
    expect(driver.rotate).not.toHaveBeenCalled()
    expect(hook).not.toHaveBeenCalled()

    const disabled = await engine.handle({
      participant: participant({ autoReset: false }), failedRequestId: 'r2', detect: true,
    })
    expect(disabled).toMatchObject({ ok: false, action: 'skip', reason: 'auto-reset-disabled' })
    expect(driver.rotate).not.toHaveBeenCalled()
    expect(hook).not.toHaveBeenCalled()
  })

  it('enforces parent depth cap inclusively', async () => {
    const hook = vi.fn()
    const now = () => 100_000
    const engine = new RecoveryWaveEngine({ beforeWave: hook, cooldownMs: 0, now })
    const tooDeep = await engine.handle({
      participant: participant({ parentDepth: AUTO_PARENT_MAX_DEPTH + 1 }),
      failedRequestId: 'deep',
      detect: true,
    })
    expect(tooDeep).toMatchObject({ ok: false, action: 'skip', reason: 'parent-depth' })
    expect(hook).not.toHaveBeenCalled()

    const allowed = await engine.handle({
      participant: participant({ parentDepth: AUTO_PARENT_MAX_DEPTH, autoRotate: false, autoContinue: false }),
      failedRequestId: 'edge',
      detect: true,
    })
    expect(allowed).toMatchObject({ ok: false, action: 'skip', reason: 'rotate-disabled', meter: 'warp' })
    expect(hook).toHaveBeenCalledTimes(1)

    const custom = new RecoveryWaveEngine({ maxParentDepth: 3, cooldownMs: 0 })
    expect(await custom.handle({ participant: participant({ parentDepth: 4 }), failedRequestId: 'x', detect: true }))
      .toMatchObject({ reason: 'parent-depth' })
    expect((await custom.handle({ participant: participant({ parentDepth: 3, autoRotate: false }), failedRequestId: 'y', detect: true })).reason)
      .toBe('rotate-disabled')
  })

  it('enforces the participant cap while a wave is in flight', async () => {
    const gate = deferred<RotationOutcome>()
    const driver: RotationDriver = { rotate: vi.fn(() => gate.promise) }
    const engine = new RecoveryWaveEngine({ participantCap: 1, cooldownMs: 0 })
    engine.bindDriver(driver)
    const first = engine.handle({ participant: participant({ sessionId: 's1' }), failedRequestId: 'r1', detect: true })
    await Promise.resolve()
    const second = await engine.handle({ participant: participant({ sessionId: 's2' }), failedRequestId: 'r2', detect: true })
    expect(second).toMatchObject({ ok: false, action: 'skip', reason: 'participant-cap' })
    gate.resolve(outcome('rotated'))
    expect(await first).toMatchObject({ ok: true, action: 'rotate' })
    expect(driver.rotate).toHaveBeenCalledTimes(1)
  })

  it('dedupes the same failed request and returns the in-flight wave for the same session', async () => {
    const gate = deferred<RotationOutcome>()
    const driver: RotationDriver = { rotate: vi.fn(() => gate.promise) }
    const engine = new RecoveryWaveEngine({ cooldownMs: 0 })
    engine.bindDriver(driver)
    const first = engine.handle({ participant: participant(), failedRequestId: 'req-1', detect: true })
    await Promise.resolve()
    const duplicate = await engine.handle({ participant: participant(), failedRequestId: 'req-1', detect: true })
    expect(duplicate).toMatchObject({ ok: false, action: 'skip', reason: 'duplicate-request' })
    const sameSession = engine.handle({ participant: participant(), failedRequestId: 'req-2', detect: true })
    gate.resolve(outcome('rotated'))
    const [firstResult, sameResult] = await Promise.all([first, sameSession])
    expect(firstResult).toMatchObject({ ok: true, action: 'rotate' })
    expect(sameResult).toBe(firstResult)
    expect(driver.rotate).toHaveBeenCalledTimes(1)
    const later = await engine.handle({ participant: participant(), failedRequestId: 'req-1', detect: true })
    expect(later).toMatchObject({ reason: 'duplicate-request' })
  })

  it('skips a concurrent wave from another session with wave-active', async () => {
    const gate = deferred<RotationOutcome>()
    const engine = new RecoveryWaveEngine({ cooldownMs: 0 })
    engine.bindDriver({ rotate: () => gate.promise })
    const first = engine.handle({ participant: participant({ sessionId: 's1' }), failedRequestId: 'r1', detect: true })
    await Promise.resolve()
    const other = await engine.handle({ participant: participant({ sessionId: 's2' }), failedRequestId: 'r2', detect: true })
    expect(other).toMatchObject({ ok: false, action: 'skip', reason: 'wave-active' })
    gate.resolve(outcome('rotated'))
    await first
  })

  it('enforces cooldown measured from the last admitted wave', async () => {
    let now = 100_000
    const engine = new RecoveryWaveEngine({
      cooldownMs: 5_000,
      now: () => now,
      sleep: async () => {},
    })
    const first = await engine.handle({
      participant: participant({ autoRotate: false, autoContinue: false }), failedRequestId: '1', detect: true,
    })
    expect(first.action).toBe('skip')
    expect(first.reason).toBe('rotate-disabled')
    now = 102_000
    const blocked = await engine.handle({
      participant: participant({ sessionId: 's2', autoRotate: false, autoContinue: false }), failedRequestId: '2', detect: true,
    })
    expect(blocked).toMatchObject({ ok: false, action: 'skip', reason: 'cooldown', occurredAt: 102_000 })
    now = 105_000
    const atBoundary = await engine.handle({
      participant: participant({ sessionId: 's3', autoRotate: false, autoContinue: false }), failedRequestId: '3', detect: true,
    })
    expect(atBoundary.reason).toBe('rotate-disabled')
  })

  it('enforces the rolling window cap and prunes expired waves', async () => {
    let now = 1_000
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      windowMs: 10_000,
      maxWavesPerWindow: 2,
      now: () => now,
    })
    const p = (sessionId: string): RecoveryParticipant => participant({ sessionId, autoRotate: false, autoContinue: false })
    await engine.handle({ participant: p('a'), failedRequestId: '1', detect: true })
    now = 2_000
    await engine.handle({ participant: p('b'), failedRequestId: '2', detect: true })
    now = 3_000
    const capped = await engine.handle({ participant: p('c'), failedRequestId: '3', detect: true })
    expect(capped).toMatchObject({ ok: false, action: 'skip', reason: 'window-cap', retryAfterMs: 8_000 })

    now = 11_000
    const stillCapped = await engine.handle({ participant: p('d'), failedRequestId: '4', detect: true })
    expect(stillCapped.reason).toBe('window-cap')

    now = 12_001
    const admitted = await engine.handle({ participant: p('e'), failedRequestId: '5', detect: true })
    expect(admitted.reason).toBe('rotate-disabled')
  })
})

describe('RecoveryWaveEngine decisions', () => {
  it('runs autoReset continue waves when autoRotate is disabled', async () => {
    const hook = vi.fn()
    const engine = new RecoveryWaveEngine({ beforeWave: hook, cooldownMs: 0 })
    const result = await engine.handle({
      participant: participant({ autoRotate: false, autoContinue: true, mode: 'tor' }),
      failedRequestId: 'r1',
      detect: true,
    })
    expect(result).toEqual({
      ok: true,
      action: 'continue',
      prompt: 'continue',
      reason: 'rotate-disabled',
      rotations: [],
      meter: 'tor',
      occurredAt: expect.any(Number),
    })
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('handles direct mode as no-tunnel without calling the driver', async () => {
    const driver: RotationDriver = { rotate: vi.fn(async () => outcome('rotated')) }
    const engine = new RecoveryWaveEngine({ cooldownMs: 0 })
    engine.bindDriver(driver)
    const result = await engine.handle({
      participant: participant({ mode: 'direct' as never, autoContinue: true }),
      failedRequestId: 'r1',
      detect: true,
    })
    expect(result).toMatchObject({ ok: true, action: 'continue', prompt: 'continue', reason: 'no-tunnel', rotations: [] })
    expect(driver.rotate).not.toHaveBeenCalled()
  })

  it('returns skip when rotation is unavailable and autoContinue is disabled', async () => {
    const engine = new RecoveryWaveEngine({ cooldownMs: 0 })
    const result = await engine.handle({
      participant: participant({ autoRotate: true, autoContinue: false }),
      failedRequestId: 'no-driver',
      detect: true,
    })
    expect(result).toMatchObject({ ok: false, action: 'skip', rotations: [], meter: 'warp' })
    expect(result.reason).toBeUndefined()
  })

  it('queues continue when no driver is bound and autoContinue is enabled', async () => {
    const engine = new RecoveryWaveEngine({ cooldownMs: 0 })
    const result = await engine.handle({
      participant: participant({ autoRotate: true, autoContinue: true }),
      failedRequestId: 'no-driver',
      detect: true,
    })
    expect(result).toMatchObject({ ok: true, action: 'continue', prompt: 'continue', rotations: [] })
  })
})

describe('RecoveryWaveEngine rotation attempts', () => {
  it('retries bounded times with fake sleep until a rotation succeeds', async () => {
    const sleeps: number[] = []
    const driver = {
      rotate: vi.fn()
        .mockResolvedValueOnce(outcome('same_ip', { error: 'same exit' }))
        .mockResolvedValueOnce(outcome('failed', { error: 'temporary' }))
        .mockResolvedValueOnce(outcome('rotated', { ipAfter: '198.51.100.9' })),
    }
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 5,
      retryDelayMs: 250,
      sleep: async ms => { sleeps.push(ms) },
    })
    engine.bindDriver(driver)
    const result = await engine.handle({ participant: participant(), failedRequestId: 'r1', detect: true })
    expect(result.ok).toBe(true)
    expect(result.action).toBe('rotate')
    expect(result.rotations).toHaveLength(3)
    expect(result.rotations.at(-1)).toMatchObject({ status: 'rotated', ipAfter: '198.51.100.9' })
    expect(driver.rotate).toHaveBeenCalledTimes(3)
    expect(driver.rotate).toHaveBeenCalledWith('warp', 'session-a')
    expect(sleeps).toEqual([250, 250])
  })

  it('stops after maxAttempts and surfaces the last error and retryAfterMs', async () => {
    const sleeps: number[] = []
    const driver = {
      rotate: vi.fn(async () => outcome('failed', { error: 'still limited', retryAfterMs: 4_200 })),
    }
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 3,
      retryDelayMs: 10,
      sleep: async ms => { sleeps.push(ms) },
    })
    engine.bindDriver(driver)
    const result = await engine.handle({
      participant: participant({ autoContinue: false }),
      failedRequestId: 'r1',
      detect: true,
    })
    expect(result).toMatchObject({
      ok: false,
      action: 'skip',
      reason: 'still limited',
      retryAfterMs: 4_200,
    })
    expect(result.rotations).toHaveLength(3)
    expect(sleeps).toEqual([10, 10])
  })

  it('stops immediately on non-retryable outcomes and does not queue continue', async () => {
    const sleeps: number[] = []
    const driver = {
      rotate: vi.fn(async () => outcome('failed', {
        error: 'pool limit', step: 'pool-limit', retryable: false, probeVerdict: 'limited',
      })),
    }
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 5,
      retryDelayMs: 10,
      sleep: async ms => { sleeps.push(ms) },
    })
    engine.bindDriver(driver)
    const result = await engine.handle({
      participant: participant({ autoContinue: true }),
      failedRequestId: 'r1',
      detect: true,
    })
    expect(result).toMatchObject({ ok: false, action: 'skip', reason: 'pool limit' })
    expect(result.rotations).toHaveLength(1)
    expect(driver.rotate).toHaveBeenCalledTimes(1)
    expect(sleeps).toEqual([])
  })

  it('stops immediately on non-exit probe verdicts and does not queue continue', async () => {
    const sleeps: number[] = []
    const driver = {
      rotate: vi.fn(async () => outcome('failed', {
        error: 'shape rejected', step: 'probe-shape', probeVerdict: 'shape',
      })),
    }
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 5,
      retryDelayMs: 10,
      sleep: async ms => { sleeps.push(ms) },
    })
    engine.bindDriver(driver)
    const result = await engine.handle({
      participant: participant({ autoContinue: true }),
      failedRequestId: 'r1',
      detect: true,
    })
    expect(result).toMatchObject({ ok: false, action: 'skip', reason: 'shape rejected' })
    expect(result.rotations).toHaveLength(1)
    expect(driver.rotate).toHaveBeenCalledTimes(1)
    expect(sleeps).toEqual([])
  })

  it('retries after a limited probe verdict until a usable exit is found', async () => {
    const driver = {
      rotate: vi.fn()
        .mockResolvedValueOnce(outcome('failed', {
          error: 'exit limited', step: 'probe-limited', probeVerdict: 'limited', retryable: true,
        }))
        .mockResolvedValueOnce(outcome('rotated', { ipAfter: '198.51.100.9' })),
    }
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 5,
      retryDelayMs: 0,
      sleep: async () => {},
    })
    engine.bindDriver(driver)
    const result = await engine.handle({ participant: participant(), failedRequestId: 'r1', detect: true })
    expect(result).toMatchObject({ ok: true, action: 'rotate' })
    expect(result.rotations).toHaveLength(2)
    expect(driver.rotate).toHaveBeenCalledTimes(2)
  })

  it('stops immediately on cancelled outcomes and does not sleep', async () => {
    const sleeps: number[] = []
    const driver = { rotate: vi.fn(async () => outcome('cancelled', { error: 'cancelled by user' })) }
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 5,
      retryDelayMs: 50,
      sleep: async ms => { sleeps.push(ms) },
    })
    engine.bindDriver(driver)
    const result = await engine.handle({
      participant: participant({ autoContinue: false }),
      failedRequestId: 'r1',
      detect: true,
    })
    expect(result).toMatchObject({ ok: false, action: 'skip', reason: 'cancelled by user' })
    expect(result.rotations).toHaveLength(1)
    expect(driver.rotate).toHaveBeenCalledTimes(1)
    expect(sleeps).toEqual([])
  })

  it('wraps thrown driver errors as failed outcomes and keeps trying', async () => {
    const driver = {
      rotate: vi.fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockRejectedValueOnce('string error')
        .mockResolvedValueOnce(outcome('rotated')),
    }
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 4,
      retryDelayMs: 1,
      sleep: async () => {},
    })
    engine.bindDriver(driver)
    const result = await engine.handle({ participant: participant(), failedRequestId: 'r1', detect: true })
    expect(result.ok).toBe(true)
    expect(result.rotations.map(entry => entry.error)).toEqual(['boom', 'string error', undefined])
    expect(result.rotations[0]).toMatchObject({ status: 'failed', ipBefore: null, ipAfter: null, steps: [] })
  })

  it('returns continue with the last error when attempts fail and autoContinue is enabled', async () => {
    const engine = new RecoveryWaveEngine({
      cooldownMs: 0,
      maxAttempts: 2,
      retryDelayMs: 0,
      sleep: async () => {},
    })
    engine.bindDriver({ rotate: async () => outcome('unverified', { error: 'exit unverified' }) })
    const result = await engine.handle({
      participant: participant({ mode: 'tor', autoContinue: true }),
      failedRequestId: 'r1',
      detect: true,
    })
    expect(result).toMatchObject({
      ok: true,
      action: 'continue',
      prompt: 'continue',
      reason: 'exit unverified',
      meter: 'tor',
    })
    expect(result.rotations).toHaveLength(2)
  })
})

describe('RecoveryWaveEngine beforeWave hook', () => {
  it('runs once per admitted wave before rotating and receives the participant', async () => {
    const events: string[] = []
    const hookGate = deferred<void>()
    const hook = vi.fn(async (p: RecoveryParticipant) => {
      events.push(`hook:${p.sessionId}:${p.mode}`)
      await hookGate.promise
    })
    const driver: RotationDriver = {
      rotate: vi.fn(async () => {
        events.push('rotate')
        return outcome('rotated')
      }),
    }
    const engine = new RecoveryWaveEngine({ beforeWave: hook, cooldownMs: 0 })
    engine.bindDriver(driver)
    const p = participant({ sessionId: 'wave-session', mode: 'tor' })
    const pending = engine.handle({ participant: p, failedRequestId: 'r1', detect: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(hook).toHaveBeenCalledTimes(1)
    expect(hook).toHaveBeenCalledWith(p)
    expect(driver.rotate).not.toHaveBeenCalled()
    hookGate.resolve()
    const result = await pending
    expect(result.action).toBe('rotate')
    expect(events).toEqual(['hook:wave-session:tor', 'rotate'])
    expect(driver.rotate).toHaveBeenCalledTimes(1)
  })

  it('does not run for rejected admissions', async () => {
    let now = 10_000
    const hook = vi.fn()
    const engine = new RecoveryWaveEngine({ beforeWave: hook, cooldownMs: 5_000, now: () => now })
    await engine.handle({
      participant: participant({ autoRotate: false, autoContinue: false }), failedRequestId: 'r1', detect: true,
    })
    expect(hook).toHaveBeenCalledTimes(1)
    await engine.handle({
      participant: participant({ autoRotate: false, autoContinue: false }), failedRequestId: 'r1', detect: true,
    })
    await engine.handle({
      participant: participant({ sessionId: 'other', autoRotate: false, autoContinue: false }), failedRequestId: 'r2', detect: true,
    })
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('still recovers when the hook fails', async () => {
    const hook = vi.fn(async () => { throw new Error('bookkeeping failed') })
    const driver: RotationDriver = { rotate: vi.fn(async () => outcome('rotated')) }
    const engine = new RecoveryWaveEngine({ beforeWave: hook, cooldownMs: 0 })
    engine.bindDriver(driver)
    const result = await engine.handle({ participant: participant(), failedRequestId: 'r1', detect: true })
    expect(hook).toHaveBeenCalledTimes(1)
    expect(driver.rotate).toHaveBeenCalledTimes(1)
    expect(result.action).toBe('rotate')
  })
})

describe('RecoveryWaveEngine reset and driver binding', () => {
  it('clears dedupe, timing, and window state on reset', async () => {
    let now = 1_000
    const engine = new RecoveryWaveEngine({
      cooldownMs: 5_000,
      windowMs: 10_000,
      maxWavesPerWindow: 1,
      now: () => now,
    })
    engine.bindDriver({ rotate: async () => outcome('rotated') })
    const p = participant()
    expect((await engine.handle({ participant: p, failedRequestId: 'same', detect: true })).action).toBe('rotate')
    expect((await engine.handle({ participant: p, failedRequestId: 'same', detect: true })).reason).toBe('duplicate-request')
    expect((await engine.handle({ participant: p, failedRequestId: 'new', detect: true })).reason).toBe('cooldown')
    engine.reset()
    expect((await engine.handle({ participant: p, failedRequestId: 'same', detect: true })).action).toBe('rotate')
  })
})
