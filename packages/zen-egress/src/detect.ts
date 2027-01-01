/** Detect OpenCode free-pool limit responses and classify recovery eligibility. */
import { isOpencodeHost } from './router.js'

export const FREE_LIMIT_PATTERN = /FreeUsageLimitError/
export const FREE_LIMIT_IGNORED_PATTERN = /\b(?:BudgetLimit|GoUsageLimitError)\b/

export interface LimitResponseContext {
  readonly url: string
  readonly status: number
}

export interface LimitDetection {
  readonly limit: boolean
  readonly reason: string
}

/**
 * Pure limit trigger: only opencode.ai / *.opencode.ai, only HTTP 429 or 403,
 * and only a body that names FreeUsageLimitError. BudgetLimit and
 * GoUsageLimitError are account-scoped and deliberately ignored.
 */
export function detectFreeUsageLimit(context: LimitResponseContext, body: string): LimitDetection {
  let host: string
  try {
    host = new URL(context.url).hostname
  } catch {
    return { limit: false, reason: 'invalid-url' }
  }
  if (!isOpencodeHost(host)) return { limit: false, reason: 'non-opencode-host' }
  if (context.status !== 429 && context.status !== 403) return { limit: false, reason: 'status' }
  if (!FREE_LIMIT_PATTERN.test(body)) {
    if (FREE_LIMIT_IGNORED_PATTERN.test(body)) return { limit: false, reason: 'ignored-quota-kind' }
    return { limit: false, reason: 'body' }
  }
  return { limit: true, reason: 'free-usage-limit' }
}

export interface LimitRequestMeta {
  readonly mode: string
  readonly purpose?: string
  readonly probe?: boolean
  readonly host?: string
  readonly sessionIsProbe?: boolean
}

export function shouldHandleLimit(detection: LimitDetection, meta: LimitRequestMeta): boolean {
  if (!detection.limit) return false
  if (meta.mode === 'direct') return false
  if (meta.probe === true || meta.sessionIsProbe === true) return false
  if (meta.purpose !== undefined && meta.purpose !== 'conversation') return false
  if (meta.host !== undefined && !isOpencodeHost(meta.host)) return false
  return true
}
