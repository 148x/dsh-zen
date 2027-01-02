/** Exact free-pool gate probe shaping and response classification. */
import { randomBytes } from 'node:crypto'

export type PoolProbeVerdict = 'pass' | 'limited' | 'auth' | 'shape' | 'rate-limit' | 'error'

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
