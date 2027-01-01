import { describe, expect, it } from 'vitest'
import {
  burnExpiresAt,
  canonicalEgressIdentity,
  isIpv6EgressIdentity,
  nextFreeReset,
} from '../src/identity.ts'

describe('canonicalEgressIdentity', () => {
  it('keeps IPv4 addresses exact and strips whitespace and brackets', () => {
    expect(canonicalEgressIdentity('203.0.113.5')).toBe('203.0.113.5')
    expect(canonicalEgressIdentity('  198.51.100.7\t')).toBe('198.51.100.7')
    expect(canonicalEgressIdentity('8.8.8.8')).toBe('8.8.8.8')
  })

  it('canonicalizes IPv6 addresses to their /64 prefix', () => {
    expect(canonicalEgressIdentity('2001:db8:abcd:1234:5678:9abc:def0:1111')).toBe('2001:db8:abcd:1234::')
    expect(canonicalEgressIdentity('2001:0db8:abcd:1234::1')).toBe('2001:db8:abcd:1234::')
    expect(canonicalEgressIdentity('2001:DB8:ABCD:1234:FFFF:FFFF:FFFF:FFFF')).toBe('2001:db8:abcd:1234::')
    expect(canonicalEgressIdentity('[2001:db8:abcd:1234::1]')).toBe('2001:db8:abcd:1234::')
    expect(canonicalEgressIdentity('fe80::1%eth0')).toBe('fe80::')
    expect(canonicalEgressIdentity('::1')).toBe('::')
    expect(canonicalEgressIdentity('::')).toBe('::')
    expect(canonicalEgressIdentity('2001:db8::1')).toBe('2001:db8::')
  })

  it('maps IPv4-mapped IPv6 addresses back to exact IPv4', () => {
    expect(canonicalEgressIdentity('::ffff:203.0.113.9')).toBe('203.0.113.9')
    expect(canonicalEgressIdentity('::ffff:cb00:7109')).toBe('203.0.113.9')
    expect(canonicalEgressIdentity('0:0:0:0:0:ffff:192.0.2.1')).toBe('192.0.2.1')
  })

  it('returns empty for missing or invalid identities', () => {
    for (const value of [undefined, null, '', '   ', 'not-an-ip', '256.1.1.1', '1.2.3', '1.2.3.4.5', ':::1', '2001:db8::1::2', '1.2.3.a']) {
      expect(canonicalEgressIdentity(value), String(value)).toBe('')
    }
  })
})

describe('isIpv6EgressIdentity', () => {
  it('detects IPv6 identities but not IPv4 or mapped addresses', () => {
    expect(isIpv6EgressIdentity('2001:db8:1:2:3:4:5:6')).toBe(true)
    expect(isIpv6EgressIdentity('::1')).toBe(true)
    expect(isIpv6EgressIdentity('203.0.113.1')).toBe(false)
    expect(isIpv6EgressIdentity('::ffff:203.0.113.1')).toBe(false)
    expect(isIpv6EgressIdentity('')).toBe(false)
    expect(isIpv6EgressIdentity(undefined)).toBe(false)
  })
})

describe('nextFreeReset', () => {
  it('returns next UTC midnight plus 65 minutes', () => {
    const day = 86_400_000
    const startOfDay = Date.UTC(2027, 0, 1)
    expect(nextFreeReset(startOfDay)).toBe(startOfDay + day + 3_900_000)
    expect(nextFreeReset(startOfDay + 3_900_000 - 1)).toBe(startOfDay + day + 3_900_000)
    expect(nextFreeReset(startOfDay + 3_900_000)).toBe(startOfDay + day + 3_900_000)
    expect(nextFreeReset(startOfDay + day - 1)).toBe(startOfDay + day + 3_900_000)
  })

  it('rolls to the following day after midnight UTC', () => {
    const day = 86_400_000
    const later = Date.UTC(2027, 4, 10, 18, 30, 0)
    expect(nextFreeReset(later)).toBe(Date.UTC(2027, 4, 11) + 3_900_000)
    expect(nextFreeReset(later) - later).toBeGreaterThan(0)
    expect(nextFreeReset(later) - later).toBeLessThanOrEqual(day + 3_900_000)
  })
})

describe('burnExpiresAt', () => {
  const at = Date.UTC(2027, 0, 1, 10, 0, 0)

  it('expires IPv4 identities 24 hours after burn', () => {
    expect(burnExpiresAt({ ip: '203.0.113.8', at })).toBe(at + 86_400_000)
    expect(burnExpiresAt({ ip: '::ffff:203.0.113.8', at })).toBe(at + 86_400_000)
  })

  it('expires IPv6 identities at the next UTC midnight plus 65 minutes', () => {
    const expected = Date.UTC(2027, 0, 2) + 3_900_000
    expect(burnExpiresAt({ ip: '2001:db8:1:2:3:4:5:6', at })).toBe(expected)
    expect(burnExpiresAt({ ip: '2001:db8:1:2::', at })).toBe(expected)
    expect(burnExpiresAt({ ip: '[2001:db8:1:2::1]', at })).toBe(expected)
  })
})
