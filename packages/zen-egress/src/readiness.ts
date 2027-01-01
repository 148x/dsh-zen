/** Readiness checklist and pure route preview for an egress snapshot. */
import { findDependency } from './deps.js'
import { missingAssetMessage, resolveAsset, type PinnedAssetID } from './manifest.js'
import { redactUrl } from './redact.js'
import { decideRoute, parseTarget } from './router.js'
import { EgressNotReadyError, type EgressMode, type EgressSnapshot, type RouteReason } from './types.js'

export interface ReadinessItem {
  readonly id: 'mode' | 'dependencies' | 'tunnel' | 'verified' | 'autoRotate'
  readonly ok: boolean
  readonly label: string
  readonly detail: string
  readonly hint?: string
  readonly fix?: 'setup' | 'test' | 'mode'
}

export interface EgressReadiness {
  readonly ready: boolean
  readonly mode: EgressMode
  readonly items: ReadinessItem[]
}

export interface ReadinessOptions {
  readonly root: string
  readonly warpProtocol: 'masque' | 'wireguard'
  readonly autoRotate: boolean
  readonly maxRotationsPerHour: number
  readonly autoContinue?: boolean
  /** Optional binary resolver; lets callers include system-managed helpers such as Tor. */
  readonly findBinary?: (id: PinnedAssetID, root: string) => string | undefined
}

const ASSET_LABEL: Record<PinnedAssetID, string> = {
  usque: 'usque',
  wireproxy: 'wireproxy',
  wgcf: 'wgcf',
  tor: 'Tor',
  impersonate: 'curl-impersonate',
  bun: 'bun',
  lyrebird: 'lyrebird',
  'conjure-client': 'conjure-client',
}

export const DIRECT_MODE_HINT = 'Select WARP or Tor to route managed provider traffic through a tunnel.'

export function readinessFromSnapshot(snapshot: EgressSnapshot, options: ReadinessOptions): EgressReadiness {
  const mode = snapshot.mode
  const badge = mode === 'warp' ? 'WARP' : mode === 'tor' ? 'Tor' : 'Direct'
  const items: ReadinessItem[] = [
    {
      id: 'mode',
      ok: true,
      label: 'Mode selected',
      detail: mode === 'direct' ? 'Direct — no tunnel' : badge,
      ...(mode === 'direct' ? { hint: DIRECT_MODE_HINT } : {}),
    },
  ]
  if (mode === 'direct') return { ready: true, mode, items }

  const needed: PinnedAssetID[] = mode === 'tor'
    ? ['tor']
    : options.warpProtocol === 'masque'
      ? ['usque']
      : ['wireproxy', 'wgcf']
  const missing: PinnedAssetID[] = []
  const present: string[] = []
  for (const id of needed) {
    const found = options.findBinary
      ? options.findBinary(id, options.root)
      : findDependency(id, options.root)
    if (found) present.push(ASSET_LABEL[id])
    else missing.push(id)
  }
  const tunnelReady = snapshot.phase === 'ready' || snapshot.phase === 'active'
  const verified = Boolean(snapshot.exitIp && snapshot.verifiedAt)
  const missingMessage = missing.length === 0
    ? ''
    : missing.map(id => resolveAsset(id) ? `Missing ${ASSET_LABEL[id]}` : missingAssetMessage(id)).join('; ')

  items.push(
    {
      id: 'dependencies',
      ok: missing.length === 0,
      label: 'Dependencies',
      detail: missing.length === 0 ? `${present.join(', ')} installed` : missingMessage,
      ...(missing.length > 0 ? { hint: 'Start the tunnel from dsh-zen settings to install pinned helpers.', fix: 'setup' as const } : {}),
    },
    {
      id: 'tunnel',
      ok: tunnelReady,
      label: `${badge} tunnel`,
      detail: tunnelReady ? 'Ready' : [snapshot.phase, snapshot.step].filter(Boolean).join(' — '),
      ...(!tunnelReady
        ? { hint: snapshot.error ?? 'Start the tunnel from dsh-zen settings.', fix: 'setup' as const }
        : {}),
    },
    {
      id: 'verified',
      ok: verified,
      label: 'Exit verified',
      detail: verified
        ? `${snapshot.exitIp}${mode === 'warp' ? ' · WARP on' : ' · Tor circuit'}`
        : 'No verified exit IP yet',
      ...(!verified ? { hint: 'Run a connection test.', fix: 'test' as const } : {}),
    },
    {
      id: 'autoRotate',
      ok: true,
      label: 'Auto-rotate',
      detail: options.autoRotate
        ? `On · ${options.maxRotationsPerHour}/hour cap${options.autoContinue === false ? '' : ' · retries once after rotation'}`
        : 'Off',
    },
  )

  return {
    ready: missing.length === 0 && tunnelReady && verified,
    mode,
    items,
  }
}

export interface RoutePreview {
  readonly ok: boolean
  readonly url: string
  readonly host?: string
  readonly mode: EgressMode
  readonly route?: EgressMode
  readonly reason?: RouteReason
  readonly needsTunnel?: boolean
  readonly transport?: string
  readonly ready: boolean
  readonly error?: string
}

const PLAIN_HTTP_WARP_ERROR = 'Plain HTTP URLs cannot use WARP; the WARP proxy only carries HTTPS CONNECT.'

export function previewEgressRoute(target: string, snapshot: EgressSnapshot): RoutePreview {
  const ready = snapshot.mode === 'direct' || snapshot.phase === 'ready' || snapshot.phase === 'active'
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return { ok: false, url: target, mode: snapshot.mode, ready, error: 'Enter a valid http(s) URL.' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, url: target, host: url.hostname, mode: snapshot.mode, ready, error: 'Only http and https URLs can be previewed.' }
  }
  const parsed = parseTarget(url)
  const decision = decideRoute(snapshot.mode, url, snapshot)
  let transport: string | undefined
  let error: string | undefined
  try {
    if (decision.reason === 'not-ready') throw new EgressNotReadyError(snapshot)
    if (decision.route === 'direct') {
      transport = 'Direct connection'
    } else if (decision.route === 'warp') {
      const endpoint = snapshot.warp?.httpUrl
      if (!endpoint) throw new EgressNotReadyError(snapshot, 'WARP proxy endpoint is missing')
      transport = `WARP proxy ${redactUrl(endpoint)}`
    } else {
      const endpoint = snapshot.tor?.httpUrl
      if (!endpoint) throw new EgressNotReadyError(snapshot, 'Tor HTTP bridge endpoint is missing')
      transport = `Tor SOCKS5 + HTTP bridge ${redactUrl(endpoint)}`
    }
  } catch (cause) {
    if (!(cause instanceof EgressNotReadyError)) throw cause
    error = cause.message
  }
  if (decision.route === 'warp' && url.protocol === 'http:') error = PLAIN_HTTP_WARP_ERROR
  return {
    ok: error === undefined,
    url: url.href,
    ...(parsed ? { host: decision.host } : {}),
    mode: snapshot.mode,
    route: decision.route,
    reason: decision.reason,
    needsTunnel: decision.needsTunnel,
    ...(transport !== undefined && error === undefined ? { transport } : {}),
    ready,
    ...(error !== undefined ? { error } : {}),
  }
}
