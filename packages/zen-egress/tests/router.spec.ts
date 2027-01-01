import { describe, expect, it } from 'vitest'
import {
  classifyHost,
  decideRoute,
  isLoopbackHost,
  isOpencodeHost,
  isPrivateHost,
  isSnapshotReady,
  normalizeHost,
  parseTarget,
  resolveRouteProxy,
  tunnelProxyUrl,
} from '../src/router.ts'
import { previewEgressRoute } from '../src/readiness.ts'
import { EgressNotReadyError } from '../src/types.ts'
import type { EgressSnapshot } from '../src/types.ts'

const WARP_READY: EgressSnapshot = {
  mode: 'warp',
  phase: 'ready',
  exitIp: '198.51.100.10',
  verifiedAt: 1_700_000_000_000,
  warp: { httpUrl: 'http://127.0.0.1:41000', socksUrl: 'socks5://127.0.0.1:41001' },
}

const TOR_READY: EgressSnapshot = {
  mode: 'tor',
  phase: 'active',
  exitIp: '203.0.113.20',
  verifiedAt: 1_700_000_000_000,
  tor: { httpUrl: 'http://127.0.0.1:42000', socksUrl: 'socks5://127.0.0.1:42001', httpPort: 42000, controlPort: 42002 },
}

describe('host normalization and classification', () => {
  it('normalizes brackets, case, and trailing dot', () => {
    expect(normalizeHost('[2001:DB8::1]')).toBe('2001:db8::1')
    expect(normalizeHost('Example.COM.')).toBe('example.com')
    expect(normalizeHost('localhost')).toBe('localhost')
  })

  it('recognizes opencode.ai and its subdomains only', () => {
    expect(isOpencodeHost('opencode.ai')).toBe(true)
    expect(isOpencodeHost('api.opencode.ai')).toBe(true)
    expect(isOpencodeHost('a.b.opencode.ai.')).toBe(true)
    expect(isOpencodeHost('notopencode.ai')).toBe(false)
    expect(isOpencodeHost('opencode.ai.evil.test')).toBe(false)
    expect(isOpencodeHost('opencode.com')).toBe(false)
  })

  it('recognizes loopback hosts', () => {
    for (const host of ['localhost', 'sub.localhost', '127.0.0.1', '127.255.255.254', '0.0.0.0', '::1', '[::1]', '::', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
    for (const host of ['example.com', '128.0.0.1', '10.0.0.1', '::2', '::ffff:10.0.0.1', '127.0.0.256', 'localhost.example.com']) {
      expect(isLoopbackHost(host), host).toBe(false)
    }
  })

  it('recognizes private and LAN ranges', () => {
    const privateHosts = [
      '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.2.3',
      '100.64.0.1', '100.127.255.255', '198.18.0.1', '198.19.5.5',
      'printer.local', 'router.lan', 'service.internal', 'home.home.arpa', 'local',
      'fc00::', 'fd00::', 'fc12::1', 'fdff::1', 'fe80::1', 'febf::1', '::ffff:192.168.0.5',
    ]
    for (const host of privateHosts) expect(isPrivateHost(host), host).toBe(true)
    const publicHosts = [
      'example.com', '8.8.8.8', '172.15.255.255', '172.32.0.0', '100.63.255.255',
      '100.128.0.0', '198.17.0.1', '198.20.0.1', 'fec0::1', '2001:db8::1', '::ffff:8.8.8.8',
    ]
    for (const host of publicHosts) expect(isPrivateHost(host), host).toBe(false)
  })

  it('classifies loopback before private and returns undefined for public hosts', () => {
    expect(classifyHost('127.0.0.1')).toBe('loopback')
    expect(classifyHost('localhost')).toBe('loopback')
    expect(classifyHost('192.168.1.10')).toBe('private')
    expect(classifyHost('wiki.internal')).toBe('private')
    expect(classifyHost('opencode.ai')).toBeUndefined()
  })
})

describe('parseTarget', () => {
  it('parses strings, URL objects, and Request objects', () => {
    expect(parseTarget('https://OpenCode.AI/zen/v1/models?x=1')).toMatchObject({
      host: 'opencode.ai', port: '443',
    })
    const url = new URL('http://127.0.0.1:8080/path')
    const parsedUrl = parseTarget(url)
    expect(parsedUrl?.url?.href).toBe(url.href)
    expect(parsedUrl?.host).toBe('127.0.0.1')
    expect(parsedUrl?.port).toBe('8080')
    const req = new Request('https://api.opencode.ai:8443/v1/chat')
    const parsedReq = parseTarget(req)
    expect(parsedReq?.host).toBe('api.opencode.ai')
    expect(parsedReq?.port).toBe('8443')
  })

  it('rejects invalid and non-http(s) targets', () => {
    expect(parseTarget('not a url')).toBeUndefined()
    expect(parseTarget('ftp://example.com/file')).toBeUndefined()
    expect(parseTarget('file:///etc/passwd')).toBeUndefined()
    expect(parseTarget('ws://example.com/socket')).toBeUndefined()
    expect(parseTarget('')).toBeUndefined()
  })

  it('normalizes IPv6 hosts and default ports', () => {
    const parsed = parseTarget('https://[2001:DB8::1]/x')
    expect(parsed?.host).toBe('2001:db8::1')
    expect(parsed?.port).toBe('443')
    expect(parseTarget('http://example.com/')?.port).toBe('80')
  })
})

describe('decideRoute', () => {
  it('always routes direct in direct mode', () => {
    expect(decideRoute('direct', 'https://opencode.ai/zen/v1', { mode: 'direct', phase: 'off' })).toEqual({
      route: 'direct', reason: 'selected', host: 'opencode.ai', needsTunnel: false,
    })
    expect(decideRoute('direct', 'https://example.com/')).toMatchObject({ route: 'direct', reason: 'selected' })
  })

  it('returns direct for unparseable targets', () => {
    expect(decideRoute('warp', 'not a url', WARP_READY)).toEqual({
      route: 'direct', reason: 'selected', host: '', needsTunnel: false,
    })
  })

  it('bypasses loopback and private hosts in warp and tor modes', () => {
    expect(decideRoute('warp', 'http://127.0.0.1:9000/health', WARP_READY)).toEqual({
      route: 'direct', reason: 'loopback', host: '127.0.0.1', needsTunnel: false,
    })
    expect(decideRoute('warp', 'http://localhost:9000/', { mode: 'warp', phase: 'failed' })).toMatchObject({
      route: 'direct', reason: 'loopback', needsTunnel: false,
    })
    expect(decideRoute('tor', 'http://192.168.1.1/admin', { mode: 'tor', phase: 'failed' })).toEqual({
      route: 'direct', reason: 'private', host: '192.168.1.1', needsTunnel: false,
    })
    expect(decideRoute('tor', 'https://printer.local/', TOR_READY)).toMatchObject({
      route: 'direct', reason: 'private', needsTunnel: false,
    })
  })

  it('routes only opencode.ai and subdomains through Tor', () => {
    expect(decideRoute('tor', 'https://opencode.ai/zen/v1', TOR_READY)).toEqual({
      route: 'tor', reason: 'tor-host', host: 'opencode.ai', needsTunnel: true,
    })
    expect(decideRoute('tor', 'https://api.opencode.ai/v1', TOR_READY)).toEqual({
      route: 'tor', reason: 'tor-host', host: 'api.opencode.ai', needsTunnel: true,
    })
    expect(decideRoute('tor', 'https://api.opencode.ai/v1', { mode: 'tor', phase: 'failed' })).toMatchObject({
      route: 'tor', reason: 'not-ready', needsTunnel: true,
    })
    expect(decideRoute('tor', 'https://example.com/', TOR_READY)).toEqual({
      route: 'direct', reason: 'not-tor-host', host: 'example.com', needsTunnel: false,
    })
    expect(decideRoute('tor', 'https://notopencode.ai/', { mode: 'tor', phase: 'failed' })).toEqual({
      route: 'direct', reason: 'not-tor-host', host: 'notopencode.ai', needsTunnel: false,
    })
    expect(decideRoute('tor', 'https://opencode.ai.evil.test/', TOR_READY)).toMatchObject({
      route: 'direct', reason: 'not-tor-host',
    })
  })

  it('fails closed for not-ready WARP and Tor snapshots', () => {
    expect(decideRoute('warp', 'https://example.com/', { mode: 'warp', phase: 'starting' })).toEqual({
      route: 'warp', reason: 'not-ready', host: 'example.com', needsTunnel: true,
    })
    expect(decideRoute('warp', 'https://opencode.ai/', { mode: 'warp', phase: 'failed' })).toMatchObject({
      route: 'warp', reason: 'not-ready',
    })
    expect(decideRoute('warp', 'https://opencode.ai/', TOR_READY)).toMatchObject({
      route: 'warp', reason: 'not-ready',
    })
    expect(decideRoute('tor', 'https://opencode.ai/', WARP_READY)).toMatchObject({
      route: 'tor', reason: 'not-ready',
    })
  })

  it('routes all external traffic through ready WARP and ignores NO_PROXY', () => {
    const previousNoProxy = process.env.NO_PROXY
    process.env.NO_PROXY = '*'
    try {
      for (const target of ['https://opencode.ai/zen/v1', 'https://example.com/', 'http://api.kilo.ai/']) {
        expect(decideRoute('warp', target, WARP_READY)).toMatchObject({
          route: 'warp', reason: 'selected', needsTunnel: true,
        })
      }
      expect(decideRoute('warp', 'https://example.com/', { mode: 'warp', phase: 'active' })).toMatchObject({
        route: 'warp', reason: 'selected',
      })
    } finally {
      if (previousNoProxy === undefined) delete process.env.NO_PROXY
      else process.env.NO_PROXY = previousNoProxy
    }
  })

  it('accepts ready and active snapshots only for the selected mode', () => {
    expect(isSnapshotReady({ mode: 'warp', phase: 'ready' }, 'warp')).toBe(true)
    expect(isSnapshotReady({ mode: 'warp', phase: 'active' }, 'warp')).toBe(true)
    expect(isSnapshotReady({ mode: 'warp', phase: 'starting' }, 'warp')).toBe(false)
    expect(isSnapshotReady({ mode: 'tor', phase: 'ready' }, 'warp')).toBe(false)
  })
})

describe('tunnel proxy resolution', () => {
  it('returns the configured WARP or Tor HTTP endpoint', () => {
    expect(tunnelProxyUrl('warp', WARP_READY)).toBe('http://127.0.0.1:41000')
    expect(tunnelProxyUrl('tor', TOR_READY)).toBe('http://127.0.0.1:42000')
  })

  it('throws typed EgressNotReadyError when the tunnel endpoint is missing', () => {
    expect(() => tunnelProxyUrl('warp', { mode: 'warp', phase: 'ready' })).toThrow(EgressNotReadyError)
    try {
      tunnelProxyUrl('warp', { mode: 'warp', phase: 'ready' })
    } catch (error) {
      expect(error).toBeInstanceOf(EgressNotReadyError)
      const typed = error as EgressNotReadyError
      expect(typed.code).toBe('EGRESS_NOT_READY')
      expect(typed.mode).toBe('warp')
      expect(typed.message).toContain('WARP proxy endpoint is missing')
    }
    expect(() => tunnelProxyUrl('tor', { mode: 'tor', phase: 'ready', tor: { socksUrl: 'socks5://127.0.0.1:1' } as never }))
      .toThrow(/Tor HTTP bridge endpoint is missing/)
  })

  it('resolveRouteProxy fails closed for not-ready decisions and mismatched snapshots', () => {
    expect(resolveRouteProxy({ route: 'direct', reason: 'selected', host: 'example.com', needsTunnel: false }, WARP_READY)).toBeUndefined()
    expect(resolveRouteProxy({ route: 'warp', reason: 'selected', host: 'example.com', needsTunnel: true }, WARP_READY)).toBe('http://127.0.0.1:41000')
    expect(resolveRouteProxy({ route: 'tor', reason: 'tor-host', host: 'opencode.ai', needsTunnel: true }, TOR_READY)).toBe('http://127.0.0.1:42000')
    expect(() => resolveRouteProxy({ route: 'warp', reason: 'not-ready', host: 'example.com', needsTunnel: true }, { mode: 'warp', phase: 'starting' }))
      .toThrow(EgressNotReadyError)
    expect(() => resolveRouteProxy({ route: 'warp', reason: 'selected', host: 'example.com', needsTunnel: true }, TOR_READY))
      .toThrow(EgressNotReadyError)
    expect(() => resolveRouteProxy({ route: 'tor', reason: 'tor-host', host: 'opencode.ai', needsTunnel: true }, WARP_READY))
      .toThrow(EgressNotReadyError)
  })

  it('rejects plain HTTP WARP routes during preview', () => {
    const preview = previewEgressRoute('http://example.com/plain', WARP_READY)
    expect(preview.ok).toBe(false)
    expect(preview.route).toBe('warp')
    expect(preview.error).toBe('Plain HTTP URLs cannot use WARP; the WARP proxy only carries HTTPS CONNECT.')
    expect(previewEgressRoute('https://example.com/secure', WARP_READY)).toMatchObject({
      ok: true, route: 'warp', reason: 'selected', ready: true,
    })
  })

  it('produces actionable EgressNotReadyError messages without duplicating guidance', () => {
    const generic = new EgressNotReadyError({ mode: 'warp', phase: 'starting', step: 'start' })
    expect(generic.message).toBe('WARP is not ready: start. Open Network settings or switch to Direct.')
    const withError = new EgressNotReadyError({ mode: 'tor', phase: 'failed', error: 'boom', retryable: false })
    expect(withError.message).toBe('Tor is not ready: boom. Open Network settings or switch to Direct.')
    expect(withError.retryable).toBe(false)
    const actionable = new EgressNotReadyError({ mode: 'warp', phase: 'failed', error: 'Switch to Direct first' })
    expect(actionable.message).toBe('WARP is not ready: Switch to Direct first.')
    const detail = new EgressNotReadyError({ mode: 'direct', phase: 'off' }, 'test detail')
    expect(detail.message).toBe('Egress is not ready: test detail. Open Network settings or switch to Direct.')
  })
})
