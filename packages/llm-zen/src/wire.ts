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

export type ProviderID = 'opencode-zen' | 'kilo-free'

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
}

export interface GatewayOptions {
  readonly target: string
  readonly provider: ProviderID
  readonly model?: string
  readonly sessionId?: string
  readonly method?: 'GET' | 'POST'
  readonly headers?: Record<string, string>
  readonly body?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export function gatewayHeaders(egress: EgressLike, options: GatewayOptions): Headers {
  const headers = new Headers(options.headers ?? {})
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
  try {
    return await fetch(egress.gatewayEndpoint, {
      method: 'POST',
      headers: gatewayHeaders(egress, options),
      body: options.body ?? '',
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

export function wireVersion(version = 'unknown', channel = 'unknown', name = 'opencode'): string {
  const match = /^(\d+)\.(\d+)/.exec(version)
  const resolved = match !== null && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 18))
    ? version
    : '2.3.0'
  return `opencode/${channel}/${resolved}/${name}`
}

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function shortHash(input: string): Buffer {
  return createHash('sha256').update(input).digest()
}

function openCodeSessionId(seed: string): string {
  const digest = shortHash(seed)
  const timePrefix = digest.subarray(0, 6).toString('hex').slice(0, 12)
  let tail = ''
  for (let i = 0; i < 14; i++) tail += ID_ALPHABET[digest[(6 + i) % digest.length]! % 62]
  return `ses_${timePrefix}${tail}`
}

export function identityFor(
  options: GenerateOptions,
  egress: EgressLike,
  settings: ProviderSettingsLike,
): { sessionId: string; affinity: string; cacheKey: string; headers: Record<string, string> } {
  const rawSession = options.sessionId === undefined ? 'dsh-zen-anonymous-session' : String(options.sessionId)
  const identityEpoch = settings.identityRotation ? egress.identityRotationEpoch : 0
  const fingerprintEpoch = settings.fingerprintRotation ? egress.fingerprintRotationEpoch : 0
  const seed = `${rawSession}\u0000${identityEpoch}\u0000${fingerprintEpoch}`
  const sessionId = openCodeSessionId(seed)
  const affinity = `ses_${shortHash(`${seed}\u0000affinity`).toString('hex')}`.slice(0, 68)
  const cacheKey = /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity
  const headers: Record<string, string> = {
    'x-opencode-session-id': sessionId,
    'x-session-affinity': affinity,
    'x-session-id': affinity,
    'x-opencode-session': affinity,
    'x-opencode-client': 'opencode',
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

export function buildMessages(options: GenerateOptions): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = []
  if (options.system !== undefined && options.system.length > 0) {
    messages.push({ role: 'system', content: options.system })
  }
  for (const message of options.messages) {
    const content = blockText(message.content)
    if (message.role === 'system' || message.role === 'developer') {
      if (content.length > 0) messages.push({ role: 'system', content })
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
  return messages
}

export function buildRequestBody(
  options: GenerateOptions,
  cacheKey: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    messages: buildMessages(options),
    stream: true,
    stream_options: { include_usage: true },
    prompt_cache_key: cacheKey,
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
    body.tool_choice = 'auto'
  }
  if (options.temperature !== undefined) body.temperature = options.temperature
  if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
  if (options.stop !== undefined && options.stop.length > 0) body.stop = options.stop
  if (options.reasoningEffort !== undefined) body.reasoning_effort = String(options.reasoningEffort)
  return body
}

export function buildHeaders(
  provider: ProviderID,
  options: GenerateOptions,
  egress: EgressLike,
  settings: ProviderSettingsLike,
): { headers: Record<string, string>; cacheKey: string; sessionId: string } {
  const identity = identityFor(options, egress, settings)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...identity.headers,
  }
  if (provider === 'opencode-zen') {
    headers['user-agent'] = wireVersion()
  } else {
    headers['HTTP-Referer'] = 'https://opencode.ai/'
    headers['X-Title'] = 'opencode'
  }
  return { headers, cacheKey: identity.cacheKey, sessionId: identity.sessionId }
}

export function classifyError(
  status: number,
  bodyText: string,
  headers: Headers | undefined,
  url: string,
): LlmError {
  let parsed: unknown
  try { parsed = JSON.parse(bodyText) } catch { parsed = undefined }
  const record = parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined
  const errorNode = record?.error
  const errRecord = errorNode !== null && typeof errorNode === 'object'
    ? errorNode as Record<string, unknown>
    : undefined
  const detailParts: string[] = []
  if (typeof errorNode === 'string') detailParts.push(errorNode)
  if (typeof errRecord?.type === 'string') detailParts.push(errRecord.type)
  if (typeof errRecord?.code === 'string' || typeof errRecord?.code === 'number') detailParts.push(String(errRecord.code))
  if (typeof errRecord?.message === 'string') detailParts.push(errRecord.message)
  if (typeof record?.message === 'string') detailParts.push(record.message)
  if (detailParts.length === 0 && bodyText.trim().length > 0) detailParts.push(bodyText.trim().slice(0, 500))
  const detail = detailParts.join(' ').replace(/\s+/g, ' ').trim()
  const message = detail || `Provider returned HTTP ${status}`

  let host = ''
  try { host = new URL(url).hostname.toLowerCase() } catch { host = '' }
  const opencodeHost = host === 'opencode.ai' || host.endsWith('.opencode.ai')
  const freeLimit = opencodeHost && (status === 429 || status === 403)
    && /FreeUsageLimitError/.test(bodyText)
    && !/\b(?:BudgetLimit|GoUsageLimitError)\b/.test(bodyText)
  if (freeLimit) {
    return failureError(message, 'FREE_USAGE_LIMIT', {
      status,
      ...retryAfterFacts(headers, status, bodyText),
    })
  }

  let code: string
  if (status === 429) code = 'RATE_LIMIT'
  else if (status === 402) code = 'QUOTA'
  else if (status === 401) code = 'AUTH'
  else if (status === 403) code = /\b(?:quota|usage limit|budget|credit|balance)\b/i.test(detail) ? 'QUOTA' : 'AUTH'
  else if (status === 408 || status === 504) code = 'TIMEOUT'
  else if (status >= 500) code = 'SERVER'
  else if (status >= 400 && status < 500) {
    code = /context[ _-](?:length|window)|too (?:large|long)|maximum context/i.test(detail)
      ? 'CONTEXT_WINDOW_EXCEEDED'
      : 'INVALID_REQUEST'
  } else code = `HTTP_${status}`
  return failureError(message, code, {
    status,
    ...retryAfterFacts(headers, status, bodyText),
  })
}

function retryAfterFacts(
  headers: Headers | undefined,
  status: number,
  bodyText: string,
): { providerRetryAfterMs?: number } {
  const retryAfter = headers?.get('retry-after')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) return { providerRetryAfterMs: seconds * 1000 }
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date)) {
      const delay = date - Date.now()
      if (delay > 0) return { providerRetryAfterMs: delay }
    }
  }
  if (status === 429) {
    const match = /(?:retry|try again).*?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?)/i.exec(bodyText)
    if (match) {
      const amount = Number(match[1])
      const unit = match[2]!.toLowerCase()
      const multiplier = unit === 'ms' || unit.startsWith('millisecond') ? 1
        : unit.startsWith('m') && !unit.startsWith('ms') ? 60_000
          : 1000
      if (Number.isFinite(amount) && amount > 0) return { providerRetryAfterMs: amount * multiplier }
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
    for (const rawCall of d.tool_calls) {
      if (rawCall === null || typeof rawCall !== 'object') continue
      const call = rawCall as Record<string, unknown>
      const toolIndex = typeof call.index === 'number' ? call.index : state.tools.size
      const fn = call.function !== null && typeof call.function === 'object'
        ? call.function as Record<string, unknown>
        : undefined
      let tool = state.tools.get(toolIndex)
      if (tool === undefined) {
        const blockIndex = state.nextIndex++
        const id = typeof call.id === 'string' && call.id.length > 0 ? call.id : `call_${toolIndex}`
        const name = typeof fn?.name === 'string' ? fn.name : ''
        tool = { blockIndex, id, name, arguments: '' }
        state.tools.set(toolIndex, tool)
        state.blocks.push({ index: blockIndex, block: { type: 'tool-call', id: id as ToolCallBlock['id'], name, arguments: '' } })
        chunks.push({ type: 'block-start', index: blockIndex, blockType: 'tool-call' })
        chunks.push({
          type: 'tool-call-delta',
          index: blockIndex,
          id: tool.id as ToolCallBlock['id'],
          ...(name.length > 0 ? { name } : {}),
          argumentsDelta: '',
        })
      }
      if (typeof call.id === 'string' && call.id.length > 0) tool.id = call.id
      const namePart = typeof fn?.name === 'string' ? fn.name : undefined
      if (namePart !== undefined && namePart.length > 0) tool.name = namePart
      const argPart = typeof fn?.arguments === 'string' ? fn.arguments : ''
      if (argPart.length > 0) tool.arguments += argPart
      if (content === undefined && reasoning === undefined) state.hadOutput = true
      const entry = state.blocks.find(block => block.index === tool.blockIndex)
      if (entry) entry.block = {
        type: 'tool-call',
        id: tool.id as ToolCallBlock['id'],
        name: tool.name,
        arguments: tool.arguments,
      }
      chunks.push({
        type: 'tool-call-delta',
        index: tool.blockIndex,
        id: tool.id as ToolCallBlock['id'],
        ...(namePart !== undefined && namePart.length > 0 ? { name: namePart } : {}),
        argumentsDelta: argPart,
      })
    }
  }
}

function parseUsage(raw: Record<string, unknown>): TokenUsage | undefined {
  const prompt = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined
  const completion = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : undefined
  if (prompt === undefined && completion === undefined) return undefined
  const total = typeof raw.total_tokens === 'number' ? raw.total_tokens : undefined
  const promptDetails = raw.prompt_tokens_details !== null && typeof raw.prompt_tokens_details === 'object'
    ? raw.prompt_tokens_details as Record<string, unknown> : undefined
  const completionDetails = raw.completion_tokens_details !== null && typeof raw.completion_tokens_details === 'object'
    ? raw.completion_tokens_details as Record<string, unknown> : undefined
  const cached = typeof promptDetails?.cached_tokens === 'number' ? promptDetails.cached_tokens : 0
  const reasoning = typeof completionDetails?.reasoning_tokens === 'number' ? completionDetails.reasoning_tokens : 0
  const usage: TokenUsage = {
    inputTokens: Math.max(0, (prompt ?? 0) - cached),
    outputTokens: completion ?? 0,
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
  return usage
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
      if (record.error !== undefined) {
        const raw = JSON.stringify(record)
        throw classifyError(429, raw, response.headers, options.target)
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

    for (const entry of state.blocks) {
      yield { type: 'block-end', index: entry.index, block: entry.block }
    }
    if (!state.hadOutput && state.blocks.length === 0) {
      throw failureError('Provider returned an empty response', 'EMPTY_RESPONSE')
    }
    if (state.finishReason === 'content_filter') {
      throw failureError('Provider refused the request content', 'CONTENT_REFUSED')
    }
    if (state.usage !== undefined) yield { type: 'usage', usage: state.usage }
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
