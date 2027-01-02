/** Always-on loopback egress gateway. Authenticated, dynamic per-request dialing, fail-closed. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { EgressNotReadyError } from './types.js'
import type { EgressMode, EgressSnapshot, RequestLogEntry, RouteReason } from './types.js'
import { normalizeSessionTag, proxyHttpRequest } from './transport.js'
import { isOpencodeHost } from './router.js'
import { impersonateHttpRequest } from './impersonate.js'
import { bunHttpRequest } from './bunsidecar.js'

export interface GatewayRoute {
  readonly route: EgressMode
  readonly reason: RouteReason
  readonly host: string
  readonly proxyUrl?: string
  readonly notReady?: EgressNotReadyError
}

export interface GatewayRequestMeta {
  readonly target: string
  readonly host: string
  readonly provider?: string
  readonly model?: string
  readonly sessionId?: string
}

export interface GatewayOptions {
  readonly token?: string
  readonly decide: (target: string, snapshot: EgressSnapshot) => GatewayRoute | Promise<GatewayRoute>
  readonly snapshot: () => EgressSnapshot
  readonly onRequest?: (entry: RequestLogEntry, meta: GatewayRequestMeta) => void
  readonly directFetch?: typeof fetch
  readonly forwardTimeoutMs?: number
  readonly maxBodyBytes?: number
  /** Resolves the managed curl-impersonate binary, or undefined when unavailable. */
  readonly impersonate?: () => string | undefined
  /** Resolves the managed bun binary; its fetch fingerprint passes the pool gate. */
  readonly bun?: () => string | undefined
  /** Sidecar script path handed to the bun transport. */
  readonly bunScriptPath?: () => string
  /** Profile seed for the impersonation pick; changes on identity rotation. */
  readonly impersonateSeed?: () => string | undefined
  /** Debug sink for transport-level decisions. */
  readonly debugLog?: (line: string) => void
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
])

/**
 * Encode the session tag as the proxy basic-auth username so the local Tor
 * bridge can derive a per-session circuit; Bun fetch cannot set CONNECT
 * headers but does send Proxy-Authorization from the proxy URL creds.
 */
function rewriteProxyUser(proxyUrl: string, sessionTag: string): string {
  try {
    const url = new URL(proxyUrl)
    url.username = encodeURIComponent(normalizeSessionTag(sessionTag) ?? 'dsh-zen')
    url.password = 'x'
    return url.toString()
  } catch {
    return proxyUrl
  }
}

function readRequestBody(req: IncomingMessage, limit: number): Promise<Buffer> {  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    req.on('data', (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        chunks.length = 0
        reject(new Error(`request body exceeds ${limit} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.once('error', (error: unknown) => {
      if (done) return
      done = true
      reject(error)
    })
    req.once('aborted', () => {
      if (done) return
      done = true
      reject(new Error('request aborted'))
    })
  })
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function jsonError(res: ServerResponse, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
  const body = JSON.stringify({ error: { code, message, ...extra } })
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function copyHeaders(source: { rawHeaders?: string[] } | http.IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {}
  if ('rawHeaders' in source && Array.isArray(source.rawHeaders)) {
    const raw = source.rawHeaders
    for (let i = 0; i < raw.length; i += 2) {
      const name = raw[i]!.toLowerCase()
      if (HOP_BY_HOP.has(name) || name === 'content-length') continue
      const value = raw[i + 1] ?? ''
      headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`
    }
    return headers
  }
  for (const [name, value] of Object.entries(source)) {
    if (HOP_BY_HOP.has(name.toLowerCase()) || name.toLowerCase() === 'content-length') continue
    if (value === undefined) continue
    headers[name] = Array.isArray(value) ? value.join(', ') : String(value)
  }
  return headers
}

export class EgressGateway {
  readonly token: string
  private server: http.Server | undefined
  private port = 0

  constructor(private readonly options: GatewayOptions) {
    this.token = options.token ?? randomBytes(24).toString('base64url')
  }

  get url(): string {
    if (!this.port) throw new Error('gateway is not started')
    return `http://127.0.0.1:${this.port}`
  }

  get endpoint(): string {
    return `${this.url}/forward`
  }

  async start(): Promise<void> {
    if (this.server) return
    const server = http.createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('gateway could not bind a loopback port')
    }
    this.server = server
    this.port = address.port
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.port = 0
    if (!server) return
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now()
    const auth = req.headers.authorization ?? ''
    const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
    if (!token || !safeEqual(token, this.token)) {
      req.resume()
      jsonError(res, 401, 'UNAUTHORIZED', 'Missing or invalid gateway token.')
      return
    }
    if ((req.url ?? '') !== '/forward') {
      req.resume()
      jsonError(res, 404, 'NOT_FOUND', 'Unknown gateway route.')
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const bodyAllowed = method !== 'GET' && method !== 'HEAD'
    const target = req.headers['x-zen-target']
    if (typeof target !== 'string' || target.length === 0) {
      req.resume()
      jsonError(res, 400, 'MISSING_TARGET', 'x-zen-target header is required.')
      return
    }
    let map: URL
    try {
      map = new URL(target)
      if (map.protocol !== 'http:' && map.protocol !== 'https:') throw new Error('bad protocol')
    } catch {
      req.resume()
      jsonError(res, 400, 'INVALID_TARGET', 'x-zen-target must be an http(s) URL.')
      return
    }
    const provider = typeof req.headers['x-zen-provider'] === 'string' ? req.headers['x-zen-provider'] : undefined
    const model = typeof req.headers['x-zen-model'] === 'string' ? req.headers['x-zen-model'] : undefined
    const sessionId = typeof req.headers['x-zen-session'] === 'string' ? req.headers['x-zen-session'] : undefined
    const meta: GatewayRequestMeta = {
      target, host: map.hostname, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(sessionId ? { sessionId } : {}),
    }

    const snapshot = this.options.snapshot()
    let route: GatewayRoute
    try {
      route = await this.options.decide(target, snapshot)
    } catch (error) {
      req.resume()
      if (error instanceof EgressNotReadyError) {
        jsonError(res, 503, error.code, error.message, { mode: error.mode, phase: error.phase, retryable: error.retryable })
        this.log(res, started, map.hostname, snapshot.mode, 'not-ready', provider, model, sessionId)
      } else {
        jsonError(res, 500, 'ROUTE_FAILED', error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (route.notReady) {
      req.resume()
      const error = route.notReady
      jsonError(res, 503, error.code, error.message, { mode: error.mode, phase: error.phase, retryable: error.retryable })
      this.log(res, started, route.host, route.route, route.reason, provider, model, sessionId)
      return
    }

    let body: Buffer = Buffer.alloc(0)
    try {
      if (bodyAllowed) body = await readRequestBody(req, this.options.maxBodyBytes ?? 32 * 1024 * 1024)
      else req.resume()
    } catch (error) {
      req.resume()
      jsonError(res, 413, 'BODY_TOO_LARGE', error instanceof Error ? error.message : String(error))
      return
    }

    const upstreamHeaders: Record<string, string> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase()
      if (lower.startsWith('x-zen-') || lower === 'authorization' || lower === 'host' || lower === 'content-length') continue
      if (HOP_BY_HOP.has(lower) || lower === 'accept-encoding') continue
      if (value !== undefined) upstreamHeaders[lower] = Array.isArray(value) ? value.join(', ') : value
    }
    upstreamHeaders['accept-encoding'] = 'identity'
    if (bodyAllowed && body.length > 0) upstreamHeaders['content-length'] = String(body.length)
    // Provider auth rides in a private gateway header so the local gateway
    // bearer can be verified first. Only authenticated callers reach here.
    const upstreamAuthorization = req.headers['x-zen-upstream-authorization']
    if (typeof upstreamAuthorization === 'string' && upstreamAuthorization.trim().length > 0) {
      upstreamHeaders.authorization = upstreamAuthorization.trim()
    }

    const abort = new AbortController()
    let finished = false
    const forwardTimeoutMs = this.options.forwardTimeoutMs ?? 120_000
    const timer = setTimeout(() => abort.abort(new Error(`gateway forward timeout after ${forwardTimeoutMs}ms`)), forwardTimeoutMs)
    timer.unref?.()
    const onClientClose = (): void => {
      if (!finished) abort.abort(new Error('client disconnected'))
    }
    res.once('close', onClientClose)
    const finishLog = (status: number | undefined): void => {
      finished = true
      clearTimeout(timer)
      res.removeListener('close', onClientClose)
      this.logWithStatus(route, started, map.hostname, provider, model, status, snapshot, sessionId)
    }

    try {
      const bunBinary = this.options.bun?.()
      const impersonateBinary = this.options.impersonate?.()
      if (isOpencodeHost(map.hostname) && (bunBinary !== undefined || impersonateBinary !== undefined)) {
        // Managed hosts leave through a fingerprint-pinned transport: the
        // free-pool gate scores client TLS, and undici's gets streams cut.
        // Bun fetch first (the fingerprint stock OpenCode and every working
        // fork rides); curl-impersonate profiles are the fallback.
        // Tor's SOCKS bridge isolates circuits by proxy-auth username; WARP
        // must keep its original endpoint/credentials untouched.
        const sidecarProxy = bunBinary !== undefined && route.route === 'tor' && route.proxyUrl !== undefined
          ? rewriteProxyUser(route.proxyUrl, sessionId ?? 'dsh-zen')
          : route.proxyUrl
        const upstream = bunBinary !== undefined
          ? await bunHttpRequest({
              bunBinary,
              scriptPath: this.options.bunScriptPath?.() ?? 'bun-proxy.mjs',
              target,
              method,
              headers: upstreamHeaders,
              ...(bodyAllowed && body.length > 0 ? { body } : {}),
              proxyUrl: sidecarProxy,
              signal: abort.signal,
              connectTimeoutMs: Math.min(forwardTimeoutMs, 30_000),
              ...(this.options.debugLog ? { log: line => this.options.debugLog!(`bun ${line}`) } : {}),
            })
          : await impersonateHttpRequest({
              binary: impersonateBinary!,
              target,
              method,
              headers: upstreamHeaders,
              ...(bodyAllowed && body.length > 0 ? { body } : {}),
              proxyUrl: route.proxyUrl,
              signal: abort.signal,
              connectTimeoutMs: Math.min(forwardTimeoutMs, 30_000),
              ...(this.options.impersonateSeed ? { profileSeed: this.options.impersonateSeed() ?? target } : {}),
              ...(this.options.debugLog ? { log: line => this.options.debugLog!(`impersonate ${line}`) } : {}),
            })
        clearTimeout(timer)
        res.writeHead(upstream.statusCode, copyHeaders(upstream.headers))
        const status = upstream.statusCode
        this.streamIncoming(upstream.stream, res, () => finishLog(status))
      } else if (route.proxyUrl) {
        const upstream = await proxyHttpRequest(route.proxyUrl, target, {
          method,
          headers: upstreamHeaders,
          ...(bodyAllowed && body.length > 0 ? { body } : {}),
          signal: abort.signal,
          timeoutMs: forwardTimeoutMs,
          // Per-session circuit isolation on the Tor bridge: each DSH session
          // (including spawned agents) gets its own circuit and exit IP. WARP
          // proxies do not carry session tags.
          ...(route.route === 'tor' && sessionId !== undefined ? { sessionTag: sessionId } : {}),
        })
        clearTimeout(timer)
        res.writeHead(upstream.statusCode ?? 502, copyHeaders(upstream.headers))
        const status = upstream.statusCode
        this.streamIncoming(upstream, res, () => finishLog(status))
      } else {
        const fetcher = this.options.directFetch ?? fetch
        const headers = new Headers()
        for (const [name, value] of Object.entries(upstreamHeaders)) {
          if (name === 'content-length') continue
          headers.set(name, value)
        }
        const upstream = await fetcher(target, {
          method,
          headers,
          ...(bodyAllowed && body.length > 0 ? { body: new Uint8Array(body) } : {}),
          signal: abort.signal,
          redirect: 'manual',
        })
        clearTimeout(timer)
        const outHeaders: Record<string, string> = {}
        upstream.headers.forEach((value, name) => {
          const lower = name.toLowerCase()
          if (HOP_BY_HOP.has(lower) || lower === 'content-length' || lower === 'content-encoding') return
          outHeaders[lower] = value
        })
        res.writeHead(upstream.status, outHeaders)
        const status = upstream.status
        if (!upstream.body) {
          res.end()
          finishLog(status)
        } else {
          const nodeStream = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream<Uint8Array>)
          this.streamNode(nodeStream, res, () => finishLog(status))
        }
      }
    } catch (error) {
      const aborted = abort.signal.aborted
      if (!res.headersSent) {
        const message = error instanceof Error ? error.message : String(error)
        jsonError(res, aborted ? 504 : 502, aborted ? 'GATEWAY_TIMEOUT' : 'UPSTREAM_FAILED', message)
      } else {
        res.destroy()
      }
      finishLog(aborted ? 504 : 502)
    }
  }

  private streamIncoming(
    upstream: Readable & { statusCode?: number; headers: http.IncomingHttpHeaders; complete?: boolean },
    res: ServerResponse,
    done: () => void,
  ): void {
    let ended = false
    const finish = (): void => {
      if (ended) return
      ended = true
      done()
    }
    upstream.on('data', (chunk: Buffer) => {
      if (!res.write(chunk)) upstream.pause()
    })
    res.on('drain', () => upstream.resume())
    upstream.once('end', () => { res.end(); finish() })
    upstream.once('error', () => { res.destroy(); finish() })
    upstream.once('aborted', () => { res.destroy(); finish() })
    res.once('close', () => { if (!upstream.complete) upstream.destroy(); finish() })
  }

  private streamNode(stream: Readable, res: ServerResponse, done: () => void): void {
    let ended = false
    const finish = (): void => {
      if (ended) return
      ended = true
      done()
    }
    stream.on('data', (chunk: Buffer) => {
      if (!res.write(chunk)) stream.pause()
    })
    res.on('drain', () => stream.resume())
    stream.once('end', () => { res.end(); finish() })
    stream.once('error', () => { res.destroy(); finish() })
    res.once('close', () => { stream.destroy(); finish() })
  }

  private log(res: ServerResponse, started: number, host: string, route: EgressMode, reason: RouteReason, provider: string | undefined, model: string | undefined, sessionId: string | undefined): void {
    this.options.onRequest?.({
      at: started,
      host,
      route,
      reason,
      status: res.statusCode,
      durationMs: Date.now() - started,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    }, {
      target: '', host, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(sessionId ? { sessionId } : {}),
    })
  }

  private logWithStatus(route: GatewayRoute, started: number, host: string, provider: string | undefined, model: string | undefined, status: number | undefined, snapshot: EgressSnapshot, sessionId: string | undefined): void {
    this.options.onRequest?.({
      at: started,
      host,
      route: route.route,
      reason: route.reason,
      ...(status !== undefined ? { status } : {}),
      durationMs: Date.now() - started,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(snapshot.exitIp ? { ip: snapshot.exitIp } : {}),
    }, {
      target: '', host, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(sessionId ? { sessionId } : {}),
    })
  }
}
