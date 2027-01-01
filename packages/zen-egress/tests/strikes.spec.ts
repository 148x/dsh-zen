import { describe, expect, it } from 'vitest'
import {
  RECOVERY_MAX_STRIKES,
  RECOVERY_STRIKE_TTL_MS,
  RecoveryStrikeGate,
} from '../src/recovery.ts'

describe('RecoveryStrikeGate', () => {
  it('matches the documented defaults', () => {
    expect(RECOVERY_MAX_STRIKES).toBe(3)
    expect(RECOVERY_STRIKE_TTL_MS).toBe(15 * 60_000)
  })

  it('admits up to maxStrikes consecutive failures, then stands down', () => {
    let now = 1_000
    const gate = new RecoveryStrikeGate({ now: () => now })
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(false)
    expect(gate.admit('s1')).toBe(false)
  })

  it('tracks sessions independently', () => {
    let now = 1_000
    const gate = new RecoveryStrikeGate({ now: () => now })
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s2')).toBe(true)
  })

  it('starts a fresh streak after the TTL expires', () => {
    let now = 1_000
    const gate = new RecoveryStrikeGate({ now: () => now })
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(false)
    now += RECOVERY_STRIKE_TTL_MS + 1
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(false)
  })

  it('clears the streak on a successful request', () => {
    let now = 1_000
    const gate = new RecoveryStrikeGate({ now: () => now })
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    expect(gate.admit('s1')).toBe(true)
    gate.clear('s1')
    expect(gate.admit('s1')).toBe(true)
  })

  it('reset clears every session', () => {
    let now = 1_000
    const gate = new RecoveryStrikeGate({ now: () => now })
    gate.admit('s1')
    gate.admit('s1')
    gate.admit('s1')
    gate.reset()
    expect(gate.admit('s1')).toBe(true)
  })
})
