/** Exact free-pool gate probe shaping and response classification. */
import { randomBytes } from 'node:crypto'

export type PoolProbeVerdict = 'pass' | 'limited' | 'auth' | 'shape' | 'rate-limit' | 'error'

export interface PoolRetryHints {
  readonly retryAfterMs?: number
  readonly resetAt?: number
}

export const POOL_PROBE_MODEL = 'deepseek-v4.1-flash-free'
export const OPENCODE_USER_AGENT = 'opencode/prod/2.3.0/cli'
export const OPENCODE_PROJECT_ID = '28e8f16a5bf3ce041b9d48f533746f048e30731b'
export const MAX_COMPLETION_TOKENS = 32_000
export const PROMPT_ENV = '<env>\n  Working directory: /workspace\n</env>'

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** Mint an OpenCode-shaped session id with a fresh random 14-char base62 tail. */
export function mintProbeSessionId(now = Date.now()): string {
  const value = (~(BigInt(now) * 0x1000n + 1n)) & ((1n << 64n) - 1n)
  const prefix = (value & ((1n << 48n) - 1n)).toString(16).padStart(12, '0')
  const bytes = randomBytes(14)
  let tail = ''
  for (let i = 0; i < 14; i++) tail += ID_ALPHABET[(bytes[i]! + i * 17) % ID_ALPHABET.length]
  return `ses_${prefix}${tail}`
}

export function poolProbeBody(): string {
  // Key order mirrors captured stock OpenCode CLI inference requests.
  return JSON.stringify({
    model: POOL_PROBE_MODEL,
    messages: [
      { role: 'system', content: `You are a coding assistant. Reply with OK.\n\n${PROMPT_ENV}` },
      { role: 'user', content: 'ping' },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: MAX_COMPLETION_TOKENS,
    reasoning_effort: 'max',
  })
}

export function poolProbeHeaders(options: {
  gatewayToken: string
  accessToken: string
  orgId: string
  sessionId: string
  gatewaySessionTag?: string
}): Record<string, string> {
  return {
    authorization: `Bearer ${options.gatewayToken}`,
    'x-zen-upstream-authorization': `Bearer ${options.accessToken}`,
    'x-zen-target': 'https://opencode.ai/inference/openai/v1/chat/completions',
    'x-zen-provider': 'opencode-zen',
    'x-zen-model': POOL_PROBE_MODEL,
    ...(options.gatewaySessionTag ? { 'x-zen-session': options.gatewaySessionTag } : {}),
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'user-agent': OPENCODE_USER_AGENT,
    'x-opencode-client': 'cli',
    'x-opencode-project': OPENCODE_PROJECT_ID,
    'x-opencode-org-id': options.orgId,
    'x-opencode-session': options.sessionId,
    'x-opencode-session-id': options.sessionId,
    'x-session-affinity': options.sessionId,
    'x-session-id': options.sessionId,
  }
}

function positiveDelay(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  const rounded = Math.ceil(value)
  return rounded > 0 ? rounded : undefined
}

function parseDurationTokens(text: string): number | undefined {
  const unitPattern = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\b/gi
  let total = 0
  let matched = false
  let count = 0
  for (const match of text.matchAll(unitPattern)) {
    if (count >= 4) break
    const amount = Number(match[1])
    const unit = (match[2] ?? '').toLowerCase()
    if (!Number.isFinite(amount) || amount <= 0) continue
    const multiplier = unit === 'ms' || unit.startsWith('millisecond') ? 1
      : unit.startsWith('h') ? 3_600_000
        : unit.startsWith('m') ? 60_000
          : 1_000
    total += amount * multiplier
    matched = true
    count += 1
  }
  return matched ? positiveDelay(total) : undefined
}

function parseDurationValue(value: unknown): number | undefined {
  if (typeof value === 'number') return positiveDelay(value)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const numeric = Number(trimmed)
  if (Number.isFinite(numeric)) return positiveDelay(numeric)
  return parseDurationTokens(trimmed)
}

function parseResetAtValue(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined
    // Epoch milliseconds vs epoch seconds.
    return value >= 1e11 ? Math.ceil(value) : Math.ceil(value * 1_000)
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const numeric = Number(trimmed)
  if (Number.isFinite(numeric)) return parseResetAtValue(numeric)
  const date = Date.parse(trimmed)
  return Number.isFinite(date) && date > 0 ? date : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseBodyRetryHints(bodyText: string, observedAt: number): PoolRetryHints {
  let parsed: Record<string, unknown> | undefined
  try {
    const value: unknown = JSON.parse(bodyText)
    parsed = asRecord(value)
    if (parsed === undefined) {
      const lines = bodyText.split(/\r?\n/)
      for (const line of lines) {
        const data = line.startsWith('data:') ? line.slice(5).trim() : line.trim()
        if (!data.startsWith('{')) continue
        try { parsed = asRecord(JSON.parse(data)) } catch { /* try next line */ }
        if (parsed !== undefined) break
      }
    }
  } catch { /* fall through to text patterns */ }
  if (parsed !== undefined) {
    const errorRecord = asRecord(parsed.error)
    const records = errorRecord === undefined ? [parsed] : [parsed, errorRecord]
    let retryAfterMs: number | undefined
    let resetAt: number | undefined
    for (const record of records) {
      if (retryAfterMs === undefined) {
        for (const key of ['retryAfterMs', 'retry_after_ms']) {
          retryAfterMs ??= positiveDelay(typeof record[key] === 'number' ? record[key] as number : undefined)
        }
      }
      if (retryAfterMs === undefined) {
        for (const key of ['retry_after', 'retryAfter']) {
          const value = record[key]
          if (typeof value === 'number') retryAfterMs ??= positiveDelay(value * 1_000)
          else retryAfterMs ??= parseDurationValue(value)
        }
      }
      if (resetAt === undefined) {
        for (const key of ['resetAt', 'resetsAt', 'reset_at', 'resets_at']) {
          resetAt ??= parseResetAtValue(record[key])
        }
      }
    }
    if (resetAt === undefined && retryAfterMs !== undefined) resetAt = observedAt + retryAfterMs
    if (resetAt !== undefined) {
      const remaining = resetAt - observedAt
      if (remaining > 0) {
        return { retryAfterMs: retryAfterMs ?? remaining, resetAt }
      }
    } else if (retryAfterMs !== undefined) {
      return { retryAfterMs, resetAt: observedAt + retryAfterMs }
    }
  }
  const phrase = /(?:retry(?:\s+the\s+request)?\s+(?:after|in)|try\s+again\s+in|resets?\s+in)\s+([^.;\n]{1,64})/i.exec(bodyText)
  if (phrase !== null) {
    const delay = parseDurationTokens(phrase[1] ?? '')
    if (delay !== undefined) return { retryAfterMs: delay, resetAt: observedAt + delay }
  }
  return {}
}

/** Parse retry/reset hints from a 429 response's headers or body. */
export function parsePoolRetryHints(
  headers: Pick<Headers, 'get'> | undefined,
  bodyText: string,
  observedAt = Date.now(),
): PoolRetryHints {
  const retryAfterMsHeader = headers?.get('retry-after-ms')
  if (retryAfterMsHeader !== null && retryAfterMsHeader !== undefined) {
    const millis = positiveDelay(Number(retryAfterMsHeader))
    if (millis !== undefined) return { retryAfterMs: millis, resetAt: observedAt + millis }
  }
  const retryAfter = headers?.get('retry-after')
  if (retryAfter !== null && retryAfter !== undefined) {
    const trimmed = retryAfter.trim()
    if (trimmed.length > 0) {
      const seconds = Number(trimmed)
      if (Number.isFinite(seconds) && seconds > 0) {
        const millis = Math.ceil(seconds * 1_000)
        return { retryAfterMs: millis, resetAt: observedAt + millis }
      }
      const date = Date.parse(trimmed)
      if (Number.isFinite(date)) {
        const remaining = date - observedAt
        if (remaining > 0) return { retryAfterMs: remaining, resetAt: date }
      }
    }
  }
  return parseBodyRetryHints(bodyText, observedAt)
}

export function classifyPoolProbeResponse(status: number, bodyText: string): PoolProbeVerdict {
  const text = bodyText.slice(0, 32_768)
  const freeLimit = /FreeUsageLimitError/i.test(text)
  const shapeHint = /<env>|Working directory|prompt[^"'.]{0,24}(?:shape|format|missing|invalid)|missing prompt/i.test(text)

  if (status >= 200 && status < 300) {
    if (freeLimit) return 'limited'
    if (shapeHint) return 'shape'
    if (/\b(?:unauthori[sz]ed|invalid[_-]?(?:api[_-]?key|token)|authentication)\b/i.test(text)) return 'auth'
    if (/"type"\s*:\s*"error"|\berror\b/i.test(text) && /token|auth|unauthori[sz]ed/i.test(text)) return 'auth'
    if (/"type"\s*:\s*"error"|\berror\b/i.test(text)) return 'error'
    return 'pass'
  }
  if (status === 401) return 'auth'
  if (status === 403) return freeLimit ? 'limited' : 'auth'
  if (status === 429) {
    if (shapeHint) return 'shape'
    if (freeLimit) return 'limited'
    return 'rate-limit'
  }
  if (status === 400 || status === 404 || status === 405 || status === 413 || status === 415 || status === 422) {
    return shapeHint || status === 400 || status === 422 ? 'shape' : 'error'
  }
  if (status === 408 || status >= 500) return 'error'
  return 'error'
}
