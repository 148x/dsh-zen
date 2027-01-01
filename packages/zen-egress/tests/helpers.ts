import { mkdtempSync, rmSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function makeTempDir(prefix = 'dsh-zen-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function removeTempDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}

export interface EnvRestore {
  restore(): void
}

export function setEnv(name: string, value: string | undefined): EnvRestore {
  const had = Object.prototype.hasOwnProperty.call(process.env, name)
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return {
    restore() {
      if (had && previous !== undefined) process.env[name] = previous
      else delete process.env[name]
    },
  }
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise<void>(resolve => setTimeout(resolve, 20))
  }
  if (!(await check())) throw new Error(`condition not met within ${timeoutMs}ms`)
}

export interface TestHttpServer {
  readonly url: string
  readonly port: number
  close(): Promise<void>
}

export async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<TestHttpServer> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.once('end', () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch(error => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(error instanceof Error ? error.message : String(error))
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test HTTP server did not bind loopback')
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
}

export interface ConnectProxyOptions {
  readonly rejectStatus?: number
  readonly basicAuth?: { username: string; password: string }
  readonly closeImmediately?: boolean
  readonly invalidResponse?: boolean
  readonly silent?: boolean
  readonly onConnect?: (authority: string, headers: string) => void
}

export interface TestConnectProxy {
  readonly url: string
  readonly host: string
  readonly port: number
  readonly seen: string[]
  close(): Promise<void>
}

export async function startConnectProxy(options: ConnectProxyOptions = {}): Promise<TestConnectProxy> {
  const seen: string[] = []
  const sockets = new Set<net.Socket>()
  const track = (socket: net.Socket): void => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  const server = net.createServer(client => {
    track(client)
    let buffer = Buffer.alloc(0)
    if (options.closeImmediately) {
      client.end()
      return
    }
    if (options.silent) return
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) return
      client.removeListener('data', onData)
      const head = buffer.subarray(0, end).toString('latin1')
      const rest = buffer.subarray(end + 4)
      const [requestLine = '', ...headerLines] = head.split('\r\n')
      const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/.exec(requestLine)
      if (!match) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        return
      }
      const authority = match[1]!
      seen.push(head)
      options.onConnect?.(authority, head)
      if (options.invalidResponse) {
        client.end('NOT HTTP\r\n\r\n')
        return
      }
      if (options.rejectStatus !== undefined) {
        client.end(`HTTP/1.1 ${options.rejectStatus} Rejected\r\nContent-Length: 0\r\n\r\n`)
        return
      }
      if (options.basicAuth) {
        const expected = `Proxy-Authorization: Basic ${Buffer.from(`${options.basicAuth.username}:${options.basicAuth.password}`).toString('base64')}`
        if (!headerLines.some(line => line.toLowerCase() === expected.toLowerCase())) {
          client.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n')
          return
        }
      }
      const lastColon = authority.lastIndexOf(':')
      const host = authority.slice(0, lastColon).replace(/^\[|\]$/g, '')
      const port = Number(authority.slice(lastColon + 1))
      const connectHost = host === 'localhost' ? '127.0.0.1' : host
      const upstream = net.connect({ host: connectHost, port })
      track(upstream)
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (rest.length > 0) upstream.write(rest)
        client.pipe(upstream)
        upstream.pipe(client)
      })
      upstream.once('error', () => {
        if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      })
      client.once('error', () => { upstream.destroy() })
    }
    client.on('data', onData)
    client.once('error', () => { /* client disconnected */ })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test CONNECT proxy did not bind loopback')
  const host = '127.0.0.1'
  const port = address.port
  return {
    url: `http://${host}:${port}`,
    host,
    port,
    seen,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
}

export async function getFreeClosedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  const port = address.port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}
