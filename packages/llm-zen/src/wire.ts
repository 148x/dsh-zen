/** OpenAI-compatible wire request shaping, SSE translation, and error classification. */
import { createHash, randomBytes } from 'node:crypto'
import type { GenerateOptions, LlmFailure } from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  FinishReason,
  StreamChunk,
  TextBlock,
  TokenUsage,
  ToolCallBlock,
} from '@deepseek-ai/dsh-llm'
import type { OpenCodeCredential } from './credentials.js'

export type ProviderID = 'opencode-zen' | 'kilo-free'

export const OPENCODE_USER_AGENT = 'opencode/prod/2.3.0/cli'
export const DEFAULT_OPENCODE_PROJECT_ID = '28e8f16a5bf3ce041b9d48f533746f048e30731b'
export const DEFAULT_MAX_COMPLETION_TOKENS = 32_000

export interface ProviderSettingsLike {
  readonly enabled: boolean
  readonly baseUrl: string
  readonly catalogRefreshMinutes: number
  readonly streamFirstByteMs: number
  readonly streamIdleMs: number
  readonly toolWaitMs: number
  readonly identityRotation: boolean
  readonly fingerprintRotation: boolean
}

export interface EgressLike {
  readonly gatewayEndpoint: string
  readonly gatewayToken: string
  readonly identityRotationEpoch: number
  readonly fingerprintRotationEpoch: number
  providerSettings(provider: ProviderID): ProviderSettingsLike
  /** Optional host accounting hook: called once after a stream parses successfully. */
  noteTokens?(tokens: number): void
}

export interface GatewayOptions {
  readonly target: string
  readonly provider: ProviderID
  readonly model?: string
  readonly sessionId?: string
  readonly method?: 'GET' | 'HEAD' | 'POST'
  readonly headers?: Record<string, string>
  readonly body?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export function gatewayHeaders(egress: EgressLike, options: GatewayOptions): Headers {
  const headers = new Headers(options.headers ?? {})
  // Provider auth rides to the gateway as a separate field so the gateway can
  // authenticate our local bearer token and then hand the provider bearer to
  // the upstream transport. Never let a caller inject this field directly.
  headers.delete('x-zen-upstream-authorization')
  const upstreamAuthorization = headers.get('authorization')
  headers.delete('authorization')
  if (upstreamAuthorization !== null && upstreamAuthorization.trim().length > 0) {
    headers.set('x-zen-upstream-authorization', upstreamAuthorization)
  }
  headers.set('authorization', `Bearer ${egress.gatewayToken}`)
  headers.set('x-zen-target', options.target)
  headers.set('x-zen-provider', options.provider)
  if (options.model !== undefined) headers.set('x-zen-model', options.model)
  if (options.sessionId !== undefined && options.sessionId !== '') headers.set('x-zen-session', options.sessionId)
  return headers
}

export async function gatewayFetch(egress: EgressLike, options: GatewayOptions): Promise<Response> {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(options.signal?.reason)
  if (options.signal?.aborted) throw failureError('Request aborted', 'ABORTED')
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 30_000)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`request timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()
  const method = options.method ?? 'POST'
  const bodyAllowed = method !== 'GET' && method !== 'HEAD'
  try {
    return await fetch(egress.gatewayEndpoint, {
      method,
      headers: gatewayHeaders(egress, options),
      ...(bodyAllowed ? { body: options.body ?? '' } : {}),
      signal: controller.signal,
      redirect: 'manual',
    })
  } catch (error) {
    if (timedOut) throw failureError(`Gateway request timed out after ${timeoutMs}ms`, 'TIMEOUT')
    if (options.signal?.aborted) throw failureError('Request aborted', 'ABORTED')
    throw failureError(`Gateway request failed: ${errorMessage(error)}`, 'TRANSPORT', { cause: error })
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

export function failureError(
  message: string,
  code: string,
  facts: { status?: number; providerRetryAfterMs?: number; requestId?: string; traceId?: string; cause?: unknown } = {},
): LlmError {
  const failure: LlmFailure = {
    message: message.length > 0 ? message : 'Provider request failed',
    code,
    ...(facts.status !== undefined ? { status: facts.status } : {}),
    ...(facts.providerRetryAfterMs !== undefined && facts.providerRetryAfterMs > 0
      ? { providerRetryAfterMs: facts.providerRetryAfterMs }
      : {}),
    ...(facts.requestId ? { requestId: facts.requestId as LlmFailure['requestId'] } : {}),
    ...(facts.traceId ? { traceId: facts.traceId as LlmFailure['traceId'] } : {}),
  }
  return LlmError.fromFailure(failure, facts.cause === undefined ? undefined : { cause: facts.cause })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function wireVersion(version = '1.1.2', channel = 'prod', name = 'cli'): string {
  const match = /^(\d+)\.(\d+)/.exec(version)
  const resolved = match !== null && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 18))
    ? version
    : '2.3.0'
  return `opencode/${channel}/${resolved}/${name}`
}

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const SESSION_ID_CACHE_LIMIT = 2048
const sessionIdCache = new Map<string, string>()

/**
 * Mint an OpenCode-shaped session id: 12 hex chars from the low 48 bits of
 * ~(ms * 0x1000 + 1), followed by 14 base62 chars. A provided seed caches the
 * result so identity headers stay stable until the rotation epoch changes.
 */
export function mintSessionId(seed?: string, now = Date.now()): string {
  if (seed !== undefined) {
    const cached = sessionIdCache.get(seed)
    if (cached !== undefined) return cached
  }
  const value = (~(BigInt(now) * 0x1000n + 1n)) & ((1n << 64n) - 1n)
  const prefix = (value & ((1n << 48n) - 1n)).toString(16).padStart(12, '0')
  const digest = createHash('sha256').update(seed ?? randomBytes(16).toString('hex')).digest()
  let tail = ''
  for (let i = 0; i < 14; i++) tail += ID_ALPHABET[digest[i % digest.length]! % 62]
  const id = `ses_${prefix}${tail}`
  if (seed !== undefined) {
    if (sessionIdCache.size >= SESSION_ID_CACHE_LIMIT) {
      const oldest = sessionIdCache.keys().next().value
      if (oldest !== undefined) sessionIdCache.delete(oldest)
    }
    sessionIdCache.set(seed, id)
  }
  return id
}

function validProjectId(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === 'global') return 'global'
  if (/^[0-9a-f]{40}$/i.test(trimmed)) return trimmed.toLowerCase()
  return undefined
}

/** Optional parent/project routing metadata a caller may attach beyond DSH's base GenerateOptions. */
export interface IdentityOptions extends GenerateOptions {
  readonly projectId?: unknown
  readonly projectID?: unknown
  readonly parentSessionId?: unknown
  readonly parentID?: unknown
}

function optionalString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

export function identityFor(
  options: IdentityOptions,
  egress: EgressLike,
  settings: ProviderSettingsLike,
): { sessionId: string; affinity: string; cacheKey: string; headers: Record<string, string> } {
  const rawSession = options.sessionId === undefined ? 'dsh-zen-anonymous-session' : String(options.sessionId)
  const identityEpoch = settings.identityRotation ? egress.identityRotationEpoch : 0
  const fingerprintEpoch = settings.fingerprintRotation ? egress.fingerprintRotationEpoch : 0
  const seed = `${rawSession}\u0000${identityEpoch}\u0000${fingerprintEpoch}`
  const sessionId = mintSessionId(seed)
  // Captured OpenCode CLI traffic repeats the same minted session id in all
  // four grouping headers. A separate affinity breaks the gateway's identity
  // binding and a ses_<64 hex> shape is rejected as a synthetic limit.
  const affinity = sessionId
  const cacheKey = sessionId
  const wireOptions = options as IdentityOptions
  const rawProject = optionalString(wireOptions.projectID) ?? optionalString(wireOptions.projectId)
  const project = rawProject === undefined
    ? DEFAULT_OPENCODE_PROJECT_ID
    : validProjectId(rawProject) ?? DEFAULT_OPENCODE_PROJECT_ID
  const parent = optionalString(wireOptions.parentSessionId) ?? optionalString(wireOptions.parentID)
  const parentIdentity = parent === undefined ? undefined : mintSessionId(`${seed}\u0000parent\u0000${parent}`)
  const headers: Record<string, string> = {
    'x-opencode-session': sessionId,
    'x-opencode-session-id': sessionId,
    'x-session-affinity': sessionId,
    'x-session-id': sessionId,
    ...(parentIdentity !== undefined ? {
      'x-opencode-parent-session-id': parentIdentity,
      'x-parent-session-id': parentIdentity,
    } : {}),
    // Stock OpenCode CLI artifact value; the gateway validates the client label.
    'x-opencode-client': 'cli',
    'x-opencode-project': project,
  }
  return { sessionId, affinity, cacheKey, headers }
}

function blockText(blocks: readonly ContentBlock[], includeImages = false): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image' && includeImages) parts.push(`[image ${block.attachment.name ?? block.attachment.mediaType}]`)
    else if (block.type === 'file') parts.push(`[file ${block.attachment.name}]`)
  }
  return parts.join('')
}

function toolCallsOf(blocks: readonly ContentBlock[]): Array<{ id: string; name: string; arguments: string }> {
  const calls: Array<{ id: string; name: string; arguments: string }> = []
  for (const block of blocks) {
    if (block.type === 'tool-call') {
      calls.push({ id: String(block.id), name: block.name, arguments: block.arguments })
    }
  }
  return calls
}

/**
 * opencode.ai's free gateway rejects system prompts without an <env> block
 * containing a Working directory line. Append one when absent; the path value
 * is irrelevant to the gate.
 */
export function withPromptEnv(system: string | undefined, workingDirectory = process.cwd()): string {
  const base = system ?? ''
  if (/<env>[\s\S]*?Working directory:[\s\S]*?<\/env>/.test(base)) return base
  const cwd = workingDirectory.replace(/[\r\n]+/g, ' ').trim() || '/'
  const block = `<env>\n  Working directory: ${cwd}\n</env>`
  return base.length > 0 ? `${base}\n\n${block}` : block
}

export interface MessageBuildOptions {
  readonly workingDirectory?: string
}

export function buildMessages(options: GenerateOptions, buildOptions: MessageBuildOptions = {}): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = []
  let envInjected = false
  const injectEnv = (text: string): string => {
    if (envInjected) return text
    envInjected = true
    return withPromptEnv(text, buildOptions.workingDirectory)
  }
  // Loop-built DSH requests carry the prompt as a leading system-role message
  // in `messages`; one-shot callers use `options.system`. Inject the gateway's
  // required <env>/Working directory block into whichever prompt exists.
  if (options.system !== undefined && options.system.length > 0) {
    messages.push({ role: 'system', content: injectEnv(options.system) })
  }
  for (const message of options.messages) {
    const content = blockText(message.content)
    if (message.role === 'system' || message.role === 'developer') {
      if (content.length > 0) messages.push({ role: 'system', content: injectEnv(content) })
      continue
    }
    if (message.role === 'user') {
      messages.push({ role: 'user', content })
      continue
    }
    if (message.role === 'assistant') {
      const calls = toolCallsOf(message.content)
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: content.length > 0 ? content : calls.length > 0 ? null : '',
      }
      if (calls.length > 0) {
        entry.tool_calls = calls.map(call => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }))
      }
      messages.push(entry)
      continue
    }
    if (message.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: String(message.toolCallId),
        content,
      })
    }
  }
  if (!envInjected) {
    messages.unshift({ role: 'system', content: injectEnv('') })
  }
  return messages
}

export interface RequestBuildOptions extends MessageBuildOptions {
  readonly maxCompletionTokens?: number
}

export function buildRequestBody(
  options: GenerateOptions,
  buildOptions: RequestBuildOptions = {},
): Record<string, unknown> {
  // Key order mirrors captured OpenCode CLI requests: model, messages, tools,
  // stream, stream_options, max_completion_tokens, reasoning_effort.
  const body: Record<string, unknown> = {
    model: options.model,
    messages: buildMessages(options, buildOptions),
  }
  if (options.tools !== undefined && options.tools.length > 0) {
    body.tools = options.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
  }
  body.stream = true
  body.stream_options = { include_usage: true }
  body.max_completion_tokens = options.maxTokens ?? buildOptions.maxCompletionTokens ?? DEFAULT_MAX_COMPLETION_TOKENS
  if (options.reasoningEffort !== undefined) body.reasoning_effort = String(options.reasoningEffort)
  if (options.temperature !== undefined) body.temperature = options.temperature
  if (options.stop !== undefined && options.stop.length > 0) body.stop = options.stop
  return body
}

export function buildHeaders(
  provider: ProviderID,
  options: IdentityOptions,
  egress: EgressLike,
  settings: ProviderSettingsLike,
  credential?: Pick<OpenCodeCredential, 'accessToken' | 'orgId'>,
): { headers: Record<string, string>; cacheKey: string; sessionId: string } {
  const identity = identityFor(options, egress, settings)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    // Captured stock OpenCode CLI identity. The free gateway rejects generic or
    // older User-Agents with synthetic FreeUsageLimitError responses.
    'user-agent': OPENCODE_USER_AGENT,
    ...identity.headers,
  }
  if (provider === 'opencode-zen' && credential !== undefined) {
    headers.authorization = `Bearer ${credential.accessToken}`
    headers['x-opencode-org-id'] = credential.orgId
  }
  if (provider === 'kilo-free') {
    headers['HTTP-Referer'] = 'https://opencode.ai/'
    headers['X-Title'] = 'opencode'
  }
  return { headers, cacheKey: identity.cacheKey, sessionId: identity.sessionId }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return undefined
  }
}

function validHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined
}

function payloadStatus(record: Record<string, unknown>, errRecord: Record<string, unknown> | undefined): number | undefined {
  for (const value of [
    record.status, record.statusCode, record.status_code,
    errRecord?.status, errRecord?.statusCode, errRecord?.status_code,
  ]) {
    const status = validHttpStatus(value)
    if (status !== undefined) return status
  }
  for (const value of [record.code, errRecord?.code]) {
    const status = validHttpStatus(value)
    if (status !== undefined) return status
  }
  return undefined
}

function errorDetail(record: Record<string, unknown> | undefined, bodyText: string): string {
  const errorNode = record?.error
  const errRecord = asRecord(errorNode)
  const detailParts: string[] = []
  if (typeof errorNode === 'string' && errorNode.trim().length > 0) detailParts.push(errorNode)
  if (typeof record?.type === 'string' && record.type !== 'error') detailParts.push(record.type)
  if (typeof errRecord?.type === 'string') detailParts.push(errRecord.type)
  if (typeof errRecord?.name === 'string') detailParts.push(errRecord.name)
  if (typeof errRecord?.code === 'string' || typeof errRecord?.code === 'number') detailParts.push(String(errRecord.code))
  if (typeof errRecord?.message === 'string') detailParts.push(errRecord.message)
  if (typeof record?.code === 'string' || typeof record?.code === 'number') detailParts.push(String(record.code))
  if (typeof record?.message === 'string') detailParts.push(record.message)
  if (typeof record?.detail === 'string') detailParts.push(record.detail)
  const joined = detailParts.join(' ').replace(/\s+/g, ' ').trim()
  if (joined.length > 0) return joined
  return bodyText.trim().slice(0, 500)
}

const CONTEXT_DETAIL = /context[\s_-](?:length|window)|maximum context|too\s+(?:large|long)|context[\s_-]*(?:exceeded|overflow)|max(?:imum)?\s+context/i
const RATE_LIMIT_DETAIL = /\b(?:rate[\s_-]*limit(?:ed|s)?|too many requests|throttl(?:ed|ing)?|resource_exhausted|slow_down)\b/i
const QUOTA_DETAIL = /\b(?:quota|usage[\s_-]+limit|budget|credits?|balance)\b|\binsufficient[\s_-]+(?:quota|balance|credits?)\b|\bBudgetLimit\b|\bGoUsageLimitError\b/i
const AUTH_DETAIL = /\b(?:unauthori[sz]ed|forbidden|invalid[\s_-]*(?:api[\s_-]*)?key|invalid[\s_-]*token|authentication|sign[\s_-]*in)\b/i
const TIMEOUT_DETAIL = /\b(?:timed?[\s_-]*out|timeout|gateway[\s_-]*timeout)\b/i
const SERVER_DETAIL = /\b(?:internal[\s_-]*(?:server[\s_-]*)?error|server[\s_-]*error|service[\s_-]*unavailable|overload(?:ed)?|bad[\s_-]*gateway|upstream|at[\s_-]*capacity|provider[\s_-]*returned[\s_-]*an?[\s_-]*error)\b/i

function classifyFailure(
  status: number | undefined,
  bodyText: string,
  headers: Headers | undefined,
  url: string,
  parsed?: Record<string, unknown>,
): LlmError {
  const record = parsed ?? parseJsonRecord(bodyText)
  const detail = errorDetail(record, bodyText)
  const message = detail || (status !== undefined ? `Provider returned HTTP ${status}` : 'Provider returned an error')

  let host = ''
  try { host = new URL(url).hostname.toLowerCase() } catch { host = '' }
  const opencodeHost = host === 'opencode.ai' || host.endsWith('.opencode.ai')
  // In-band SSE error payloads have no HTTP status of their own. Accept a missing
  // status for them, while HTTP responses still only qualify on 429/403.
  const freeLimit = opencodeHost
    && (status === undefined || status === 429 || status === 403)
    && /FreeUsageLimitError/.test(bodyText.length > 0 ? bodyText : detail)
    && !/\b(?:BudgetLimit|GoUsageLimitError)\b/.test(bodyText)
  if (freeLimit) {
    const guidance = 'OpenCode free-pool usage limit reached. The free tier is provider-managed, not unlimited, and applies time/IP limits. '
      + 'Wait for the provider reset window, switch egress with /warp or /tor, or enable automatic failover with /autoswitch on. '
      + 'Use /status to check the active route.'
    return failureError(`${guidance} Provider detail: ${message}`, 'FREE_USAGE_LIMIT', {
      ...(status !== undefined ? { status } : {}),
      ...retryAfterFacts(headers, status, bodyText),
    })
  }

  let code: string
  if (status !== undefined) {
    if (status === 429) code = 'RATE_LIMIT'
    else if (status === 402) code = 'QUOTA'
    else if (status === 401) code = 'AUTH'
    else if (status === 403) code = QUOTA_DETAIL.test(detail) ? 'QUOTA' : 'AUTH'
    else if (status === 408 || status === 504) code = 'TIMEOUT'
    else if (status >= 500) code = 'SERVER'
    else if (status >= 400) {
      if (CONTEXT_DETAIL.test(detail)) code = 'CONTEXT_WINDOW_EXCEEDED'
      else if (RATE_LIMIT_DETAIL.test(detail)) code = 'RATE_LIMIT'
      else if (QUOTA_DETAIL.test(detail)) code = 'QUOTA'
      else code = 'INVALID_REQUEST'
    } else code = `HTTP_${status}`
  } else if (CONTEXT_DETAIL.test(detail)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (RATE_LIMIT_DETAIL.test(detail)) code = 'RATE_LIMIT'
  else if (QUOTA_DETAIL.test(detail)) code = 'QUOTA'
  else if (AUTH_DETAIL.test(detail)) code = 'AUTH'
  else if (TIMEOUT_DETAIL.test(detail)) code = 'TIMEOUT'
  else if (SERVER_DETAIL.test(detail)) code = 'SERVER'
  else code = 'UNKNOWN'

  return failureError(message, code, {
    ...(status !== undefined ? { status } : {}),
    ...retryAfterFacts(headers, status, bodyText),
  })
}

export function classifyError(
  status: number,
  bodyText: string,
  headers: Headers | undefined,
  url: string,
): LlmError {
  return classifyFailure(status, bodyText, headers, url)
}

/**
 * Classify an in-band provider error object (such as an SSE `{ error: ... }`
 * payload) using its own status/code/message rather than an assumed HTTP status.
 */
export function classifyErrorPayload(
  payload: unknown,
  headers: Headers | undefined,
  url: string,
): LlmError {
  const record = asRecord(payload)
  if (record === undefined) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload) ?? ''
    return classifyFailure(undefined, text, headers, url)
  }
  const rawText = JSON.stringify(payload)
  const errRecord = asRecord(record.error)
  return classifyFailure(payloadStatus(record, errRecord), rawText, headers, url, record)
}

function retryAfterDurationMs(text: string): number | undefined {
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
  if (!matched || total <= 0) return undefined
  return Math.ceil(total)
}

function retryAfterFacts(
  headers: Headers | undefined,
  status: number | undefined,
  bodyText: string,
): { providerRetryAfterMs?: number } {
  const retryAfterMsHeader = headers?.get('retry-after-ms')
  if (retryAfterMsHeader) {
    const millis = Number(retryAfterMsHeader)
    if (Number.isFinite(millis) && millis > 0) return { providerRetryAfterMs: Math.ceil(millis) }
  }
  const retryAfter = headers?.get('retry-after')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) return { providerRetryAfterMs: Math.ceil(seconds * 1000) }
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date)) {
      const delay = date - Date.now()
      if (delay > 0) return { providerRetryAfterMs: delay }
    }
  }
  if (status === 429) {
    const phrase = /(?:retry(?:\s+the\s+request)?\s+(?:after|in)|try\s+again\s+in|resets?\s+in)\s+([^.;\n]{1,64})/i.exec(bodyText)
    if (phrase) {
      const delay = retryAfterDurationMs(phrase[1] ?? '')
      if (delay !== undefined) return { providerRetryAfterMs: delay }
    }
    const match = /(?:retry|try again).*?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?)/i.exec(bodyText)
    if (match) {
      const amount = Number(match[1])
      const unit = match[2]!.toLowerCase()
      const multiplier = unit === 'ms' || unit.startsWith('millisecond') ? 1
        : unit.startsWith('m') && !unit.startsWith('ms') ? 60_000
          : 1000
      if (Number.isFinite(amount) && amount > 0) return { providerRetryAfterMs: Math.ceil(amount * multiplier) }
    }
  }
  return {}
}

interface ToolState {
  blockIndex: number
  id: string
  name: string
  arguments: string
}

interface AssembledState {
  nextIndex: number
  textBlock: number | undefined
  reasoningBlock: number | undefined
  tools: Map<number, ToolState>
  blocks: Array<{ index: number; block: ContentBlock }>
  usage: TokenUsage | undefined
  finishReason: string | undefined
  requestId: string | undefined
  traceId: string | undefined
  hadOutput: boolean
}

function translatedChunksForJson(state: AssembledState, payload: Record<string, unknown>, chunks: StreamChunk[]): void {
  if (payload.usage !== undefined && payload.usage !== null && typeof payload.usage === 'object') {
    const usage = parseUsage(payload.usage as Record<string, unknown>)
    if (usage !== undefined) state.usage = usage
  }
  const rawChoices = payload.choices
  if (!Array.isArray(rawChoices) || rawChoices.length === 0) return
  const choice = rawChoices[0]
  if (choice === null || typeof choice !== 'object') return
  const choiceRecord = choice as Record<string, unknown>
  if (typeof choiceRecord.finish_reason === 'string' && choiceRecord.finish_reason.length > 0) {
    state.finishReason = choiceRecord.finish_reason
  }
  const delta = choiceRecord.delta
  if (delta === null || typeof delta !== 'object') return
  const d = delta as Record<string, unknown>

  const reasoning = typeof d.reasoning_content === 'string' ? d.reasoning_content
    : typeof d.reasoning === 'string' ? d.reasoning : undefined
  if (reasoning !== undefined && reasoning.length > 0) {
    if (state.reasoningBlock === undefined) {
      const index = state.nextIndex++
      state.reasoningBlock = index
      state.blocks.push({ index, block: { type: 'reasoning', text: '' } })
      chunks.push({ type: 'block-start', index, blockType: 'reasoning' })
    }
    const entry = state.blocks.find(block => block.index === state.reasoningBlock)
    if (entry?.block.type === 'reasoning') entry.block = { type: 'reasoning', text: entry.block.text + reasoning }
    state.hadOutput = true
    chunks.push({ type: 'reasoning-delta', index: state.reasoningBlock, text: reasoning })
  }

  const content = typeof d.content === 'string' ? d.content : undefined
  if (content !== undefined && content.length > 0) {
    if (state.textBlock === undefined) {
      const index = state.nextIndex++
      state.textBlock = index
      state.blocks.push({ index, block: { type: 'text', text: '' } })
      chunks.push({ type: 'block-start', index, blockType: 'text' })
    }
    const entry = state.blocks.find(block => block.index === state.textBlock)
    if (entry?.block.type === 'text') entry.block = { type: 'text', text: entry.block.text + content }
    state.hadOutput = true
    chunks.push({ type: 'text-delta', index: state.textBlock, text: content })
  }

  if (Array.isArray(d.tool_calls)) {
    for (let position = 0; position < d.tool_calls.length; position++) {
      const rawCall = d.tool_calls[position]
      if (rawCall === null || typeof rawCall !== 'object') continue
      const call = rawCall as Record<string, unknown>
      const fn = call.function !== null && typeof call.function === 'object'
        ? call.function as Record<string, unknown>
        : undefined
      const callId = typeof call.id === 'string' && call.id.length > 0 ? call.id : undefined
      const namePart = typeof fn?.name === 'string' && fn.name.length > 0 ? fn.name : undefined
      const argPart = typeof fn?.arguments === 'string' ? fn.arguments : ''
      const explicitIndex = typeof call.index === 'number' && Number.isInteger(call.index) && call.index >= 0
        ? call.index
        : undefined
      let toolIndex = explicitIndex
      if (toolIndex === undefined && callId !== undefined) {
        for (const [key, candidate] of state.tools) {
          if (candidate.id === callId) { toolIndex = key; break }
        }
      }
      if (toolIndex === undefined && state.tools.size > 0 && callId === undefined && namePart === undefined) {
        // Continuation chunk for the sole active tool when the provider omits `index`.
        if (state.tools.size === 1) toolIndex = state.tools.keys().next().value as number
      }
      if (toolIndex === undefined) {
        if (state.tools.has(position)) {
          let next = position
          while (state.tools.has(next)) next++
          toolIndex = next
        } else {
          toolIndex = position
        }
      }
      let tool = state.tools.get(toolIndex)
      const isNew = tool === undefined
      if (tool === undefined) {
        const blockIndex = state.nextIndex++
        const id = callId ?? `call_${toolIndex}`
        const name = namePart ?? ''
        tool = { blockIndex, id, name, arguments: '' }
        state.tools.set(toolIndex, tool)
        state.blocks.push({ index: blockIndex, block: { type: 'tool-call', id: id as ToolCallBlock['id'], name, arguments: '' } })
        chunks.push({ type: 'block-start', index: blockIndex, blockType: 'tool-call' })
      }
      const previousId = tool.id
      let emittedName: string | undefined
      if (callId !== undefined && callId !== tool.id) tool.id = callId
      if (namePart !== undefined) {
        const merged = mergeToolName(tool.name, namePart)
        if (merged !== tool.name) {
          tool.name = merged
          emittedName = merged
        }
      }
      if (isNew && namePart !== undefined && emittedName === undefined) emittedName = tool.name
      if (argPart.length > 0) tool.arguments += argPart
      state.hadOutput = true
      const entry = state.blocks.find(block => block.index === tool.blockIndex)
      if (entry) entry.block = {
        type: 'tool-call',
        id: tool.id as ToolCallBlock['id'],
        name: tool.name,
        arguments: tool.arguments,
      }
      const idChanged = previousId !== tool.id
      if (isNew || idChanged || emittedName !== undefined || argPart.length > 0) {
        chunks.push({
          type: 'tool-call-delta',
          index: tool.blockIndex,
          id: tool.id as ToolCallBlock['id'],
          ...(emittedName !== undefined ? { name: emittedName } : {}),
          argumentsDelta: argPart,
        })
      }
    }
  }
}

function mergeToolName(existing: string, incoming: string): string {
  if (incoming.length === 0) return existing
  if (existing.length === 0 || existing === incoming) return incoming
  if (incoming.startsWith(existing)) return incoming
  if (existing.startsWith(incoming)) return existing
  return existing + incoming
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function parseUsage(raw: Record<string, unknown>): TokenUsage | undefined {
  const prompt = finiteNonNegative(raw.prompt_tokens)
  const completion = finiteNonNegative(raw.completion_tokens)
  const rawTotal = finiteNonNegative(raw.total_tokens)
  if (prompt === undefined && completion === undefined && rawTotal === undefined) return undefined
  const promptDetails = raw.prompt_tokens_details !== null && typeof raw.prompt_tokens_details === 'object'
    ? raw.prompt_tokens_details as Record<string, unknown> : undefined
  const completionDetails = raw.completion_tokens_details !== null && typeof raw.completion_tokens_details === 'object'
    ? raw.completion_tokens_details as Record<string, unknown> : undefined
  const cached = finiteNonNegative(promptDetails?.cached_tokens)
    ?? finiteNonNegative(raw.cache_read_input_tokens) ?? 0
  const cacheWrite = finiteNonNegative(promptDetails?.cache_creation_tokens)
    ?? finiteNonNegative(raw.cache_creation_input_tokens)
  const reasoning = finiteNonNegative(completionDetails?.reasoning_tokens) ?? 0
  const aggregatePrompt = prompt ?? (rawTotal !== undefined && completion === undefined ? rawTotal : 0)
  const aggregateCompletion = completion ?? 0
  const inputTokens = Math.max(0, aggregatePrompt - cached)
  const derivedTotal = inputTokens + cached + (cacheWrite ?? 0) + aggregateCompletion
  const totalTokens = rawTotal ?? derivedTotal
  return {
    inputTokens,
    outputTokens: aggregateCompletion,
    totalTokens,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
}

function usageTotal(usage: TokenUsage): number {
  return usage.totalTokens
    ?? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
}

export interface ChatStreamOptions {
  readonly egress: EgressLike
  readonly provider: ProviderID
  readonly target: string
  readonly model: string
  readonly sessionId: string
  readonly headers: Record<string, string>
  readonly body: string
  readonly signal?: AbortSignal
  readonly firstByteMs: number
  readonly idleMs: number
}

function mapFinishReason(raw: string | undefined, hasTools: boolean): FinishReason {
  if (raw === 'length') return { kind: 'max-tokens' }
  if (raw === 'tool_calls' || raw === 'function_call') return { kind: 'tool-calls' }
  if (raw === 'content_filter') return { kind: 'stop' }
  if (raw === 'stop' || raw === undefined || raw === '') {
    return hasTools ? { kind: 'tool-calls' } : { kind: 'stop' }
  }
  return hasTools ? { kind: 'tool-calls' } : { kind: 'stop' }
}

export async function* streamChatCompletion(options: ChatStreamOptions): AsyncIterable<StreamChunk> {
  const { egress, signal } = options
  const controller = new AbortController()
  let timedOut = false
  let firstChunk = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const onExternalAbort = (): void => controller.abort(signal?.reason)
  if (signal?.aborted) throw failureError('Request aborted', 'ABORTED')
  signal?.addEventListener('abort', onExternalAbort, { once: true })
  const arm = (ms: number): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`stream timed out after ${ms}ms`))
    }, ms)
    timer.unref?.()
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    arm(options.firstByteMs)
    let response: Response
    try {
      response = await fetch(egress.gatewayEndpoint, {
        method: 'POST',
        headers: gatewayHeaders(egress, {
          target: options.target,
          provider: options.provider,
          model: options.model,
          sessionId: options.sessionId,
          headers: options.headers,
          body: options.body,
        }),
        body: options.body,
        signal: controller.signal,
        redirect: 'manual',
      })
    } catch (error) {
      if (timedOut) throw failureError(`Provider did not respond within ${options.firstByteMs}ms`, 'TIMEOUT')
      if (signal?.aborted) throw failureError('Request aborted', 'ABORTED')
      throw failureError(`Provider request failed: ${errorMessage(error)}`, 'TRANSPORT', { cause: error })
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      if (timedOut) throw failureError(`Provider did not respond within ${options.firstByteMs}ms`, 'TIMEOUT')
      if (signal?.aborted) throw failureError('Request aborted', 'ABORTED')
      throw classifyError(response.status, text, response.headers, options.target)
    }
    if (response.body === null) throw failureError('Provider returned an empty response body', 'EMPTY_RESPONSE')
    reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let dataLines: string[] = []
    let done = false
    const state: AssembledState = {
      nextIndex: 0,
      textBlock: undefined,
      reasoningBlock: undefined,
      tools: new Map(),
      blocks: [],
      usage: undefined,
      finishReason: undefined,
      requestId: response.headers.get('x-request-id') ?? undefined,
      traceId: response.headers.get('cf-ray') ?? undefined,
      hadOutput: false,
    }
    const processEvent = (chunks: StreamChunk[]): boolean => {
      if (dataLines.length === 0) return false
      const data = dataLines.join('\n').trim()
      dataLines = []
      if (data.length === 0) return false
      if (data === '[DONE]') return true
      let payload: unknown
      try { payload = JSON.parse(data) } catch {
        throw failureError('Provider sent a malformed streaming event', 'INVALID_RESPONSE')
      }
      if (payload === null || typeof payload !== 'object') return false
      const record = payload as Record<string, unknown>
      if ((record.error !== undefined && record.error !== null) || record.type === 'error') {
        throw classifyErrorPayload(record, response.headers, options.target)
      }
      translatedChunksForJson(state, record, chunks)
      return false
    }
    while (!done) {
      arm(firstChunk ? options.firstByteMs : options.idleMs)
      let read: ReadableStreamReadResult<Uint8Array>
      try {
        read = await reader.read()
      } catch (error) {
        if (timedOut) {
          throw failureError(
            firstChunk ? `Provider stream produced no output within ${options.firstByteMs}ms`
              : `Provider stream was idle for ${options.idleMs}ms`,
            'TIMEOUT',
          )
        }
        if (signal?.aborted) throw failureError('Request aborted', 'ABORTED')
        throw failureError(`Provider stream failed: ${errorMessage(error)}`, 'STREAM_CLOSED', { cause: error })
      }
      if (read.done) {
        buffer += decoder.decode()
      } else {
        firstChunk = false
        buffer += decoder.decode(read.value, { stream: true })
      }
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        let line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          const chunks: StreamChunk[] = []
          const stop = processEvent(chunks)
          for (const chunk of chunks) yield chunk
          if (stop) { done = true; break }
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
        newline = buffer.indexOf('\n')
      }
      if (read.done) {
        if (buffer.length > 0) {
          const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
          buffer = ''
        }
        if (!done) {
          const chunks: StreamChunk[] = []
          processEvent(chunks)
          for (const chunk of chunks) yield chunk
        }
        done = true
      }
    }

    if (!state.hadOutput && state.blocks.length === 0) {
      if (state.usage !== undefined) yield { type: 'usage', usage: state.usage }
      throw failureError('Provider returned an empty response', 'EMPTY_RESPONSE')
    }
    if (state.finishReason === 'content_filter') {
      if (state.usage !== undefined) yield { type: 'usage', usage: state.usage }
      throw failureError('Provider refused the request content', 'CONTENT_REFUSED')
    }
    for (const entry of state.blocks) {
      yield { type: 'block-end', index: entry.index, block: entry.block }
    }
    if (state.usage !== undefined) yield { type: 'usage', usage: state.usage }
    egress.noteTokens?.(state.usage === undefined ? 0 : usageTotal(state.usage))
    const reason = mapFinishReason(state.finishReason, state.tools.size > 0)
    yield {
      type: 'finish',
      reason,
      ...(state.requestId ? { requestId: state.requestId as never } : {}),
      ...(state.traceId ? { traceId: state.traceId as never } : {}),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
    if (reader !== undefined) {
      try { await reader.cancel() } catch { /* stream already closed */ }
    }
  }
}

export function randomSessionSeed(): string {
  return randomBytes(16).toString('hex')
}

export type { TextBlock }
