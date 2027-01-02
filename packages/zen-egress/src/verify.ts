/** Exit verification and wrong-route detection using real network traces. */
import { proxyHttpRequest, type ProxyRequestOptions } from './transport.js'

export const CLOUDFLARE_TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
export const TOR_CHECK_URL = 'https://check.torproject.org/api/ip'

export function parseTrace(text: string): { ip?: string; warp?: string } {
  let ip: string | undefined
  let warp: string | undefined
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('ip=')) ip = line.slice(3).trim()
    if (line.startsWith('warp=')) warp = line.slice(5).trim()
  }
  return { ...(ip ? { ip } : {}), ...(warp ? { warp } : {}) }
}

async function readBody(response: { setEncoding(enc: 'utf8'): void; on(event: 'data', cb: (chunk: string) => void): void; on(event: 'end', cb: () => void): void; on(event: 'error', cb: (error: Error) => void): void }, limit = 128 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = ''
    response.setEncoding('utf8')
    response.on('data', chunk => { if (text.length < limit) text += chunk })
    response.on('end', () => resolve(text))
    response.on('error', reject)
  })
}

export type WarpTraceProbe =
  | { readonly ok: true; readonly ip: string; readonly warp: 'on' | 'plus' }
  | { readonly ok: false; readonly error: string; readonly ip?: string; readonly warp?: string }

export async function probeWarpTrace(proxyHttpUrl: string, timeoutMs = 15_000, signal?: AbortSignal): Promise<WarpTraceProbe> {
  try {
    const response = await proxyHttpRequest(proxyHttpUrl, CLOUDFLARE_TRACE_URL, {
      method: 'GET', headers: { accept: 'text/plain', 'cache-control': 'no-cache' }, timeoutMs, ...(signal ? { signal } : {}),
    })
    if (response.statusCode !== 200) {
      response.resume()
      return { ok: false, error: `trace returned HTTP ${response.statusCode ?? 0}` }
    }
    const text = await readBody(response)
    const parsed = parseTrace(text)
    if (parsed.warp !== 'on' && parsed.warp !== 'plus') {
      return { ok: false, error: `Tunnel is up but Cloudflare reports warp=${parsed.warp ?? 'unknown'}`, ...(parsed.ip ? { ip: parsed.ip } : {}), ...(parsed.warp ? { warp: parsed.warp } : {}) }
    }
    if (!parsed.ip) return { ok: false, error: 'Tunnel trace did not report an exit IP', warp: parsed.warp }
    return { ok: true, ip: parsed.ip, warp: parsed.warp }
  } catch (error) {
    return { ok: false, error: `trace probe failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function probeTorExit(
  proxyHttpUrl: string,
  timeoutMs = 20_000,
  signal?: AbortSignal,
  sessionTag?: string,
): Promise<{ ok: true; ip: string } | { ok: false; error: string }> {
  const requestOptions: ProxyRequestOptions = {
    method: 'GET',
    headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    timeoutMs,
    ...(signal ? { signal } : {}),
    ...(sessionTag !== undefined ? { sessionTag } : {}),
  }
  try {
    const response = await proxyHttpRequest(proxyHttpUrl, TOR_CHECK_URL, requestOptions)
    if (response.statusCode === 200) {
      const body = await readBody(response)
      try {
        const parsed = JSON.parse(body) as { IsTor?: unknown; IP?: unknown }
        if (parsed.IsTor === true && typeof parsed.IP === 'string' && parsed.IP.length > 0) return { ok: true, ip: parsed.IP }
        return { ok: false, error: `Tor probe did not verify IsTor: ${body.slice(0, 160)}` }
      } catch {
        return { ok: false, error: `Tor probe returned invalid JSON: ${body.slice(0, 160)}` }
      }
    }
    response.resume()
  } catch {
    /* fall through to trace */
  }
  const trace = await probeTorTraceIp(proxyHttpUrl, timeoutMs, signal, sessionTag)
  if (trace.ok) return trace
  return { ok: false, error: trace.error }
}

async function probeTorTraceIp(
  proxyHttpUrl: string,
  timeoutMs: number,
  signal?: AbortSignal,
  sessionTag?: string,
): Promise<{ ok: true; ip: string } | { ok: false; error: string }> {
  try {
    const response = await proxyHttpRequest(proxyHttpUrl, CLOUDFLARE_TRACE_URL, {
      method: 'GET',
      headers: { accept: 'text/plain', 'cache-control': 'no-cache' },
      timeoutMs,
      ...(signal ? { signal } : {}),
      ...(sessionTag !== undefined ? { sessionTag } : {}),
    })
    if (response.statusCode !== 200) {
      response.resume()
      return { ok: false, error: `Tor trace returned HTTP ${response.statusCode ?? 0}` }
    }
    const parsed = parseTrace(await readBody(response))
    if (!parsed.ip) return { ok: false, error: 'Tor trace did not report an exit IP' }
    return { ok: true, ip: parsed.ip }
  } catch (error) {
    return { ok: false, error: `Tor trace failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export interface DirectRouteTrace {
  readonly ok: boolean
  readonly ip?: string
  readonly warp?: string
  readonly error?: string
}

/** Direct (non-tunnel) trace used only for wrong-route detection. */
export async function probeDirectTrace(timeoutMs = 8_000): Promise<DirectRouteTrace> {
  try {
    const response = await fetch(CLOUDFLARE_TRACE_URL, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'cache-control': 'no-cache' },
    })
    if (!response.ok) return { ok: false, error: `direct trace returned HTTP ${response.status}` }
    const parsed = parseTrace(await response.text())
    return { ok: true, ...(parsed.ip ? { ip: parsed.ip } : {}), ...(parsed.warp ? { warp: parsed.warp } : {}) }
  } catch (error) {
    return { ok: false, error: `direct trace failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export interface WrongRouteProblem {
  readonly kind: 'warp-app' | 'same-exit'
  readonly expectedIp: string
  readonly observedIp?: string
  readonly warp?: string
  readonly message: string
}

export function classifyWrongRoute(proxiedIp: string, direct: DirectRouteTrace): WrongRouteProblem | undefined {
  if (!direct.ok) return undefined
  if (direct.warp === 'on' || direct.warp === 'plus') {
    return {
      kind: 'warp-app', expectedIp: proxiedIp, ...(direct.ip ? { observedIp: direct.ip } : {}), warp: direct.warp,
      message: `Another system WARP/VPN client is active (direct trace reports warp=${direct.warp}). Disable it so dsh-zen's app-owned WARP exit is used.`,
    }
  }
  if (direct.ip && direct.ip === proxiedIp) {
    return {
      kind: 'same-exit', expectedIp: proxiedIp, observedIp: direct.ip,
      message: `The WARP tunnel exit ${proxiedIp} equals the direct exit, so tunnel identity sharing can occur.`,
    }
  }
  return undefined
}
