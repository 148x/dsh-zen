import { describe, expect, it } from 'vitest'
import {
  FREE_LIMIT_IGNORED_PATTERN,
  FREE_LIMIT_PATTERN,
  detectFreeUsageLimit,
  shouldHandleLimit,
  type LimitDetection,
} from '../src/detect.ts'

describe('detectFreeUsageLimit', () => {
  it('exports the expected matcher patterns', () => {
    expect(FREE_LIMIT_PATTERN.test('{"error":{"type":"FreeUsageLimitError"}}')).toBe(true)
    expect(FREE_LIMIT_IGNORED_PATTERN.test('BudgetLimit')).toBe(true)
    expect(FREE_LIMIT_IGNORED_PATTERN.test('GoUsageLimitError')).toBe(true)
  })

  it('triggers on opencode.ai and subdomains for 429/403 with FreeUsageLimitError', () => {
    for (const url of [
      'https://opencode.ai/zen/v1/chat/completions',
      'https://api.opencode.ai/zen/v1/messages',
      'https://x.y.opencode.ai/',
      'https://OPENCODE.AI/zen/v1/chat/completions',
    ]) {
      for (const status of [429, 403]) {
        expect(detectFreeUsageLimit({ url, status }, 'FreeUsageLimitError: limit reached'))
          .toEqual({ limit: true, reason: 'free-usage-limit' })
      }
    }
  })

  it('rejects non-opencode hosts, even with matching status and body', () => {
    for (const url of [
      'https://example.com/zen/v1',
      'https://notopencode.ai/zen/v1',
      'https://opencode.ai.evil.test/zen/v1',
      'https://api.kilo.ai/',
    ]) {
      expect(detectFreeUsageLimit({ url, status: 429 }, 'FreeUsageLimitError'))
        .toEqual({ limit: false, reason: 'non-opencode-host' })
    }
  })

  it('rejects invalid URLs', () => {
    expect(detectFreeUsageLimit({ url: 'not a url', status: 429 }, 'FreeUsageLimitError'))
      .toEqual({ limit: false, reason: 'invalid-url' })
  })

  it('rejects statuses other than 429 and 403', () => {
    for (const status of [400, 401, 402, 404, 500, 502]) {
      expect(detectFreeUsageLimit({ url: 'https://opencode.ai/zen/v1', status }, 'FreeUsageLimitError'))
        .toEqual({ limit: false, reason: 'status' })
    }
  })

  it('ignores unrelated quota errors and arbitrary bodies', () => {
    const url = 'https://opencode.ai/zen/v1'
    expect(detectFreeUsageLimit({ url, status: 429 }, '{"error":"BudgetLimit"}'))
      .toEqual({ limit: false, reason: 'ignored-quota-kind' })
    expect(detectFreeUsageLimit({ url, status: 403 }, 'GoUsageLimitError: account limit'))
      .toEqual({ limit: false, reason: 'ignored-quota-kind' })
    expect(detectFreeUsageLimit({ url, status: 429 }, 'rate limited'))
      .toEqual({ limit: false, reason: 'body' })
    expect(detectFreeUsageLimit({ url, status: 429 }, ''))
      .toEqual({ limit: false, reason: 'body' })
  })

  it('checks status before body classification', () => {
    expect(detectFreeUsageLimit({ url: 'https://opencode.ai/', status: 500 }, 'BudgetLimit'))
      .toEqual({ limit: false, reason: 'status' })
  })
})

describe('shouldHandleLimit', () => {
  const limit: LimitDetection = { limit: true, reason: 'free-usage-limit' }
  const noLimit: LimitDetection = { limit: false, reason: 'body' }

  it('requires an actual free-limit detection', () => {
    expect(shouldHandleLimit(noLimit, { mode: 'warp' })).toBe(false)
  })

  it('ignores direct mode and probe sessions or purposes', () => {
    expect(shouldHandleLimit(limit, { mode: 'direct' })).toBe(false)
    expect(shouldHandleLimit(limit, { mode: 'warp', probe: true })).toBe(false)
    expect(shouldHandleLimit(limit, { mode: 'tor', sessionIsProbe: true })).toBe(false)
    expect(shouldHandleLimit(limit, { mode: 'warp', purpose: 'probe' })).toBe(false)
    expect(shouldHandleLimit(limit, { mode: 'warp', purpose: 'conversation' })).toBe(true)
    expect(shouldHandleLimit(limit, { mode: 'warp', purpose: 'background' })).toBe(false)
  })

  it('allows warp and tor conversation traffic and filters by explicit host', () => {
    expect(shouldHandleLimit(limit, { mode: 'warp' })).toBe(true)
    expect(shouldHandleLimit(limit, { mode: 'tor' })).toBe(true)
    expect(shouldHandleLimit(limit, { mode: 'tor', host: 'opencode.ai' })).toBe(true)
    expect(shouldHandleLimit(limit, { mode: 'tor', host: 'api.opencode.ai' })).toBe(true)
    expect(shouldHandleLimit(limit, { mode: 'tor', host: 'example.com' })).toBe(false)
  })
})
