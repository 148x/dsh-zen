import { describe, expect, it } from 'vitest'
import {
  POOL_FALLBACK_WINDOW_MS,
  POOL_OBSERVATION_TTL_MS,
  POOL_REFUSAL_MATCH_MS,
  POOL_REPEAT_WINDOW_MS,
  SharedPoolLimitTracker,
  formatPoolLimitWait,
} from '../src/pool-limit.ts'

describe('SharedPoolLimitTracker', () => {
  it('does not confirm from one exit or repeated refusals from the same exit', () => {
    let now = 1_000_000
    const tracker = new SharedPoolLimitTracker({ now: () => now })
    expect(tracker.observeRefusal({ exitIp: '203.0.113.1', retryAfterMs: 60_000 })).toBeUndefined()
    now += 1_000
    expect(tracker.observeRefusal({ exitIp: '203.0.113.1', retryAfterMs: 59_000 })).toBeUndefined()
    expect(tracker.active()).toBeUndefined()
  })

  it('confirms matching reset hints across distinct exits within five seconds', () => {
    let now = 1_000_000
    const tracker = new SharedPoolLimitTracker({ now: () => now })
    const resetAt = now + 4_459_000
    expect(tracker.observeRefusal({ exitIp: '203.0.113.1', resetAt, retryAfterMs: 4_459_000, source: 'request' })).toBeUndefined()
    now += 4_000
    const window = tracker.observeRefusal({ exitIp: '203.0.113.2', resetAt: resetAt + 3_000, retryAfterMs: 4_458_000, source: 'probe' })
    expect(window).toMatchObject({
      evidence: 'matching-reset',
      exits: ['203.0.113.1', '203.0.113.2'],
      resetAt: resetAt + 3_000,
      retryAfterMs: 4_458_000,
    })
    expect(POOL_REFUSAL_MATCH_MS).toBe(5_000)
    expect(tracker.active()).toMatchObject({ evidence: 'matching-reset' })
  })

  it('falls back to repeated distinct-exit refusals without reset hints', () => {
    let now = 2_000_000
    const tracker = new SharedPoolLimitTracker({ now: () => now })
    expect(tracker.observeRefusal({ exitIp: '198.51.100.1', source: 'probe' })).toBeUndefined()
    now += 2_000
    const window = tracker.observeRefusal({ exitIp: '198.51.100.2', source: 'probe' })
    expect(window).toMatchObject({
      evidence: 'repeated-refusal',
      resetAt: now + POOL_FALLBACK_WINDOW_MS,
      exits: ['198.51.100.1', '198.51.100.2'],
    })
  })

  it('requires fallback observations inside the repeat window', () => {
    let now = 3_000_000
    const tracker = new SharedPoolLimitTracker({ now: () => now, repeatWindowMs: 10_000, observationTtlMs: 60_000 })
    tracker.observeRefusal({ exitIp: '203.0.113.10' })
    now += POOL_REPEAT_WINDOW_MS + 1
    expect(tracker.observeRefusal({ exitIp: '203.0.113.11' })).toBeUndefined()
  })

  it('clears observations after the configured observation TTL', () => {
    let now = 4_000_000
    const tracker = new SharedPoolLimitTracker({
      now: () => now,
      repeatWindowMs: POOL_OBSERVATION_TTL_MS,
      observationTtlMs: POOL_OBSERVATION_TTL_MS,
    })
    tracker.observeRefusal({ exitIp: '203.0.113.20' })
    now += POOL_OBSERVATION_TTL_MS + 1
    expect(tracker.observeRefusal({ exitIp: '203.0.113.21' })).toBeUndefined()
  })

  it('returns the active window without re-recording and clears after reset expiry', () => {
    let now = 5_000_000
    const tracker = new SharedPoolLimitTracker({ now: () => now })
    const resetAt = now + 30_000
    tracker.observeRefusal({ exitIp: 'a', resetAt })
    const window = tracker.observeRefusal({ exitIp: 'b', resetAt })
    expect(window?.resetAt).toBe(resetAt)
    now += 10_000
    const again = tracker.observeRefusal({ exitIp: 'c', resetAt: resetAt + 100_000 })
    expect(again).toMatchObject({ resetAt, retryAfterMs: 20_000, exits: ['a', 'b'] })
    now = resetAt
    expect(tracker.active()).toBeUndefined()
    expect(tracker.observeRefusal({ exitIp: 'c', resetAt: now + 1_000 })).toBeUndefined()
  })

  it('clear and reset drop both window and observations', () => {
    const tracker = new SharedPoolLimitTracker({ now: () => 6_000_000 })
    const resetAt = 6_030_000
    tracker.observeRefusal({ exitIp: 'a', resetAt })
    tracker.observeRefusal({ exitIp: 'b', resetAt })
    expect(tracker.active()).toBeDefined()
    tracker.clear()
    expect(tracker.active()).toBeUndefined()
    expect(tracker.observeRefusal({ exitIp: 'a', resetAt })).toBeUndefined()
    tracker.observeRefusal({ exitIp: 'b', resetAt })
    expect(tracker.observeRefusal({ exitIp: 'c', resetAt })).toBeDefined()
    tracker.reset()
    expect(tracker.active()).toBeUndefined()
  })

  it('deduplicates same-exit observations without evicting distinct exits', () => {
    let now = 7_000_000
    const tracker = new SharedPoolLimitTracker({ now: () => now })
    const resetAt = now + 60_000
    tracker.observeRefusal({ exitIp: '203.0.113.1', resetAt })
    for (let i = 0; i < 40; i++) {
      now += 10
      expect(tracker.observeRefusal({ exitIp: '203.0.113.1', resetAt })).toBeUndefined()
    }
    expect(tracker.observeRefusal({ exitIp: '203.0.113.2', resetAt })).toMatchObject({
      evidence: 'matching-reset',
      exits: ['203.0.113.1', '203.0.113.2'],
    })
  })

  it('formats wait durations compactly', () => {
    expect(formatPoolLimitWait(1_000)).toBe('1s')
    expect(formatPoolLimitWait(61_000)).toBe('2m')
    expect(formatPoolLimitWait(3_600_000)).toBe('1h')
    expect(formatPoolLimitWait(4_500_000)).toBe('1h 15m')
  })
})
