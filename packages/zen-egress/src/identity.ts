/** Canonical egress identities and burn expiry. */
import { isIP } from 'node:net'

const DAY_MS = 86_400_000
const DAILY_RESET_OFFSET_MS = 3_900_000

function parseIpv4(text: string): number[] | undefined {
  const parts = text.split('.')
  if (parts.length !== 4) return undefined
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined
    octets.push(value)
  }
  return octets
}

function formatIpv4(octets: readonly number[]): string {
  return octets.join('.')
}

function parseIpv6(text: string): number[] | undefined {
  if (isIP(text) !== 6) return undefined
  let normalized = text
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':')
    if (lastColon === -1) return undefined
    const v4 = parseIpv4(normalized.slice(lastColon + 1))
    if (!v4) return undefined
    const high = ((v4[0]! << 8) | v4[1]!).toString(16)
    const low = ((v4[2]! << 8) | v4[3]!).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`
  }
  const doubleColon = normalized.indexOf('::')
  if (doubleColon !== -1 && normalized.indexOf('::', doubleColon + 2) !== -1) return undefined
  const parseGroups = (value: string): string[] | undefined => {
    if (value === '') return []
    const groups = value.split(':')
    if (groups.some(group => !/^[0-9a-fA-F]{1,4}$/.test(group))) return undefined
    return groups
  }
  let head: string[]
  let tail: string[]
  if (doubleColon === -1) {
    const groups = parseGroups(normalized)
    if (!groups || groups.length !== 8) return undefined
    head = groups
    tail = []
  } else {
    const parsedHead = parseGroups(normalized.slice(0, doubleColon))
    const parsedTail = parseGroups(normalized.slice(doubleColon + 2))
    if (!parsedHead || !parsedTail) return undefined
    if (parsedHead.length + parsedTail.length >= 8) return undefined
    head = parsedHead
    tail = parsedTail
  }
  const zeros = new Array<string>(8 - head.length - tail.length).fill('0')
  const all = [...head, ...zeros, ...tail]
  if (all.length !== 8) return undefined
  return all.map(group => Number.parseInt(group, 16))
}

function formatIpv6(groups: readonly number[]): string {
  const hex = groups.map(group => group.toString(16))
  let bestStart = -1
  let bestLength = 0
  for (let index = 0; index < groups.length;) {
    if (groups[index] !== 0) {
      index += 1
      continue
    }
    let end = index
    while (end < groups.length && groups[end] === 0) end += 1
    const length = end - index
    if (length >= 2 && length > bestLength) {
      bestStart = index
      bestLength = length
    }
    index = end
  }
  if (bestStart === -1) return hex.join(':')
  const before = hex.slice(0, bestStart).join(':')
  const after = hex.slice(bestStart + bestLength).join(':')
  return `${before}::${after}`
}

function stripInput(ip: string | undefined | null): string {
  if (typeof ip !== 'string') return ''
  let value = ip.trim()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  const zone = value.indexOf('%')
  if (zone !== -1) value = value.slice(0, zone)
  return value.trim()
}

/** Canonical identity: IPv4 exact; IPv6 as /64 prefix; IPv4-mapped as IPv4. */
export function canonicalEgressIdentity(ip: string | undefined | null): string {
  const value = stripInput(ip)
  if (!value) return ''
  const version = isIP(value)
  if (version === 4) {
    const octets = parseIpv4(value)
    return octets ? formatIpv4(octets) : ''
  }
  if (version !== 6) return ''
  const groups = parseIpv6(value)
  if (!groups) return ''
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    const high = groups[6]!
    const low = groups[7]!
    return formatIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff])
  }
  const prefix = [...groups.slice(0, 4), 0, 0, 0, 0]
  return formatIpv6(prefix)
}

export function isIpv6EgressIdentity(ip: string | undefined | null): boolean {
  const identity = canonicalEgressIdentity(ip)
  return identity !== '' && isIP(identity) === 6
}

/** Next Cloudflare WARP daily reset: next UTC midnight + 65 minutes. */
export function nextFreeReset(now = Date.now()): number {
  return (Math.floor(now / DAY_MS) + 1) * DAY_MS + DAILY_RESET_OFFSET_MS
}

export function burnExpiresAt(entry: Pick<BurnedIpEntryLike, 'ip' | 'at'>): number {
  return isIpv6EgressIdentity(entry.ip) ? nextFreeReset(entry.at) : entry.at + DAY_MS
}

interface BurnedIpEntryLike {
  readonly ip: string
  readonly at: number
}
