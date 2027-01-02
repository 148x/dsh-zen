/** Low-level HTTP CONNECT, SOCKS5, and loopback proxy request primitives. */
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { TunnelError } from './types.js'

export interface ProxyEndpoint {
  readonly host: string
  readonly port: number
  readonly username?: string
  readonly password?: string
  readonly url: string
}

export function parseProxyUrl(value: string): ProxyEndpoint {
  let url: URL
  try { url = new URL(value) } catch { throw new TunnelError('INVALID_PROXY', `Invalid proxy URL: ${value}`) }
  if (!['http:', 'https:'].includes(url.protocol)) throw new TunnelError('INVALID_PROXY', `Unsupported proxy protocol: ${url.protocol}`)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80)
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) throw new TunnelError('INVALID_PROXY', 'Proxy URL needs a host and valid port')
  return {
    host, port,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    url: value,
  }
}

/** Canonical session tag shared by the gateway sidecar, bridge, and probe. */
export function normalizeSessionTag(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48)
  return cleaned.length > 0 ? cleaned : undefined
}

export function proxyUrlFor(host: string, port: number, username?: string, password?: string): string {
  const auth = username !== undefined ? `${encodeURIComponent(username)}:${encodeURIComponent(password ?? '')}@` : ''
  return `http://${auth}${host}:${port}`
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('operation aborted')
}

function connectTcp(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal))
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      if (error) { socket.destroy(); reject(error) } else { resolve(socket) }
    }
    const onConnect = () => finish()
    const onError = (error: Error) => finish(error)
    const onAbort = () => finish(abortError(signal))
    const timer = setTimeout(() => finish(new Error(`connect timeout after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
    socket.once('connect', onConnect)
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function readConnectResponse(socket: net.Socket, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let settled = false
    const finish = (error?: Error, rest?: Buffer) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('close', onClose)
      socket.removeListener('error', onError)
      if (error) reject(error); else resolve(rest ?? Buffer.alloc(0))
    }
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) {
        if (buffer.length > 64 * 1024) finish(new Error('proxy CONNECT response headers too large'))
        return
      }
      const head = buffer.subarray(0, end).toString('latin1')
      const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head)
      if (!status) return finish(new Error('proxy returned an invalid CONNECT response'))
      const code = Number(status[1])
      if (code < 200 || code >= 300) return finish(new Error(`proxy CONNECT failed with HTTP ${code}`))
      finish(undefined, buffer.subarray(end + 4))
    }
    const onEnd = () => finish(new Error('proxy closed connection before CONNECT completed'))
    const onClose = () => finish(new Error('proxy closed connection before CONNECT completed'))
    const onError = (error: Error) => finish(error)
    const onAbort = () => finish(abortError(signal))
    const timer = setTimeout(() => finish(new Error('proxy CONNECT timed out')), timeoutMs)
    timer.unref?.()
    socket.on('data', onData)
    socket.once('end', onEnd)
    socket.once('close', onClose)
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Open a CONNECT tunnel and optionally wrap it with TLS for the target host. */
export async function openProxySocket(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  tlsForHttps: boolean,
  options: { timeoutMs?: number; signal?: AbortSignal; sessionTag?: string } = {},
): Promise<net.Socket | tls.TLSSocket> {
  const proxy = parseProxyUrl(proxyUrl)
  const timeoutMs = options.timeoutMs ?? 15_000
  const raw = await connectTcp(proxy.host, proxy.port, Math.min(timeoutMs, 10_000), options.signal)
  raw.setTimeout(0)
  const authority = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`
  const auth = proxy.username !== undefined
    ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}\r\n`
    : ''
  const normalizedTag = normalizeSessionTag(options.sessionTag)
  const session = normalizedTag !== undefined ? `X-Zen-Session: ${normalizedTag}\r\n` : ''
  raw.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}${session}Proxy-Connection: keep-alive\r\n\r\n`)
  let rest: Buffer
  try {
    rest = await readConnectResponse(raw, timeoutMs, options.signal)
  } catch (error) {
    raw.destroy()
    throw new TunnelError('PROXY_CONNECT', `Could not open tunnel via ${proxy.host}:${proxy.port}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (rest.length > 0) raw.unshift(rest)
  if (!tlsForHttps) return raw
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    if (options.signal?.aborted) { raw.destroy(); return reject(abortError(options.signal)) }
    const tlsSocket = tls.connect({
      socket: raw,
      servername: net.isIP(targetHost) ? undefined : targetHost,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: true,
    })
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      tlsSocket.removeListener('secureConnect', onSecure)
      tlsSocket.removeListener('error', onError)
      if (error) { tlsSocket.destroy(); reject(error) } else { resolve(tlsSocket) }
    }
    const onSecure = () => finish()
    const onError = (error: Error) => finish(new TunnelError('TLS', `TLS handshake failed for ${targetHost}: ${error.message}`))
    const onAbort = () => finish(abortError(options.signal))
    const timer = setTimeout(() => finish(new Error(`TLS handshake timed out for ${targetHost}`)), timeoutMs)
    timer.unref?.()
    tlsSocket.once('secureConnect', onSecure)
    tlsSocket.once('error', onError)
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface ProxyRequestOptions {
  readonly method: string
  readonly headers?: Record<string, string | string[] | undefined>
  readonly body?: Buffer
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Session tag echoed to the local bridge; drives per-session circuit isolation. */
  readonly sessionTag?: string
}

/** Send an HTTP/1.1 request through an HTTP CONNECT proxy and return the streaming response. */
export async function proxyHttpRequest(
  proxyUrl: string,
  targetUrl: string,
  options: ProxyRequestOptions,
): Promise<http.IncomingMessage> {
  const url = new URL(targetUrl)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TunnelError('INVALID_TARGET', 'Only http and https targets are supported')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80)
  const timeoutMs = options.timeoutMs ?? 15_000
  const socket = await openProxySocket(proxyUrl, host, port, url.protocol === 'https:', {
    timeoutMs,
    signal: options.signal,
    ...(options.sessionTag !== undefined ? { sessionTag: options.sessionTag } : {}),
  })
  const headers: Record<string, string | string[] | undefined> = { ...options.headers }
  delete headers['proxy-authorization']
  delete headers['proxy-connection']
  headers.host = url.host
  if (options.body) headers['content-length'] = String(options.body.length)
  headers.connection = 'close'
  delete headers['transfer-encoding']
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    let response: http.IncomingMessage | undefined
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (error) { socket.destroy(); reject(error) }
    }
    const onAbort = () => {
      const error = abortError(options.signal)
      response?.destroy(error)
      finish(error)
    }
    const timer = setTimeout(() => finish(new TunnelError('TIMEOUT', `request to ${url.host} timed out`)), timeoutMs)
    timer.unref?.()
    const req = http.request({
      host, port,
      method: options.method,
      path: `${url.pathname}${url.search}`,
      headers,
      createConnection: () => socket,
    }, res => {
      response = res
      if (!settled) {
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        options.signal?.addEventListener('abort', () => res.destroy(abortError(options.signal)), { once: true })
        resolve(res)
      }
    })
    req.on('error', error => finish(error instanceof Error ? error : new Error(String(error))))
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.body && options.body.length > 0) req.write(options.body)
    req.end()
  })
}

class SocksReader {
  private buffer = Buffer.alloc(0)
  private ended = false
  private failure: Error | undefined
  private waiter: { need: number; resolve: (value: Buffer) => void; reject: (error: Error) => void } | undefined
  private readonly onData = (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.pump() }
  private readonly onEnd = () => { this.ended = true; this.pump() }
  private readonly onError = (error: Error) => { this.failure = error; this.pump() }

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData)
    socket.once('end', this.onEnd)
    socket.once('close', this.onEnd)
    socket.once('error', this.onError)
  }

  readExact(need: number): Promise<Buffer> {
    if (this.buffer.length >= need) {
      const value = this.buffer.subarray(0, need)
      this.buffer = this.buffer.subarray(need)
      return Promise.resolve(value)
    }
    if (this.failure) return Promise.reject(this.failure)
    if (this.ended) return Promise.reject(new Error('socks5 connection closed'))
    if (this.waiter) return Promise.reject(new Error('socks5 concurrent read'))
    return new Promise((resolve, reject) => {
      this.waiter = { need, resolve, reject }
      this.pump()
    })
  }

  private pump(): void {
    const waiter = this.waiter
    if (!waiter) return
    if (this.buffer.length >= waiter.need) {
      const value = this.buffer.subarray(0, waiter.need)
      this.buffer = this.buffer.subarray(waiter.need)
      this.waiter = undefined
      waiter.resolve(value)
    } else if (this.failure) {
      this.waiter = undefined
      waiter.reject(this.failure)
    } else if (this.ended) {
      this.waiter = undefined
      waiter.reject(new Error('socks5 connection closed'))
    }
  }

  /** Detach the reader and return any extra bytes already read. */
  release(): Buffer {
    this.socket.pause()
    this.socket.removeListener('data', this.onData)
    this.socket.removeListener('end', this.onEnd)
    this.socket.removeListener('close', this.onEnd)
    this.socket.removeListener('error', this.onError)
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    this.waiter = undefined
    return rest
  }

  dispose(): void {
    this.socket.removeListener('data', this.onData)
    this.socket.removeListener('end', this.onEnd)
    this.socket.removeListener('close', this.onEnd)
    this.socket.removeListener('error', this.onError)
    this.waiter = undefined
  }
}

/** Open a SOCKS5 CONNECT tunnel (used by the Tor bridge and probes). */
export async function openSocks5Socket(options: {
  socksHost: string
  socksPort: number
  targetHost: string
  targetPort: number
  username?: string
  password?: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<net.Socket> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const socket = await connectTcp(options.socksHost, options.socksPort, Math.min(timeoutMs, 10_000), options.signal)
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('socks5 timeout')))
  const reader = new SocksReader(socket)
  try {
    const hasAuth = options.username !== undefined
    socket.write(Buffer.from(hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]))
    const method = await reader.readExact(2)
    if (method[0] !== 0x05) throw new Error('socks5 invalid greeting')
    if (method[1] === 0x02) {
      if (!hasAuth) throw new Error('socks5 proxy requires authentication')
      const user = Buffer.from(options.username ?? '', 'utf8')
      const pass = Buffer.from(options.password ?? '', 'utf8')
      if (user.length > 255 || pass.length > 255) throw new Error('socks5 credentials too long')
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
      const auth = await reader.readExact(2)
      if (auth[1] !== 0x00) throw new Error('socks5 authentication failed')
    } else if (method[1] !== 0x00) {
      throw new Error('socks5 no acceptable authentication method')
    }
    const host = options.targetHost
    let addr: Buffer
    if (net.isIPv4(host)) {
      addr = Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number))])
    } else if (net.isIPv6(host)) {
      const full = expandIpv6(host)
      addr = Buffer.concat([Buffer.from([0x04]), full])
    } else {
      const domain = Buffer.from(host, 'utf8')
      if (domain.length === 0 || domain.length > 255) throw new Error('socks5 target host invalid')
      addr = Buffer.concat([Buffer.from([0x03, domain.length]), domain])
    }
    const port = Buffer.alloc(2)
    port.writeUInt16BE(options.targetPort, 0)
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, port]))
    const header = await reader.readExact(4)
    if (header[0] !== 0x05 || header[1] !== 0x00) throw new Error(`socks5 connect failed with reply ${header[1]}`)
    const atyp = header[3]
    if (atyp === 0x01) await reader.readExact(6)
    else if (atyp === 0x04) await reader.readExact(18)
    else if (atyp === 0x03) {
      const length = await reader.readExact(1)
      await reader.readExact(length[0]! + 2)
    } else throw new Error(`socks5 unknown address type ${atyp}`)
    socket.setTimeout(0)
    const rest = reader.release()
    if (rest.length > 0) socket.unshift(rest)
    socket.resume()
    return socket
  } catch (error) {
    reader.dispose()
    socket.destroy()
    throw error
  }
}

function expandIpv6(host: string): Buffer {
  const [left, right] = host.split('::')
  const leftParts = left ? left.split(':') : []
  const rightParts = right ? right.split(':') : []
  const missing = 8 - leftParts.length - rightParts.length
  const groups = [...leftParts, ...Array.from({ length: host.includes('::') ? missing : 0 }, () => '0'), ...rightParts]
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) out.writeUInt16BE(Number.parseInt(groups[i] ?? '0', 16) || 0, i * 2)
  return out
}
