import type { IncomingMessage } from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  normalizeSessionTag,
  openProxySocket,
  openSocks5Socket,
  parseProxyUrl,
  proxyHttpRequest,
  proxyUrlFor,
} from '../src/transport.ts'
import { TunnelError } from '../src/types.ts'
import {
  getFreeClosedPort,
  startConnectProxy,
  startHttpServer,
  type TestConnectProxy,
  type TestHttpServer,
} from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* ignore */ }
  }
})

function track<T>(value: T, cleanup: (value: T) => Promise<void> | void): T {
  cleanups.push(() => cleanup(value))
  return value
}

async function startTcpServer(onConnection: (socket: net.Socket) => void): Promise<{ port: number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => { /* test server ignores client resets */ })
    onConnection(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('tcp test server did not bind')
  return {
    port: address.port,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
}

function trackServer<T extends { close(): Promise<void> }>(server: T): T {
  return track(server, value => value.close())
}

function trackProxy(proxy: TestConnectProxy): TestConnectProxy {
  return track(proxy, value => value.close())
}

function trackHttp(server: TestHttpServer): TestHttpServer {
  return track(server, value => value.close())
}

async function readResponseStream(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  await new Promise<void>((resolve, reject) => {
    response.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk))
    response.once('end', () => resolve())
    response.once('error', reject)
  })
  return Buffer.concat(chunks).toString('utf8')
}

async function readSocket(socket: net.Socket): Promise<string> {
  socket.setEncoding('utf8')
  let text = ''
  return new Promise<string>((resolve, reject) => {
    socket.on('data', chunk => { text += String(chunk) })
    socket.once('end', () => resolve(text))
    socket.once('close', () => resolve(text))
    socket.once('error', reject)
  })
}

describe('proxy URL helpers', () => {
  it('parses HTTP and HTTPS proxy URLs with defaults and credentials', () => {
    expect(parseProxyUrl('http://127.0.0.1:8080')).toEqual({
      host: '127.0.0.1', port: 8080, url: 'http://127.0.0.1:8080',
    })
    expect(parseProxyUrl('https://proxy.example.test')).toMatchObject({ host: 'proxy.example.test', port: 443 })
    expect(parseProxyUrl('http://proxy.example.test')).toMatchObject({ port: 80 })
    expect(parseProxyUrl('http://user%40name:p%3Ass@[::1]:3128')).toEqual({
      host: '::1',
      port: 3128,
      username: 'user@name',
      password: 'p:ss',
      url: 'http://user%40name:p%3Ass@[::1]:3128',
    })
  })

  it('rejects invalid proxy URLs and unsupported protocols', () => {
    for (const value of ['not a url', 'socks5://127.0.0.1:1080', 'ftp://127.0.0.1:21', 'http://127.0.0.1:0', 'http://:80']) {
      try {
        parseProxyUrl(value)
        throw new Error(`expected failure for ${value}`)
      } catch (error) {
        expect(error).toBeInstanceOf(TunnelError)
        expect((error as TunnelError).code).toBe('INVALID_PROXY')
      }
    }
  })

  it('builds proxy URLs with optional URL-encoded credentials', () => {
    expect(proxyUrlFor('127.0.0.1', 8080)).toBe('http://127.0.0.1:8080')
    expect(proxyUrlFor('127.0.0.1', 8080, 'user name', 'p@ss:word')).toBe('http://user%20name:p%40ss%3Aword@127.0.0.1:8080')
    expect(proxyUrlFor('127.0.0.1', 8080, 'user', undefined)).toBe('http://user:@127.0.0.1:8080')
  })

  it('normalizes session tags for headers, circuit users, and probes', () => {
    expect(normalizeSessionTag(' session/one with spaces ')).toBe('sessiononewithspaces')
    expect(normalizeSessionTag('abc_DEF-123.xyz')).toBe('abc_DEF-123.xyz')
    expect(normalizeSessionTag('x'.repeat(60))).toHaveLength(48)
    expect(normalizeSessionTag('   ')).toBeUndefined()
    expect(normalizeSessionTag('///')).toBeUndefined()
    expect(normalizeSessionTag(undefined)).toBeUndefined()
  })
})

describe('openProxySocket error paths', () => {
  it('rejects refused proxy connections', async () => {
    const port = await getFreeClosedPort()
    await expect(openProxySocket(`http://127.0.0.1:${port}`, 'example.test', 443, false, { timeoutMs: 500 }))
      .rejects.toThrow(/ECONNREFUSED/)
  })

  it('wraps rejected CONNECT responses', async () => {
    const proxy = trackProxy(await startConnectProxy({ rejectStatus: 407 }))
    await expect(openProxySocket(proxy.url, 'example.test', 443, false, { timeoutMs: 1_000 }))
      .rejects.toMatchObject({ code: 'PROXY_CONNECT' })
    try {
      await openProxySocket(proxy.url, 'example.test', 443, false, { timeoutMs: 1_000 })
    } catch (error) {
      expect((error as Error).message).toContain('HTTP 407')
    }
    expect(proxy.seen[0]).toContain('CONNECT example.test:443 HTTP/1.1')
  })

  it('rejects invalid CONNECT responses and early closes', async () => {
    const invalid = trackProxy(await startConnectProxy({ invalidResponse: true }))
    await expect(openProxySocket(invalid.url, 'example.test', 443, false, { timeoutMs: 1_000 }))
      .rejects.toThrow(/proxy returned an invalid CONNECT response/)
    const closed = trackProxy(await startConnectProxy({ closeImmediately: true }))
    await expect(openProxySocket(closed.url, 'example.test', 443, false, { timeoutMs: 1_000 }))
      .rejects.toThrow(/proxy closed connection before CONNECT completed/)
  })

  it('times out a silent proxy', async () => {
    const silent = trackProxy(await startConnectProxy({ silent: true }))
    await expect(openProxySocket(silent.url, 'example.test', 443, false, { timeoutMs: 100 }))
      .rejects.toThrow(/proxy CONNECT timed out/)
  })

  it('honors pre-aborted and in-flight abort signals', async () => {
    const silent = trackProxy(await startConnectProxy({ silent: true }))
    const pre = new AbortController()
    pre.abort(new Error('pre-aborted'))
    await expect(openProxySocket(silent.url, 'example.test', 443, false, { signal: pre.signal }))
      .rejects.toThrow('pre-aborted')
    const live = new AbortController()
    const timer = setTimeout(() => live.abort(new Error('mid-abort')), 40)
    try {
      await expect(openProxySocket(silent.url, 'example.test', 443, false, { timeoutMs: 2_000, signal: live.signal }))
        .rejects.toMatchObject({ code: 'PROXY_CONNECT' })
    } finally {
      clearTimeout(timer)
    }
  })

  it('supports authenticated CONNECT and raw socket exchange', async () => {
    const target = trackHttp(await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`raw:${req.url}`)
    }))
    const proxy = trackProxy(await startConnectProxy({ basicAuth: { username: 'alice', password: 's:cret' } }))
    const proxyUrl = `http://alice:s%3Acret@${proxy.host}:${proxy.port}`
    const socket = await openProxySocket(proxyUrl, '127.0.0.1', target.port, false, {
      timeoutMs: 2_000, sessionTag: 'session/tag one',
    })
    socket.write(`GET /raw-path HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`)
    const response = await readSocket(socket)
    expect(response).toContain('200 OK')
    expect(response).toContain('raw:/raw-path')
    socket.destroy()
    expect(proxy.seen[0]).toContain('Proxy-Authorization: Basic ')
    expect(proxy.seen[0]).toContain('X-Zen-Session: sessiontagone')
    expect(proxy.seen[0]).toContain(`CONNECT 127.0.0.1:${target.port} HTTP/1.1`)

    const badProxy = trackProxy(await startConnectProxy({ basicAuth: { username: 'alice', password: 'other' } }))
    await expect(openProxySocket(`http://alice:wrong@${badProxy.host}:${badProxy.port}`, 'example.test', 443, false, { timeoutMs: 1_000 }))
      .rejects.toThrow(/HTTP 407/)
  })
})

describe('proxyHttpRequest through a local CONNECT proxy', () => {
  it('forwards method, headers, and body to a local HTTP target', async () => {
    const records: Array<{ method?: string; url?: string; headers: Record<string, unknown>; body: string }> = []
    const target = trackHttp(await startHttpServer((req, res, body) => {
      records.push({ method: req.method, url: req.url, headers: req.headers, body: body.toString('utf8') })
      res.writeHead(201, { 'content-type': 'application/json', 'x-upstream': 'yes' })
      res.end(JSON.stringify({ ok: true }))
    }))
    const proxy = trackProxy(await startConnectProxy({ basicAuth: { username: 'u', password: 'p' } }))
    const endpoint = `http://u:p@${proxy.host}:${proxy.port}`
    const body = Buffer.from('{"hello":"world"}')
    const response = await proxyHttpRequest(endpoint, `${target.url}/v1/echo?q=1`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test': 'abc',
        'proxy-authorization': 'Bearer secret',
        'proxy-connection': 'keep-alive',
        'transfer-encoding': 'chunked',
        host: 'wrong.example',
      },
      body,
      timeoutMs: 2_000,
    })
    expect(response.statusCode).toBe(201)
    expect(response.headers['x-upstream']).toBe('yes')
    expect(JSON.parse(await readResponseStream(response))).toEqual({ ok: true })

    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ method: 'POST', url: '/v1/echo?q=1', body: '{"hello":"world"}' })
    expect(records[0]?.headers['content-type']).toBe('application/json')
    expect(records[0]?.headers['x-test']).toBe('abc')
    expect(records[0]?.headers.host).toBe(`127.0.0.1:${target.port}`)
    expect(records[0]?.headers['content-length']).toBe(String(body.length))
    expect(records[0]?.headers['proxy-authorization']).toBeUndefined()
    expect(records[0]?.headers['proxy-connection']).toBeUndefined()
    expect(records[0]?.headers['transfer-encoding']).toBeUndefined()
    expect(records[0]?.headers.connection).toBe('close')
    expect(proxy.seen[0]).toContain(`CONNECT 127.0.0.1:${target.port} HTTP/1.1`)
    expect(proxy.seen[0]).toContain('Proxy-Authorization: Basic ')
  })

  it('streams GET responses without a request body', async () => {
    const target = trackHttp(await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: one\n\n')
      setTimeout(() => {
        res.write('data: two\n\n')
        res.end()
      }, 10)
    }))
    const proxy = trackProxy(await startConnectProxy())
    const response = await proxyHttpRequest(proxy.url, `${target.url}/stream`, { method: 'GET', timeoutMs: 2_000 })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('text/event-stream')
    expect(await readResponseStream(response)).toBe('data: one\n\ndata: two\n\n')
  })

  it('supports domain targets and SOCKS5-style hostnames via CONNECT authority', async () => {
    const target = trackHttp(await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    }))
    const proxy = trackProxy(await startConnectProxy())
    const response = await proxyHttpRequest(proxy.url, `http://localhost:${target.port}/`, { method: 'GET', timeoutMs: 2_000 })
    expect(response.statusCode).toBe(200)
    expect(await readResponseStream(response)).toBe('ok')
    expect(proxy.seen[0]).toContain(`CONNECT localhost:${target.port} HTTP/1.1`)
  })

  it('rejects invalid target protocols and failed proxy tunnels', async () => {
    await expect(proxyHttpRequest('http://127.0.0.1:1', 'ftp://example.test/file', { method: 'GET' }))
      .rejects.toMatchObject({ code: 'INVALID_TARGET' })
    const proxy = trackProxy(await startConnectProxy())
    const closedPort = await getFreeClosedPort()
    await expect(proxyHttpRequest(proxy.url, `http://127.0.0.1:${closedPort}/`, { method: 'GET', timeoutMs: 2_000 }))
      .rejects.toMatchObject({ code: 'PROXY_CONNECT' })
    const rejecting = trackProxy(await startConnectProxy({ rejectStatus: 403 }))
    await expect(proxyHttpRequest(rejecting.url, 'http://example.test/', { method: 'GET', timeoutMs: 1_000 }))
      .rejects.toThrow(/HTTP 403/)
  })

  it('times out and aborts slow targets', async () => {
    const hanging = trackHttp(await startHttpServer(() => { /* never respond */ }))
    const proxy = trackProxy(await startConnectProxy())
    await expect(proxyHttpRequest(proxy.url, `${hanging.url}/hang`, { method: 'GET', timeoutMs: 100 }))
      .rejects.toMatchObject({ code: 'TIMEOUT' })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('cancelled by test')), 50)
    try {
      await expect(proxyHttpRequest(proxy.url, `${hanging.url}/hang`, {
        method: 'GET', timeoutMs: 2_000, signal: controller.signal,
      })).rejects.toThrow('cancelled by test')
    } finally {
      clearTimeout(timer)
    }
  })
})

describe('openSocks5Socket error paths', () => {
  it('rejects invalid SOCKS5 greetings and methods', async () => {
    const badVersion = trackServer(await startTcpServer(socket => {
      socket.once('data', () => socket.write(Buffer.from([0x04, 0x00])))
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: badVersion.port, targetHost: 'example.test', targetPort: 80, timeoutMs: 1_000,
    })).rejects.toThrow('socks5 invalid greeting')

    const noMethod = trackServer(await startTcpServer(socket => {
      socket.once('data', () => socket.write(Buffer.from([0x05, 0xff])))
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: noMethod.port, targetHost: 'example.test', targetPort: 80, timeoutMs: 1_000,
    })).rejects.toThrow('socks5 no acceptable authentication method')

    const requiresAuth = trackServer(await startTcpServer(socket => {
      socket.once('data', () => socket.write(Buffer.from([0x05, 0x02])))
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: requiresAuth.port, targetHost: 'example.test', targetPort: 80, timeoutMs: 1_000,
    })).rejects.toThrow('socks5 proxy requires authentication')
  })

  it('rejects authentication failures and overlong credentials', async () => {
    const authFail = trackServer(await startTcpServer(socket => {
      let stage = 0
      socket.on('data', () => {
        if (stage === 0) { stage = 1; socket.write(Buffer.from([0x05, 0x02])) } else {
          stage = 2
          socket.write(Buffer.from([0x01, 0x01]))
        }
      })
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: authFail.port, targetHost: 'example.test', targetPort: 80,
      username: 'user', password: 'bad', timeoutMs: 1_000,
    })).rejects.toThrow('socks5 authentication failed')

    const tooLong = trackServer(await startTcpServer(socket => {
      socket.once('data', () => socket.write(Buffer.from([0x05, 0x02])))
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: tooLong.port, targetHost: 'example.test', targetPort: 80,
      username: 'u'.repeat(256), password: 'p', timeoutMs: 1_000,
    })).rejects.toThrow('socks5 credentials too long')
  })

  it('rejects failed connect replies, invalid target hosts, and closed connections', async () => {
    const connectFail = trackServer(await startTcpServer(socket => {
      let stage = 0
      socket.on('data', () => {
        if (stage === 0) { stage = 1; socket.write(Buffer.from([0x05, 0x00])) } else {
          stage = 2
          socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        }
      })
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: connectFail.port, targetHost: 'example.test', targetPort: 80, timeoutMs: 1_000,
    })).rejects.toThrow('socks5 connect failed with reply 5')

    const unknownAtyp = trackServer(await startTcpServer(socket => {
      let stage = 0
      socket.on('data', () => {
        if (stage === 0) { stage = 1; socket.write(Buffer.from([0x05, 0x00])) } else {
          stage = 2
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x09]))
        }
      })
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: unknownAtyp.port, targetHost: 'example.test', targetPort: 80, timeoutMs: 1_000,
    })).rejects.toThrow('socks5 unknown address type 9')

    const noAuth = trackServer(await startTcpServer(socket => {
      let stage = 0
      socket.on('data', () => {
        if (stage === 0) { stage = 1; socket.write(Buffer.from([0x05, 0x00])) }
      })
    }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: noAuth.port, targetHost: '', targetPort: 80, timeoutMs: 1_000,
    })).rejects.toThrow('socks5 target host invalid')

    const closes = trackServer(await startTcpServer(socket => { socket.end() }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: closes.port, targetHost: 'example.test', targetPort: 80, timeoutMs: 1_000,
    })).rejects.toThrow('socks5 connection closed')
  })

  it('times out silent SOCKS5 proxies and surfaces refused connections', async () => {
    const silent = trackServer(await startTcpServer(() => { /* never reply */ }))
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: silent.port, targetHost: 'example.test', targetPort: 80, timeoutMs: 100,
    })).rejects.toThrow(/socks5 timeout|closed/)

    const closedPort = await getFreeClosedPort()
    await expect(openSocks5Socket({
      socksHost: '127.0.0.1', socksPort: closedPort, targetHost: 'example.test', targetPort: 80, timeoutMs: 500,
    })).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('completes a SOCKS5 handshake with username/password and domain target', async () => {
    const target = trackHttp(await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('via-socks')
    }))
    const seen: { username?: string; password?: string; atyp?: number; host?: string; port?: number } = {}
    const socks = trackServer(await startTcpServer(socket => {
      let stage = 'greeting'
      let buffer = Buffer.alloc(0)
      const onData = (chunk: Buffer): void => {
        buffer = Buffer.concat([buffer, chunk])
        for (;;) {
          if (stage === 'greeting') {
            if (buffer.length < 2) return
            const count = buffer[1]!
            if (buffer.length < 2 + count) return
            buffer = buffer.subarray(2 + count)
            stage = 'auth'
            socket.write(Buffer.from([0x05, 0x02]))
          } else if (stage === 'auth') {
            if (buffer.length < 2) return
            const userLength = buffer[1]!
            if (buffer.length < 2 + userLength + 1) return
            const passLength = buffer[2 + userLength]!
            if (buffer.length < 2 + userLength + 1 + passLength) return
            seen.username = buffer.subarray(2, 2 + userLength).toString('utf8')
            seen.password = buffer.subarray(3 + userLength, 3 + userLength + passLength).toString('utf8')
            buffer = buffer.subarray(3 + userLength + passLength)
            stage = 'request'
            socket.write(Buffer.from([0x01, 0x00]))
          } else if (stage === 'request') {
            if (buffer.length < 4) return
            const atyp = buffer[3]!
            let end = 0
            let host = ''
            if (atyp === 0x01) {
              if (buffer.length < 10) return
              host = [...buffer.subarray(4, 8)].join('.')
              end = 8
            } else if (atyp === 0x03) {
              const length = buffer[4]!
              if (buffer.length < 5 + length + 2) return
              host = buffer.subarray(5, 5 + length).toString('utf8')
              end = 5 + length
            } else if (atyp === 0x04) {
              if (buffer.length < 4 + 16 + 2) return
              host = '::1'
              end = 20
            } else {
              socket.destroy()
              return
            }
            const port = buffer.readUInt16BE(end)
            const rest = buffer.subarray(end + 2)
            seen.atyp = atyp
            seen.host = host
            seen.port = port
            stage = 'done'
            socket.removeListener('data', onData)
            const connectHost = host === 'localhost' ? '127.0.0.1' : host
            const upstream = net.connect({ host: connectHost, port })
            track(upstream, socket => { socket.destroy() })
            upstream.once('connect', () => {
              socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
              if (rest.length > 0) upstream.write(rest)
              socket.pipe(upstream)
              upstream.pipe(socket)
            })
            upstream.once('error', () => socket.destroy())
            return
          } else {
            return
          }
        }
      }
      socket.on('data', onData)
    }))
    const socksSocket = await openSocks5Socket({
      socksHost: '127.0.0.1',
      socksPort: socks.port,
      targetHost: 'localhost',
      targetPort: target.port,
      username: 'alice',
      password: 'secret',
      timeoutMs: 2_000,
    })
    expect(socksSocket).toBeInstanceOf(net.Socket)
    expect(seen).toEqual({ username: 'alice', password: 'secret', atyp: 0x03, host: 'localhost', port: target.port })
    socksSocket.write(`GET /via-socks HTTP/1.1\r\nHost: localhost:${target.port}\r\nConnection: close\r\n\r\n`)
    const response = await readSocket(socksSocket)
    expect(response).toContain('200 OK')
    expect(response).toContain('via-socks')
    socksSocket.destroy()
  })
})
