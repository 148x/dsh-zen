import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  proxyHttpRequest: vi.fn(),
}))

vi.mock('../src/transport.ts', () => ({
  proxyHttpRequest: mocks.proxyHttpRequest,
}))

import {
  CLOUDFLARE_TRACE_URL,
  TOR_CHECK_URL,
  classifyWrongRoute,
  parseTrace,
  probeDirectTrace,
  probeTorExit,
  probeWarpTrace,
  type DirectRouteTrace,
} from '../src/verify.ts'

function fakeResponse(statusCode: number, body = ''): IncomingMessage {
  const stream = Readable.from(body.length > 0 ? [Buffer.from(body)] : []) as Readable & { statusCode?: number }
  stream.statusCode = statusCode
  return stream as unknown as IncomingMessage
}

beforeEach(() => {
  mocks.proxyHttpRequest.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('parseTrace', () => {
  it('extracts ip and warp fields from Cloudflare trace text', () => {
    const trace = [
      'fl=123f45',
      'h=www.cloudflare.com',
      'ip=203.0.113.7',
      'ts=1700000000.123',
      'warp=on',
      'gateway=off',
    ].join('\n')
    expect(parseTrace(trace)).toEqual({ ip: '203.0.113.7', warp: 'on' })
  })

  it('handles CRLF, whitespace, plus state, and duplicate lines', () => {
    expect(parseTrace('ip=198.51.100.1\r\nwarp=plus\r\n')).toEqual({ ip: '198.51.100.1', warp: 'plus' })
    expect(parseTrace('ip=198.51.100.1 \nwarp= off \nip=198.51.100.2\n')).toEqual({
      ip: '198.51.100.2', warp: 'off',
    })
  })

  it('returns partial and empty objects when fields are missing or blank', () => {
    expect(parseTrace('ip=203.0.113.1\n')).toEqual({ ip: '203.0.113.1' })
    expect(parseTrace('warp=on\n')).toEqual({ warp: 'on' })
    expect(parseTrace('')).toEqual({})
    expect(parseTrace('ip=\nwarp=\n')).toEqual({})
    expect(parseTrace('notip=1\nwarped=on\n')).toEqual({})
  })
})

describe('classifyWrongRoute', () => {
  const direct = (value: Partial<DirectRouteTrace>): DirectRouteTrace => ({ ok: true, ...value })

  it('ignores failed direct probes', () => {
    expect(classifyWrongRoute('203.0.113.1', { ok: false, error: 'down' })).toBeUndefined()
    expect(classifyWrongRoute('203.0.113.1', { ok: false, ip: '203.0.113.1', warp: 'on' })).toBeUndefined()
  })

  it('detects another system WARP/VPN client', () => {
    for (const warp of ['on', 'plus']) {
      const problem = classifyWrongRoute('203.0.113.1', direct({ ip: '203.0.113.1', warp }))
      expect(problem).toMatchObject({
        kind: 'warp-app', expectedIp: '203.0.113.1', observedIp: '203.0.113.1', warp,
      })
      expect(problem?.message).toContain(`warp=${warp}`)
      expect(problem?.message).toContain('Another system WARP/VPN client')
    }
  })

  it('detects a shared direct/tunnel exit IP when direct is not WARP', () => {
    const problem = classifyWrongRoute('203.0.113.1', direct({ ip: '203.0.113.1', warp: 'off' }))
    expect(problem).toMatchObject({ kind: 'same-exit', expectedIp: '203.0.113.1', observedIp: '203.0.113.1' })
    expect(problem?.message).toContain('equals the direct exit')
  })

  it('accepts distinct exits and missing direct IP', () => {
    expect(classifyWrongRoute('203.0.113.1', direct({ ip: '203.0.113.2', warp: 'off' }))).toBeUndefined()
    expect(classifyWrongRoute('203.0.113.1', direct({}))).toBeUndefined()
  })
})

describe('probeWarpTrace', () => {
  it('returns the verified exit for warp=on and warp=plus', async () => {
    for (const warp of ['on', 'plus']) {
      mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, `ip=198.51.100.23\nwarp=${warp}\n`))
      const result = await probeWarpTrace('http://127.0.0.1:40000', 3_000)
      expect(result).toEqual({ ok: true, ip: '198.51.100.23', warp })
    }
    expect(mocks.proxyHttpRequest).toHaveBeenCalledWith('http://127.0.0.1:40000', CLOUDFLARE_TRACE_URL, {
      method: 'GET',
      headers: { accept: 'text/plain', 'cache-control': 'no-cache' },
      timeoutMs: 3_000,
    })
  })

  it('passes an abort signal through', async () => {
    const controller = new AbortController()
    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, 'ip=203.0.113.9\nwarp=on\n'))
    await probeWarpTrace('http://127.0.0.1:40000', 500, controller.signal)
    expect(mocks.proxyHttpRequest).toHaveBeenCalledWith(
      'http://127.0.0.1:40000',
      CLOUDFLARE_TRACE_URL,
      expect.objectContaining({ timeoutMs: 500, signal: controller.signal }),
    )
  })

  it('reports non-200 responses and resumes the stream', async () => {
    const response = fakeResponse(407)
    const resume = vi.spyOn(response, 'resume')
    mocks.proxyHttpRequest.mockResolvedValueOnce(response)
    expect(await probeWarpTrace('http://127.0.0.1:40000')).toEqual({ ok: false, error: 'trace returned HTTP 407' })
    expect(resume).toHaveBeenCalled()
  })

  it('rejects traces without warp or exit IP', async () => {
    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, 'ip=198.51.100.4\nwarp=off\n'))
    expect(await probeWarpTrace('http://127.0.0.1:40000')).toEqual({
      ok: false,
      error: 'Tunnel is up but Cloudflare reports warp=off',
      ip: '198.51.100.4',
      warp: 'off',
    })
    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, 'ip=198.51.100.4\n'))
    expect(await probeWarpTrace('http://127.0.0.1:40000')).toEqual({
      ok: false,
      error: 'Tunnel is up but Cloudflare reports warp=unknown',
      ip: '198.51.100.4',
    })
    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, 'warp=on\n'))
    expect(await probeWarpTrace('http://127.0.0.1:40000')).toEqual({
      ok: false,
      error: 'Tunnel trace did not report an exit IP',
      warp: 'on',
    })
  })

  it('wraps transport failures', async () => {
    mocks.proxyHttpRequest.mockRejectedValueOnce(new Error('connect refused'))
    expect(await probeWarpTrace('http://127.0.0.1:40000')).toEqual({
      ok: false,
      error: 'trace probe failed: connect refused',
    })
    mocks.proxyHttpRequest.mockRejectedValueOnce('string failure')
    expect(await probeWarpTrace('http://127.0.0.1:40000')).toEqual({
      ok: false,
      error: 'trace probe failed: string failure',
    })
  })
})

describe('probeTorExit', () => {
  it('accepts a verified Tor check response', async () => {
    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, JSON.stringify({ IsTor: true, IP: '203.0.113.44' })))
    expect(await probeTorExit('http://127.0.0.1:40100', 4_000)).toEqual({ ok: true, ip: '203.0.113.44' })
    expect(mocks.proxyHttpRequest).toHaveBeenCalledTimes(1)
    expect(mocks.proxyHttpRequest).toHaveBeenCalledWith('http://127.0.0.1:40100', TOR_CHECK_URL, {
      method: 'GET',
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      timeoutMs: 4_000,
    })
  })

  it('forwards the session tag to both Tor check and trace probes', async () => {
    mocks.proxyHttpRequest
      .mockResolvedValueOnce(fakeResponse(503))
      .mockResolvedValueOnce(fakeResponse(200, 'ip=198.51.100.71\n'))
    expect(await probeTorExit('http://127.0.0.1:40100', 3_000, undefined, 'card-7')).toEqual({
      ok: true, ip: '198.51.100.71',
    })
    expect(mocks.proxyHttpRequest.mock.calls[0]?.[2]).toMatchObject({ sessionTag: 'card-7' })
    expect(mocks.proxyHttpRequest.mock.calls[1]?.[2]).toMatchObject({ sessionTag: 'card-7' })
  })

  it('rejects Tor check responses that are not verified or invalid JSON', async () => {
    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, JSON.stringify({ IsTor: false, IP: '203.0.113.44' })))
    const notTor = await probeTorExit('http://127.0.0.1:40100')
    expect(notTor.ok).toBe(false)
    expect(notTor.ok ? '' : notTor.error).toContain('Tor probe did not verify IsTor:')
    expect(mocks.proxyHttpRequest).toHaveBeenCalledTimes(1)

    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, JSON.stringify({ IsTor: true })))
    const noIp = await probeTorExit('http://127.0.0.1:40100')
    expect(noIp.ok).toBe(false)
    expect(noIp.ok ? '' : noIp.error).toContain('Tor probe did not verify IsTor:')

    mocks.proxyHttpRequest.mockResolvedValueOnce(fakeResponse(200, 'not json'))
    const invalid = await probeTorExit('http://127.0.0.1:40100')
    expect(invalid).toEqual({ ok: false, error: 'Tor probe returned invalid JSON: not json' })
    expect(mocks.proxyHttpRequest).toHaveBeenCalledTimes(3)
  })

  it('falls back to the Cloudflare trace when the Tor check is non-200', async () => {
    mocks.proxyHttpRequest
      .mockResolvedValueOnce(fakeResponse(503))
      .mockResolvedValueOnce(fakeResponse(200, 'ip=198.51.100.77\nwarp=off\n'))
    expect(await probeTorExit('http://127.0.0.1:40100', 2_000)).toEqual({ ok: true, ip: '198.51.100.77' })
    expect(mocks.proxyHttpRequest).toHaveBeenCalledTimes(2)
    expect(mocks.proxyHttpRequest.mock.calls[1]?.[1]).toBe(CLOUDFLARE_TRACE_URL)
    expect(mocks.proxyHttpRequest.mock.calls[1]?.[2]).toMatchObject({
      method: 'GET', headers: { accept: 'text/plain', 'cache-control': 'no-cache' }, timeoutMs: 2_000,
    })
  })

  it('falls back to the trace when the Tor check request throws', async () => {
    mocks.proxyHttpRequest
      .mockRejectedValueOnce(new Error('blocked'))
      .mockResolvedValueOnce(fakeResponse(200, 'ip=198.51.100.88\n'))
    expect(await probeTorExit('http://127.0.0.1:40100')).toEqual({ ok: true, ip: '198.51.100.88' })
  })

  it('reports trace fallback failures', async () => {
    mocks.proxyHttpRequest
      .mockResolvedValueOnce(fakeResponse(500))
      .mockResolvedValueOnce(fakeResponse(502))
    expect(await probeTorExit('http://127.0.0.1:40100')).toEqual({
      ok: false, error: 'Tor trace returned HTTP 502',
    })

    mocks.proxyHttpRequest
      .mockResolvedValueOnce(fakeResponse(500))
      .mockResolvedValueOnce(fakeResponse(200, 'warp=on\n'))
    expect(await probeTorExit('http://127.0.0.1:40100')).toEqual({
      ok: false, error: 'Tor trace did not report an exit IP',
    })

    mocks.proxyHttpRequest
      .mockResolvedValueOnce(fakeResponse(500))
      .mockRejectedValueOnce(new Error('network down'))
    expect(await probeTorExit('http://127.0.0.1:40100')).toEqual({
      ok: false, error: 'Tor trace failed: network down',
    })
  })
})

describe('probeDirectTrace', () => {
  it('fetches the direct Cloudflare trace and parses it', async () => {
    const fetchMock = vi.fn(async () => new Response('ip=203.0.113.90\nwarp=off\n', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await probeDirectTrace(1_500)).toEqual({ ok: true, ip: '203.0.113.90', warp: 'off' })
    expect(fetchMock).toHaveBeenCalledWith(CLOUDFLARE_TRACE_URL, expect.objectContaining({
      redirect: 'follow',
      headers: { 'cache-control': 'no-cache' },
      signal: expect.any(AbortSignal),
    }))
  })

  it('reports non-ok HTTP statuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })))
    expect(await probeDirectTrace()).toEqual({ ok: false, error: 'direct trace returned HTTP 503' })
  })

  it('wraps fetch errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    expect(await probeDirectTrace()).toEqual({ ok: false, error: 'direct trace failed: offline' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw 'string failure' }))
    expect(await probeDirectTrace()).toEqual({ ok: false, error: 'direct trace failed: string failure' })
  })
})
