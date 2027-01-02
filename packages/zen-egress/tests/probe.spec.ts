import { describe, expect, it } from 'vitest'
import {
  MAX_COMPLETION_TOKENS,
  OPENCODE_PROJECT_ID,
  OPENCODE_USER_AGENT,
  POOL_PROBE_MODEL,
  PROMPT_ENV,
  classifyPoolProbeResponse,
  mintProbeSessionId,
  parsePoolRetryHints,
  poolProbeBody,
  poolProbeHeaders,
} from '../src/probe.ts'

describe('pool probe shaping', () => {
  it('mints an OpenCode-shaped session id with a fresh tail', () => {
    const now = 1_700_000_000_000
    const first = mintProbeSessionId(now)
    const second = mintProbeSessionId(now)
    expect(first).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(second).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(first.slice(0, 16)).toBe(second.slice(0, 16))
    expect(first).not.toBe(second)
  })

  it('builds the exact free-pool request body and key order', () => {
    const body = JSON.parse(poolProbeBody()) as Record<string, unknown> & {
      messages: Array<{ role: string; content: string }>
    }
    expect(Object.keys(body)).toEqual([
      'model', 'messages', 'stream', 'stream_options',
      'max_completion_tokens', 'reasoning_effort',
    ])
    expect(body.model).toBe(POOL_PROBE_MODEL)
    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
    expect(body.max_completion_tokens).toBe(MAX_COMPLETION_TOKENS)
    expect(body.max_completion_tokens).toBe(32_000)
    expect(body.reasoning_effort).toBe('max')
    expect(body.messages[0]?.role).toBe('system')
    expect(body.messages[0]?.content).toContain(PROMPT_ENV)
    expect(body.messages[0]?.content).toContain('Working directory:')
    expect(body.messages[1]).toEqual({ role: 'user', content: 'ping' })
  })

  it('builds gateway, provider, identity, and optional session headers', () => {
    const sessionId = 'ses_0123456789abABCDEFGHIJKLMN'
    const headers = poolProbeHeaders({
      gatewayToken: 'gw',
      accessToken: 'oauth',
      orgId: 'org_123',
      sessionId,
      gatewaySessionTag: 'card-1',
    })
    expect(headers.authorization).toBe('Bearer gw')
    expect(headers['x-zen-upstream-authorization']).toBe('Bearer oauth')
    expect(headers['x-zen-target']).toBe('https://opencode.ai/inference/openai/v1/chat/completions')
    expect(headers['x-zen-provider']).toBe('opencode-zen')
    expect(headers['x-zen-model']).toBe(POOL_PROBE_MODEL)
    expect(headers['x-zen-session']).toBe('card-1')
    expect(headers['content-type']).toBe('application/json')
    expect(headers.accept).toBe('text/event-stream')
    expect(headers['user-agent']).toBe(OPENCODE_USER_AGENT)
    expect(headers['x-opencode-client']).toBe('cli')
    expect(headers['x-opencode-project']).toBe(OPENCODE_PROJECT_ID)
    expect(headers['x-opencode-org-id']).toBe('org_123')
    expect(headers['x-opencode-session']).toBe(sessionId)
    expect(headers['x-opencode-session-id']).toBe(sessionId)
    expect(headers['x-session-affinity']).toBe(sessionId)
    expect(headers['x-session-id']).toBe(sessionId)

    const withoutTag = poolProbeHeaders({
      gatewayToken: 'gw', accessToken: 'oauth', orgId: 'org_123', sessionId,
    })
    expect(withoutTag['x-zen-session']).toBeUndefined()
  })
})

describe('pool retry hint parsing', () => {
  it('prefers retry-after-ms and converts retry-after seconds or dates', () => {
    const observedAt = 1_700_000_000_000
    expect(parsePoolRetryHints(new Headers({ 'retry-after-ms': '4459000', 'retry-after': '9' }), '', observedAt)).toEqual({
      retryAfterMs: 4_459_000,
      resetAt: observedAt + 4_459_000,
    })
    expect(parsePoolRetryHints(new Headers({ 'retry-after': '120' }), '', observedAt)).toEqual({
      retryAfterMs: 120_000,
      resetAt: observedAt + 120_000,
    })
    const date = new Date(observedAt + 90_000).toUTCString()
    expect(parsePoolRetryHints(new Headers({ 'retry-after': date }), '', observedAt)).toEqual({
      retryAfterMs: 90_000,
      resetAt: observedAt + 90_000,
    })
  })

  it('reads reset and retry fields from JSON and SSE error bodies', () => {
    const observedAt = 1_700_000_000_000
    expect(parsePoolRetryHints(new Headers(), JSON.stringify({
      error: { type: 'FreeUsageLimitError', retryAfterMs: 4_459_000, resetAt: observedAt + 4_459_000 },
    }), observedAt)).toEqual({ retryAfterMs: 4_459_000, resetAt: observedAt + 4_459_000 })
    expect(parsePoolRetryHints(new Headers(), 'data: {"error":{"retry_after":"1h 15m"}}\n\n', observedAt)).toEqual({
      retryAfterMs: 4_500_000,
      resetAt: observedAt + 4_500_000,
    })
    expect(parsePoolRetryHints(new Headers(), JSON.stringify({
      error: { reset_at: new Date(observedAt + 60_000).toISOString() },
    }), observedAt)).toEqual({ retryAfterMs: 60_000, resetAt: observedAt + 60_000 })
  })

  it('reads duration phrases and ignores missing or past hints', () => {
    const observedAt = 1_700_000_000_000
    expect(parsePoolRetryHints(new Headers(), 'Free pool limit. Resets in 1h 15m.', observedAt)).toEqual({
      retryAfterMs: 4_500_000,
      resetAt: observedAt + 4_500_000,
    })
    expect(parsePoolRetryHints(new Headers(), 'try again in 45 seconds', observedAt)).toEqual({
      retryAfterMs: 45_000,
      resetAt: observedAt + 45_000,
    })
    expect(parsePoolRetryHints(new Headers(), 'no hint here', observedAt)).toEqual({})
    expect(parsePoolRetryHints(new Headers({ 'retry-after': '0' }), '', observedAt)).toEqual({})
    expect(parsePoolRetryHints(new Headers({ 'retry-after': new Date(observedAt - 1_000).toUTCString() }), '', observedAt)).toEqual({})
  })
})

describe('pool probe classification', () => {
  it('classifies a usable streaming response as pass', () => {
    expect(classifyPoolProbeResponse(200, 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')).toBe('pass')
  })

  it('classifies free usage limits separately from generic rate limits', () => {
    expect(classifyPoolProbeResponse(429, '{"error":{"type":"FreeUsageLimitError","message":"free limit"}}')).toBe('limited')
    expect(classifyPoolProbeResponse(200, 'data: {"error":{"type":"FreeUsageLimitError"}}\n\n')).toBe('limited')
    expect(classifyPoolProbeResponse(403, '{"error":{"type":"FreeUsageLimitError"}}')).toBe('limited')
    expect(classifyPoolProbeResponse(429, '{"error":{"type":"RateLimitError","message":"too many requests"}}')).toBe('rate-limit')
  })

  it('classifies prompt shape-gate failures without burning the exit', () => {
    expect(classifyPoolProbeResponse(429, '{"error":{"message":"missing prompt env: <env> Working directory:"}}')).toBe('shape')
    expect(classifyPoolProbeResponse(429, '{"error":{"message":"missing prompt"}}')).toBe('shape')
    expect(classifyPoolProbeResponse(400, '{"error":{"message":"invalid request"}}')).toBe('shape')
    expect(classifyPoolProbeResponse(422, '{"error":{"message":"unprocessable"}}')).toBe('shape')
    expect(classifyPoolProbeResponse(200, '{"error":{"message":"Working directory missing"}}')).toBe('shape')
  })

  it('classifies auth, upstream errors, and other statuses', () => {
    expect(classifyPoolProbeResponse(401, 'unauthorized')).toBe('auth')
    expect(classifyPoolProbeResponse(403, 'forbidden')).toBe('auth')
    expect(classifyPoolProbeResponse(200, '{"error":{"message":"invalid token"}}')).toBe('auth')
    expect(classifyPoolProbeResponse(200, '{"error":{"message":"upstream error"}}')).toBe('error')
    expect(classifyPoolProbeResponse(404, 'missing')).toBe('error')
    expect(classifyPoolProbeResponse(500, 'server error')).toBe('error')
    expect(classifyPoolProbeResponse(503, 'unavailable')).toBe('error')
    expect(classifyPoolProbeResponse(418, 'teapot')).toBe('error')
  })
})
