/** Pure route table. Hostnames are matched before DNS; no ambient NO_PROXY bypass. */
import { EgressNotReadyError } from './types.js'
import type { EgressMode, EgressSnapshot, RouteReason } from './types.js'

export type RouteTarget = string | URL | Request

export interface DecidedRoute {
  readonly route: EgressMode
  readonly reason: RouteReason
  readonly host: string
  readonly needsTunnel: boolean
}

export function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
}

export function isOpencodeHost(hostname: string): boolean {
  const host = normalizeHost(hostname)
  return host === 'opencode.ai' || host.endsWith('.opencode.ai')
}

function ipv4Parts(host: string): number[] | undefined {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return undefined
  const parts = host.split('.').map(Number)
  if (parts.some(part => part < 0 || part > 255)) return undefined
  return parts
}

export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::') return true
  const v4 = ipv4Parts(host)
  if (v4) {
    if (v4[0] === 127) return true
    if (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 0) return true
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  if (mapped) return isLoopbackHost(mapped[1]!)
  return false
}

export function isPrivateHost(hostname: string): boolean {
  const host = normalizeHost(hostname)
  if (host === 'local' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true
  if (host.endsWith('.home.arpa')) return true
  if (host === 'fc00::' || host === 'fd00::') return true
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  if (mapped) return isPrivateHost(mapped[1]!)
  const v4 = ipv4Parts(host)
  if (!v4) return false
  if (v4[0] === 10) return true
  if (v4[0] === 172 && v4[1]! >= 16 && v4[1]! <= 31) return true
  if (v4[0] === 192 && v4[1] === 168) return true
  if (v4[0] === 169 && v4[1] === 254) return true
  if (v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127) return true
  if (v4[0] === 198 && (v4[1] === 18 || v4[1] === 19)) return true
  return false
}

export function classifyHost(hostname: string): Extract<RouteReason, 'loopback' | 'private'> | undefined {
  const host = normalizeHost(hostname)
  if (isLoopbackHost(host)) return 'loopback'
  if (isPrivateHost(host)) return 'private'
  return undefined
}

export function parseTarget(input: RouteTarget): { url: URL; host: string; port: string } | undefined {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const host = normalizeHost(url.hostname)
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    return { url, host, port }
  } catch {
    return undefined
  }
}

export function isSnapshotReady(snapshot: EgressSnapshot, mode: EgressMode): boolean {
  return snapshot.mode === mode && (snapshot.phase === 'ready' || snapshot.phase === 'active')
}

/**
 * Pure route decision.
 *
 * Direct ignores tunnels. Loopback and private/LAN destinations stay direct in
 * every mode. Ambient NO_PROXY is intentionally ignored: it never bypasses the
 * selected WARP/Tor route. Tor proxies only opencode.ai and its subdomains;
 * WARP proxies every other external destination.
 */
export function decideRoute(
  mode: EgressMode,
  target: RouteTarget,
  snapshot: EgressSnapshot = { mode, phase: mode === 'direct' ? 'off' : 'failed' },
): DecidedRoute {
  const parsed = parseTarget(target)
  if (!parsed) return { route: 'direct', reason: 'selected', host: '', needsTunnel: false }
  const { host } = parsed

  if (mode === 'direct') return { route: 'direct', reason: 'selected', host, needsTunnel: false }
  if (isLoopbackHost(host)) return { route: 'direct', reason: 'loopback', host, needsTunnel: false }
  if (isPrivateHost(host)) return { route: 'direct', reason: 'private', host, needsTunnel: false }

  if (mode === 'tor') {
    if (!isOpencodeHost(host)) return { route: 'direct', reason: 'not-tor-host', host, needsTunnel: false }
    if (!isSnapshotReady(snapshot, 'tor')) return { route: 'tor', reason: 'not-ready', host, needsTunnel: true }
    return { route: 'tor', reason: 'tor-host', host, needsTunnel: true }
  }

  if (!isSnapshotReady(snapshot, 'warp')) return { route: 'warp', reason: 'not-ready', host, needsTunnel: true }
  return { route: 'warp', reason: 'selected', host, needsTunnel: true }
}

export function tunnelProxyUrl(route: 'warp' | 'tor', snapshot: EgressSnapshot): string {
  if (route === 'warp') {
    const url = snapshot.warp?.httpUrl
    if (!url) throw new EgressNotReadyError(snapshot, 'WARP proxy endpoint is missing')
    return url
  }
  const url = snapshot.tor?.httpUrl
  if (!url) throw new EgressNotReadyError(snapshot, 'Tor HTTP bridge endpoint is missing')
  return url
}

/** Resolve the proxy URL for a decision; throws typed fail-closed error when not ready. */
export function resolveRouteProxy(decision: DecidedRoute, snapshot: EgressSnapshot): string | undefined {
  if (decision.reason === 'not-ready') throw new EgressNotReadyError(snapshot)
  if (decision.route === 'direct') return undefined
  if (decision.route === 'warp' && snapshot.mode !== 'warp') throw new EgressNotReadyError(snapshot)
  if (decision.route === 'tor' && snapshot.mode !== 'tor') throw new EgressNotReadyError(snapshot)
  return tunnelProxyUrl(decision.route, snapshot)
}
