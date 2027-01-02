import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EgressGateway, type GatewayOptions, type GatewayRoute } from '../src/gateway.ts'
import { EgressNotReadyError, type EgressSnapshot, type RequestLogEntry } from '../src/types.ts'
import {
  getFreeClosedPort,
  startConnectProxy,
  startHttpServer,
  type TestConnectProxy,
  type TestHttpServer,
} from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []

function track<T>(value: T, cleanup: (value: T) => Promise<void> | void): T {
  cleanups.push(() => cleanup(value))
  return value
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* ignore */ }
  }
})

function trackGateway(gateway: EgressGateway): EgressGateway {
  return track(gateway, value => value.close())
}

function trackHttp(server: TestHttpServer): TestHttpServer {
  return track(server, value => value.close())
}

function trackProxy(proxy: TestConnectProxy): TestConnectProxy {
  return track(proxy, value => value.close())
}

interface GatewayReply {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
  chunks: Buffer[]
}

function requestGateway(
  gateway: EgressGateway,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
): Promise<GatewayReply> {
  const body = options.body === undefined ? undefined : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body)
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: Number(new URL(gateway.url).port),
      path: options.path ?? '/forward',
      method: options.method ?? 'POST',
      headers: body ? { 'content-length': String(body.length), ...options.headers } : options.headers,
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.once('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          chunks,
        })
      })
      res.once('error', reject)
    })
    req.once('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

function directDecide(host = 'example.test'): GatewayOptions['decide'] {
  return () => ({ route: 'direct', reason: 'selected', host })
}

async function makeGateway(options: Partial<GatewayOptions> & Pick<GatewayOptions, 'decide'>): Promise<EgressGateway> {
  const gateway = new EgressGateway({
    snapshot: () => ({ mode: 'direct', phase: 'off' }),
    ...options,
  })
  await gateway.start()
  return trackGateway(gateway)
}

describe('EgressGateway lifecycle and authentication', () => {
  it('binds loopback, exposes token/endpoint, and closes idempotently', async () => {
    const gateway = new EgressGateway({ decide: directDecide(), snapshot: () => ({ mode: 'direct', phase: 'off' }) })
    expect(() => gateway.url).toThrow('gateway is not started')
    expect(() => gateway.endpoint).toThrow('gateway is not started')
    expect(gateway.token.length).toBeGreaterThan(20)
    await gateway.start()
    await gateway.start()
    expect(gateway.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(gateway.endpoint).toBe(`${gateway.url}/forward`)
    await gateway.close()
    await gateway.close()
    expect(() => gateway.url).toThrow('gateway is not started')
  })

  it('uses an explicit token when provided and rejects missing or wrong auth with JSON 401', async () => {
    const gateway = await makeGateway({ token: 'fixed-token', decide: directDecide() })
    expect(gateway.token).toBe('fixed-token')
    const missing = await requestGateway(gateway, { method: 'GET' })
    expect(missing.status).toBe(401)
    expect(missing.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(missing.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(missing.body)).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Missing or invalid gateway token.' },
    })
    const wrong = await requestGateway(gateway, { method: 'GET', headers: { authorization: 'Bearer wrong-token' } })
    expect(wrong.status).toBe(401)
    const malformed = await requestGateway(gateway, { method: 'GET', headers: { authorization: 'Basic abc' } })
    expect(malformed.status).toBe(401)
    const lower = await requestGateway(gateway, { method: 'GET', headers: { authorization: 'bearer fixed-token' } })
    expect(lower.status).toBe(400)
    expect(JSON.parse(lower.body).error.code).toBe('MISSING_TARGET')
  })

  it('rejects unknown routes and missing or invalid targets', async () => {
    const decide = vi.fn(directDecide())
    const gateway = await makeGateway({ token: 't', decide })
    const auth = { authorization: 'Bearer t' }
    const notFound = await requestGateway(gateway, { method: 'GET', path: '/other', headers: auth })
    expect(notFound.status).toBe(404)
    expect(JSON.parse(notFound.body).error.code).toBe('NOT_FOUND')

    const missingTarget = await requestGateway(gateway, { method: 'GET', headers: auth })
    expect(missingTarget.status).toBe(400)
    expect(JSON.parse(missingTarget.body)).toEqual({
      error: { code: 'MISSING_TARGET', message: 'x-zen-target header is required.' },
    })

    for (const target of ['not a url', 'ftp://example.test/file', 'file:///etc/passwd']) {
      const invalid = await requestGateway(gateway, { method: 'GET', headers: { ...auth, 'x-zen-target': target } })
      expect(invalid.status).toBe(400)
      expect(JSON.parse(invalid.body).error.code).toBe('INVALID_TARGET')
    }
    expect(decide).not.toHaveBeenCalled()
  })
})

describe('EgressGateway direct routing', () => {
  it('forwards a direct request and provider auth while stripping gateway headers', async () => {
    const seen: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }> = []
    const upstream = trackHttp(await startHttpServer((req, res, body) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: body.toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json', 'x-from-upstream': 'yes' })
      res.end(JSON.stringify({ received: true }))
    }))
    const gateway = await makeGateway({ token: 'secret', decide: directDecide('127.0.0.1') })
    const reply = await requestGateway(gateway, {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret',
        'x-zen-upstream-authorization': 'Bearer provider-token',
        'x-zen-target': `${upstream.url}/v1/chat?x=1`,
        'x-zen-provider': 'opencode-zen',
        'x-zen-model': 'model-a',
        'x-zen-session': 'session-1',
        'x-zen-extra': 'drop-me',
        'x-custom': 'keep-me',
        'content-type': 'application/json',
        'accept-encoding': 'gzip',
      },
      body: '{"prompt":"hi"}',
    })
    expect(reply.status).toBe(200)
    expect(reply.headers['x-from-upstream']).toBe('yes')
    expect(JSON.parse(reply.body)).toEqual({ received: true })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/chat?x=1', body: '{"prompt":"hi"}' })
    expect(seen[0]?.headers['x-custom']).toBe('keep-me')
    expect(seen[0]?.headers['content-type']).toBe('application/json')
    expect(seen[0]?.headers['accept-encoding']).toBe('identity')
    expect(seen[0]?.headers.authorization).toBe('Bearer provider-token')
    expect(seen[0]?.headers['x-zen-upstream-authorization']).toBeUndefined()
    expect(seen[0]?.headers['x-zen-target']).toBeUndefined()
    expect(seen[0]?.headers['x-zen-provider']).toBeUndefined()
    expect(seen[0]?.headers['x-zen-model']).toBeUndefined()
    expect(seen[0]?.headers['x-zen-session']).toBeUndefined()
    expect(seen[0]?.headers['x-zen-extra']).toBeUndefined()
  })

  it('supports a directFetch stub, custom response headers, GET, and request logging', async () => {
    const entries: RequestLogEntry[] = []
    const metas: Array<{ target: string; host: string; provider?: string; model?: string; sessionId?: string }> = []
    let captured: { url: string; init: RequestInit | undefined } | undefined
    const stub: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(input), init }
      return new Response('stubbed-response', {
        status: 201,
        headers: {
          'content-type': 'text/plain',
          'x-stub': 'present',
          connection: 'close',
          'content-encoding': 'identity',
        },
      })
    })
    const snapshot: EgressSnapshot = { mode: 'direct', phase: 'off', exitIp: '203.0.113.9' }
    const gateway = await makeGateway({
      token: 't',
      decide: directDecide('example.test'),
      snapshot: () => snapshot,
      directFetch: stub,
      onRequest: (entry, meta) => { entries.push(entry); metas.push(meta) },
    })
    const reply = await requestGateway(gateway, {
      method: 'GET',
      headers: {
        authorization: 'Bearer t',
        'x-zen-target': 'https://example.test/foo?bar=1',
        'x-zen-provider': 'opencode-zen',
        'x-zen-model': 'free-model',
        'x-zen-session': 's1',
        'x-normal': 'value',
      },
    })
    expect(reply.status).toBe(201)
    expect(reply.body).toBe('stubbed-response')
    expect(reply.headers['x-stub']).toBe('present')
    expect(reply.headers['x-from-stub']).toBeUndefined()
    expect(captured?.url).toBe('https://example.test/foo?bar=1')
    expect(captured?.init?.method).toBe('GET')
    expect(captured?.init?.redirect).toBe('manual')
    expect(captured?.init?.body).toBeUndefined()
    const headers = captured?.init?.headers as Headers
    expect(headers.get('x-normal')).toBe('value')
    expect(headers.get('accept-encoding')).toBe('identity')
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('x-zen-target')).toBeNull()
    expect(headers.get('x-zen-provider')).toBeNull()
    expect(headers.get('x-zen-model')).toBeNull()
    expect(headers.get('x-zen-session')).toBeNull()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      host: 'example.test', route: 'direct', reason: 'selected', status: 201,
      provider: 'opencode-zen', model: 'free-model', ip: '203.0.113.9',
    })
    expect(entries[0]?.durationMs).toBeGreaterThanOrEqual(0)
    expect(metas[0]).toMatchObject({ host: 'example.test', provider: 'opencode-zen', model: 'free-model', sessionId: 's1' })
  })

  it('streams an upstream response through the gateway and logs the session id', async () => {
    const upstream = trackHttp(await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n')
      setTimeout(() => {
        res.write('data: second\n\n')
        res.end()
      }, 30)
    }))
    const metas: Array<{ sessionId?: string; provider?: string }> = []
    const gateway = await makeGateway({
      token: 't',
      decide: directDecide('127.0.0.1'),
      onRequest: (_entry, meta) => { metas.push(meta) },
    })
    const reply = await requestGateway(gateway, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        'x-zen-target': `${upstream.url}/stream`,
        'x-zen-provider': 'opencode-zen',
        'x-zen-session': 'session-stream-1',
      },
      body: 'request-body',
    })
    expect(reply.status).toBe(200)
    expect(reply.headers['content-type']).toBe('text/event-stream')
    expect(reply.body).toBe('data: first\n\ndata: second\n\n')
    expect(metas[0]).toMatchObject({ provider: 'opencode-zen', sessionId: 'session-stream-1' })
  })

  it('rejects oversized request bodies with 413', async () => {
    const decide = vi.fn(directDecide())
    const directFetch = vi.fn()
    const gateway = await makeGateway({ token: 't', decide, directFetch: directFetch as unknown as typeof fetch, maxBodyBytes: 8 })
    const reply = await requestGateway(gateway, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'x-zen-target': 'https://example.test/upload' },
      body: '123456789',
    })
    expect(reply.status).toBe(413)
    expect(JSON.parse(reply.body).error.code).toBe('BODY_TOO_LARGE')
    expect(decide).toHaveBeenCalledTimes(1)
    expect(directFetch).not.toHaveBeenCalled()
  })

  it('maps upstream failures to 502 and forward timeouts to 504', async () => {
    const entries: RequestLogEntry[] = []
    const failing = await makeGateway({
      token: 't',
      decide: directDecide(),
      directFetch: (async () => { throw new Error('upstream exploded') }) as unknown as typeof fetch,
      onRequest: entry => { entries.push(entry) },
    })
    const failed = await requestGateway(failing, {
      method: 'GET',
      headers: { authorization: 'Bearer t', 'x-zen-target': 'https://example.test/fail' },
    })
    expect(failed.status).toBe(502)
    expect(JSON.parse(failed.body)).toEqual({
      error: { code: 'UPSTREAM_FAILED', message: 'upstream exploded' },
    })
    expect(entries[0]).toMatchObject({ status: 502, route: 'direct', reason: 'selected' })

    const hangingFetch: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) return reject(signal.reason)
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const slow = await makeGateway({
      token: 't',
      decide: directDecide(),
      directFetch: hangingFetch,
      forwardTimeoutMs: 50,
    })
    const timedOut = await requestGateway(slow, {
      method: 'GET',
      headers: { authorization: 'Bearer t', 'x-zen-target': 'https://example.test/slow' },
    })
    expect(timedOut.status).toBe(504)
    expect(JSON.parse(timedOut.body).error.code).toBe('GATEWAY_TIMEOUT')
  })
})

describe('EgressGateway fail-closed behavior', () => {
  it('returns 503 JSON when decide returns a notReady route', async () => {
    const snapshot: EgressSnapshot = { mode: 'warp', phase: 'starting', step: 'start', retryable: false }
    const entries: RequestLogEntry[] = []
    const metas: Array<{ sessionId?: string }> = []
    const gateway = await makeGateway({
      token: 't',
      snapshot: () => snapshot,
      decide: () => ({
        route: 'warp',
        reason: 'not-ready',
        host: 'opencode.ai',
        notReady: new EgressNotReadyError(snapshot),
      }),
      onRequest: (entry, meta) => { entries.push(entry); metas.push(meta) },
    })
    const reply = await requestGateway(gateway, {
      method: 'GET',
      headers: {
        authorization: 'Bearer t',
        'x-zen-target': 'https://opencode.ai/zen/v1',
        'x-zen-session': 'session-not-ready',
      },
    })
    expect(metas[0]?.sessionId).toBe('session-not-ready')
    expect(reply.status).toBe(503)
    expect(reply.headers['content-type']).toBe('application/json; charset=utf-8')
    const parsed = JSON.parse(reply.body) as { error: Record<string, unknown> }
    expect(parsed.error).toMatchObject({
      code: 'EGRESS_NOT_READY',
      mode: 'warp',
      phase: 'starting',
      retryable: false,
    })
    expect(parsed.error.message).toContain('WARP is not ready: start')
    expect(entries[0]).toMatchObject({ status: 503, host: 'opencode.ai', route: 'warp', reason: 'not-ready' })
  })

  it('returns 503 JSON when decide throws EgressNotReadyError', async () => {
    const snapshot: EgressSnapshot = { mode: 'tor', phase: 'failed', step: 'start', error: 'Tor failed', retryable: true }
    const entries: RequestLogEntry[] = []
    const gateway = await makeGateway({
      token: 't',
      snapshot: () => snapshot,
      decide: () => { throw new EgressNotReadyError(snapshot) },
      onRequest: entry => { entries.push(entry) },
    })
    const reply = await requestGateway(gateway, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'x-zen-target': 'https://opencode.ai/zen/v1' },
      body: '{}',
    })
    expect(reply.status).toBe(503)
    expect(JSON.parse(reply.body).error).toMatchObject({
      code: 'EGRESS_NOT_READY', mode: 'tor', phase: 'failed', retryable: true,
      message: 'Tor is not ready: start: Tor failed. Open Network settings or switch to Direct.',
    })
    expect(entries[0]).toMatchObject({ status: 503, host: 'opencode.ai', route: 'tor', reason: 'not-ready' })
  })

  it('maps unexpected decision errors to 500', async () => {
    const gateway = await makeGateway({
      token: 't',
      decide: () => { throw new Error('bad decision') },
    })
    const reply = await requestGateway(gateway, {
      method: 'GET',
      headers: { authorization: 'Bearer t', 'x-zen-target': 'https://example.test/' },
    })
    expect(reply.status).toBe(500)
    expect(JSON.parse(reply.body)).toEqual({
      error: { code: 'ROUTE_FAILED', message: 'bad decision' },
    })
  })
})

describe('EgressGateway proxy routing', () => {
  it('forwards through a local CONNECT proxy to a local HTTP upstream', async () => {
    const records: Array<{ headers: http.IncomingHttpHeaders; body: string; url?: string }> = []
    const target = trackHttp(await startHttpServer((req, res, body) => {
      records.push({ headers: req.headers, body: body.toString('utf8'), url: req.url })
      res.writeHead(202, { 'content-type': 'text/plain', 'x-proxied': 'yes' })
      res.end('through-proxy')
    }))
    const proxy = trackProxy(await startConnectProxy())
    const snapshot: EgressSnapshot = {
      mode: 'warp', phase: 'ready', exitIp: '198.51.100.4',
      warp: { httpUrl: proxy.url },
    }
    const entries: RequestLogEntry[] = []
    const gateway = await makeGateway({
      token: 't',
      snapshot: () => snapshot,
      decide: (targetUrl): GatewayRoute => ({
        route: 'warp', reason: 'selected', host: new URL(targetUrl).hostname, proxyUrl: proxy.url,
      }),
      onRequest: entry => { entries.push(entry) },
    })
    const reply = await requestGateway(gateway, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        'x-zen-target': `${target.url}/proxied?q=1`,
        'x-zen-provider': 'opencode-zen',
        'x-zen-session': 'warp-session',
        'x-custom': 'keep',
      },
      body: '{"a":1}',
    })
    expect(reply.status).toBe(202)
    expect(reply.headers['x-proxied']).toBe('yes')
    expect(reply.body).toBe('through-proxy')
    expect(proxy.seen[0]).toContain(`CONNECT 127.0.0.1:${target.port} HTTP/1.1`)
    expect(proxy.seen[0]).not.toContain('X-Zen-Session:')
    expect(records[0]?.url).toBe('/proxied?q=1')
    expect(records[0]?.body).toBe('{"a":1}')
    expect(records[0]?.headers['x-custom']).toBe('keep')
    expect(records[0]?.headers['accept-encoding']).toBe('identity')
    expect(records[0]?.headers.authorization).toBeUndefined()
    expect(records[0]?.headers['x-zen-target']).toBeUndefined()
    expect(records[0]?.headers['x-zen-provider']).toBeUndefined()
    expect(entries[0]).toMatchObject({ status: 202, route: 'warp', reason: 'selected', ip: '198.51.100.4' })
  })

  it('passes the normalized session tag to the Tor bridge CONNECT request', async () => {
    const target = trackHttp(await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('tor-ok')
    }))
    const proxy = trackProxy(await startConnectProxy())
    const snapshot: EgressSnapshot = {
      mode: 'tor', phase: 'ready', exitIp: '198.51.100.5',
      tor: { httpUrl: proxy.url, socksUrl: 'socks5://127.0.0.1:9050' },
    }
    const gateway = await makeGateway({
      token: 't',
      snapshot: () => snapshot,
      decide: () => ({
        route: 'tor', reason: 'selected', host: '127.0.0.1', proxyUrl: proxy.url,
      }),
    })
    const reply = await requestGateway(gateway, {
      method: 'GET',
      headers: {
        authorization: 'Bearer t',
        'x-zen-target': `${target.url}/tor`,
        'x-zen-provider': 'opencode-zen',
        'x-zen-session': 'session tag/one',
      },
    })
    expect(reply.status).toBe(200)
    expect(reply.body).toBe('tor-ok')
    expect(proxy.seen[0]).toContain(`CONNECT 127.0.0.1:${target.port} HTTP/1.1`)
    expect(proxy.seen[0]).toContain('X-Zen-Session: sessiontagone')
  })

  it('maps proxy failures to 502', async () => {
    const closedPort = await getFreeClosedPort()
    const snapshot: EgressSnapshot = { mode: 'warp', phase: 'ready', warp: { httpUrl: `http://127.0.0.1:${closedPort}` } }
    const entries: RequestLogEntry[] = []
    const gateway = await makeGateway({
      token: 't',
      snapshot: () => snapshot,
      decide: () => ({ route: 'warp', reason: 'selected', host: 'example.test', proxyUrl: snapshot.warp!.httpUrl }),
      onRequest: entry => entries.push(entry),
    })
    const reply = await requestGateway(gateway, {
      method: 'GET',
      headers: { authorization: 'Bearer t', 'x-zen-target': 'https://example.test/' },
    })
    expect(reply.status).toBe(502)
    expect(JSON.parse(reply.body).error.code).toBe('UPSTREAM_FAILED')
    expect(entries[0]).toMatchObject({ status: 502, route: 'warp', reason: 'selected' })
  })
})
