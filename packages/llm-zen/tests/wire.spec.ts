import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, LlmError, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_MAX_COMPLETION_TOKENS,
  DEFAULT_OPENCODE_PROJECT_ID,
  OPENCODE_USER_AGENT,
  buildHeaders,
  buildMessages,
  buildRequestBody,
  classifyError,
  classifyErrorPayload,
  gatewayFetch,
  gatewayHeaders,
  identityFor,
  streamChatCompletion,
  wireVersion,
  withPromptEnv,
  type EgressLike,
  type ProviderSettingsLike,
} from '../src/wire.js'
import { KILO_FREE_MODEL_ID, KILO_RECORD, ZenCatalog, parseZenModel } from '../src/catalog.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

function settings(overrides: Partial<ProviderSettingsLike> = {}): ProviderSettingsLike {
  return {
    enabled: true,
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    catalogRefreshMinutes: 60,
    streamFirstByteMs: 5_000,
    streamIdleMs: 5_000,
    toolWaitMs: 5_000,
    identityRotation: false,
    fingerprintRotation: false,
    ...overrides,
  }
}

function egress(overrides: Partial<EgressLike> = {}): EgressLike {
  return {
    gatewayEndpoint: 'http://127.0.0.1:3456',
    gatewayToken: 'token',
    identityRotationEpoch: 0,
    fingerprintRotationEpoch: 0,
    providerSettings: () => settings(),
    ...overrides,
  }
}

function generate(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: 'opencode-zen',
    model: 'big-pickle',
    messages: [
      { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ] as never,
    ...overrides,
  }
}

function sseResponse(events: unknown[], headers: Record<string, string> = {}): Response {
  const body = events.map(event => typeof event === 'string'
    ? `data: ${event}\n\n`
    : `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } })
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

describe('identity and request shaping', () => {
  it('derives stable OpenCode-shaped identities and rotates only when enabled', () => {
    const base = identityFor(generate({ sessionId: 'session-1' as never }), egress(), settings())
    const again = identityFor(generate({ sessionId: 'session-1' as never }), egress(), settings())
    expect(base.sessionId).toMatch(/^ses_[0-9a-zA-Z]+$/)
    expect(base.sessionId).toBe(again.sessionId)
    expect(base.headers['x-opencode-session']).toBe(base.sessionId)
    expect(base.headers['x-opencode-session-id']).toBe(base.sessionId)
    expect(base.headers['x-session-affinity']).toBe(base.sessionId)
    expect(base.headers['x-session-id']).toBe(base.sessionId)
    expect(base.headers['x-opencode-client']).toBe('cli')
    expect(base.headers['x-opencode-project']).toBe(DEFAULT_OPENCODE_PROJECT_ID)

    const rotated = identityFor(
      generate({ sessionId: 'session-1' as never }),
      egress({ identityRotationEpoch: 1 }),
      settings({ identityRotation: true }),
    )
    expect(rotated.sessionId).not.toBe(base.sessionId)
    expect(rotated.affinity).toBe(rotated.sessionId)
    expect(identityFor(
      generate({ sessionId: 'session-1' as never }),
      egress({ identityRotationEpoch: 1 }),
      settings({ identityRotation: false }),
    ).sessionId).toBe(base.sessionId)
  })

  it('emits optional project and parent routing headers', () => {
    const identity = identityFor({
      ...generate({ sessionId: 's' as never }),
      projectID: 'proj',
      parentSessionId: 'parent',
    } as never, egress(), settings())
    expect(identity.headers['x-opencode-project']).toBe(DEFAULT_OPENCODE_PROJECT_ID)
    expect(identity.headers['x-opencode-parent-session-id']).toMatch(/^ses_[0-9a-zA-Z]+$/)
    expect(identity.headers['x-parent-session-id']).toBe(identity.headers['x-opencode-parent-session-id'])

    const valid = identityFor({
      ...generate({ sessionId: 's' as never }),
      projectID: '0123456789abcdef0123456789abcdef01234567',
    } as never, egress(), settings())
    expect(valid.headers['x-opencode-project']).toBe('0123456789abcdef0123456789abcdef01234567')
    const global = identityFor({
      ...generate({ sessionId: 's' as never }),
      projectID: 'global',
    } as never, egress(), settings())
    expect(global.headers['x-opencode-project']).toBe('global')
  })

  it('sets the OpenCode wire user-agent and Kilo attribution headers', () => {
    expect(wireVersion()).toBe('opencode/prod/2.3.0/cli')
    expect(OPENCODE_USER_AGENT).toBe('opencode/prod/2.3.0/cli')
    const options = generate({ sessionId: 's' as never })
    const zen = buildHeaders('opencode-zen', options, egress(), settings(), {
      accessToken: 'oauth-token', orgId: 'org_123',
    })
    expect(zen.headers['user-agent']).toBe('opencode/prod/2.3.0/cli')
    expect(zen.headers['content-type']).toBe('application/json')
    expect(zen.headers.authorization).toBe('Bearer oauth-token')
    expect(zen.headers['x-opencode-org-id']).toBe('org_123')
    expect(zen.headers['HTTP-Referer']).toBeUndefined()

    const kilo = buildHeaders('kilo-free', options, egress(), settings())
    expect(kilo.headers['HTTP-Referer']).toBe('https://opencode.ai/')
    expect(kilo.headers['X-Title']).toBe('opencode')
  })

  it('injects the env prompt block into explicit and leading system messages', () => {
    expect(withPromptEnv('base', '/workspace')).toBe('base\n\n<env>\n  Working directory: /workspace\n</env>')
    expect(withPromptEnv('base\n<env>\n  Working directory: /x\n</env>', '/workspace'))
      .toBe('base\n<env>\n  Working directory: /x\n</env>')
    const leading = buildMessages(generate({
      system: undefined,
      messages: [
        { id: 's1', role: 'system', content: [{ type: 'text', text: 'loop system' }] },
        { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ] as never,
    }), { workingDirectory: '/workspace' })
    expect(leading).toEqual([
      { role: 'system', content: 'loop system\n\n<env>\n  Working directory: /workspace\n</env>' },
      { role: 'user', content: 'hi' },
    ])
    const noSystem = buildMessages(generate({ messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never }), { workingDirectory: '/workspace' })
    expect(noSystem[0]).toEqual({ role: 'system', content: '<env>\n  Working directory: /workspace\n</env>' })
  })

  it('maps messages, tools, and sampling options to OpenAI chat completions', () => {
    const messages = buildMessages(generate({
      system: 'system prompt',
      messages: [
        { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        {
          id: 'a1', role: 'assistant', content: [
            { type: 'tool-call', id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
          ],
        },
        { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'result' }] },
      ] as never,
    }), { workingDirectory: '/workspace' })
    expect(messages).toEqual([
      { role: 'system', content: 'system prompt\n\n<env>\n  Working directory: /workspace\n</env>' },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'result' },
    ])

    const body = buildRequestBody(generate({
      model: KILO_FREE_MODEL_ID,
      temperature: 0.2,
      maxTokens: 128,
      stop: ['STOP'],
      reasoningEffort: 'high' as never,
      tools: [{
        name: 'lookup',
        description: 'Lookup',
        parameters: { type: 'object', properties: {} },
      } as never],
    }), { workingDirectory: '/workspace' })
    expect(Object.keys(body)).toEqual([
      'model', 'messages', 'tools', 'stream', 'stream_options',
      'max_completion_tokens', 'reasoning_effort', 'temperature', 'stop',
    ])
    expect(body).toMatchObject({
      model: KILO_FREE_MODEL_ID,
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 128,
      temperature: 0.2,
      stop: ['STOP'],
      reasoning_effort: 'high',
    })
    expect(body.prompt_cache_key).toBeUndefined()
    expect(body.tool_choice).toBeUndefined()
    expect(body.max_tokens).toBeUndefined()
    expect(body.tools).toEqual([{
      type: 'function',
      function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: {} } },
    }])
    const defaultBody = buildRequestBody(generate({ model: 'big-pickle' }), { workingDirectory: '/workspace' })
    expect(defaultBody.max_completion_tokens).toBe(DEFAULT_MAX_COMPLETION_TOKENS)
    expect(defaultBody.reasoning_effort).toBeUndefined()
  })
})

describe('gateway fetch', () => {
  it('moves provider auth to the upstream field and replaces it with the gateway token', () => {
    const headers = gatewayHeaders(egress(), {
      target: 'https://opencode.ai/inference/openai/v1/chat/completions',
      provider: 'opencode-zen',
      model: 'deepseek-v4.1-flash-free',
      sessionId: 'session tag/1',
      headers: {
        authorization: 'Bearer provider-token',
        'x-zen-upstream-authorization': 'Bearer spoofed',
        'x-other': 'keep',
      },
    })
    expect(headers.get('authorization')).toBe('Bearer token')
    expect(headers.get('x-zen-upstream-authorization')).toBe('Bearer provider-token')
    expect(headers.get('x-zen-target')).toBe('https://opencode.ai/inference/openai/v1/chat/completions')
    expect(headers.get('x-zen-provider')).toBe('opencode-zen')
    expect(headers.get('x-zen-model')).toBe('deepseek-v4.1-flash-free')
    expect(headers.get('x-zen-session')).toBe('session tag/1')
    expect(headers.get('x-other')).toBe('keep')
  })

  it('sends GET/HEAD without a body and surfaces gateway failures', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response('ok', { status: 200 })
    }))
    const response = await gatewayFetch(egress(), { target: 'https://opencode.ai/zen/v1/models', provider: 'opencode-zen', method: 'GET' })
    expect(response.ok).toBe(true)
    expect(calls[0]!.init.method).toBe('GET')
    expect(calls[0]!.init.body).toBeUndefined()
    expect((calls[0]!.init.headers as Headers).get('authorization')).toBe('Bearer token')

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('nope') }))
    await expect(gatewayFetch(egress(), { target: 'https://opencode.ai', provider: 'opencode-zen' }))
      .rejects.toMatchObject({ failure: { code: 'TRANSPORT' } })
  })
})

describe('error classification', () => {
  it('classifies OpenCode FreeUsageLimitError and ignores account quota siblings', () => {
    const limit = classifyError(429, '{"error":{"type":"FreeUsageLimitError","message":"free limit"}}', new Headers({ 'retry-after': '5' }), 'https://opencode.ai/zen/v1/chat/completions')
    expect(limit.failure).toMatchObject({ code: 'FREE_USAGE_LIMIT', status: 429, providerRetryAfterMs: 5_000 })
    expect(limit.failure.message).toContain('not unlimited')
    expect(limit.failure.message).toContain('/warp')
    expect(limit.failure.message).toContain('/tor')
    expect(limit.failure.message).toContain('/autoswitch on')

    const inBand: LlmError = classifyErrorPayload({ error: { type: 'FreeUsageLimitError', message: 'limit' } }, new Headers(), 'https://api.opencode.ai/zen/v1/chat/completions')
    expect(inBand.failure.code).toBe('FREE_USAGE_LIMIT')

    const budget = classifyError(429, '{"error":{"type":"BudgetLimit","message":"BudgetLimit"}}', new Headers(), 'https://opencode.ai/zen/v1/chat/completions')
    expect(budget.failure.code).toBe('RATE_LIMIT')

    const kilo = classifyError(429, '{"error":{"type":"FreeUsageLimitError"}}', new Headers(), 'https://api.kilo.ai/api/gateway/chat/completions')
    expect(kilo.failure.code).toBe('RATE_LIMIT')
  })

  it('parses retry-after-ms, reset duration phrases, and retry-after dates', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2027-01-02T04:02:50.000Z'))
      const body = '{"error":{"type":"FreeUsageLimitError","message":"free limit"}}'
      const millis = classifyError(429, body, new Headers({ 'retry-after-ms': '4459000', 'retry-after': '10' }), 'https://opencode.ai/inference/openai/v1/chat/completions')
      expect(millis.failure).toMatchObject({ code: 'FREE_USAGE_LIMIT', providerRetryAfterMs: 4_459_000 })

      const phrase = classifyError(429, '{"error":{"type":"FreeUsageLimitError","message":"Resets in 1h 15m."}}', new Headers(), 'https://opencode.ai/inference/openai/v1/chat/completions')
      expect(phrase.failure).toMatchObject({ code: 'FREE_USAGE_LIMIT', providerRetryAfterMs: 4_500_000 })

      const date = classifyError(429, body, new Headers({ 'retry-after': new Date(Date.now() + 30_000).toUTCString() }), 'https://opencode.ai/inference/openai/v1/chat/completions')
      expect(date.failure).toMatchObject({ code: 'FREE_USAGE_LIMIT', providerRetryAfterMs: 30_000 })

      const generic = classifyError(429, '{"error":{"type":"RateLimitError","message":"try again in 250ms"}}', new Headers(), 'https://opencode.ai/inference/openai/v1/chat/completions')
      expect(generic.failure).toMatchObject({ code: 'RATE_LIMIT', providerRetryAfterMs: 250 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('maps common HTTP and in-band failures to stable codes', () => {
    expect(classifyError(401, 'unauthorized', new Headers(), 'https://opencode.ai').failure.code).toBe('AUTH')
    expect(classifyError(402, 'quota exceeded', new Headers(), 'https://opencode.ai').failure.code).toBe('QUOTA')
    expect(classifyError(403, 'forbidden', new Headers(), 'https://opencode.ai').failure.code).toBe('AUTH')
    expect(classifyError(400, 'maximum context length exceeded', new Headers(), 'https://opencode.ai').failure.code).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(classifyError(500, 'server error', new Headers(), 'https://opencode.ai').failure.code).toBe('SERVER')
    expect(classifyError(404, 'missing', new Headers(), 'https://opencode.ai').failure.code).toBe('INVALID_REQUEST')
    expect(classifyError(422, 'weird', new Headers(), 'https://opencode.ai').failure.code).toBe('INVALID_REQUEST')
    expect(classifyErrorPayload({ error: { status: 504, message: 'timeout' } }, undefined, 'https://opencode.ai').failure.code).toBe('TIMEOUT')
  })
})

describe('chat stream translation', () => {
  const options = {
    provider: 'opencode-zen' as const,
    target: 'https://opencode.ai/zen/v1/chat/completions',
    model: 'big-pickle',
    sessionId: 's',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    firstByteMs: 5_000,
    idleMs: 5_000,
  }

  it('streams reasoning, text, tool calls, usage, and finish in protocol order', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      { choices: [{ delta: { reasoning_content: 'think' } }] },
      { choices: [{ delta: { content: 'hi' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get', arguments: '{"a":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] },
      {
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
          prompt_tokens_details: { cached_tokens: 2 },
          completion_tokens_details: { reasoning_tokens: 1 },
        },
      },
      '[DONE]',
    ])))
    const noteTokens = vi.fn()
    const chunks = await collect(streamChatCompletion({ ...options, egress: egress({ noteTokens }) }))
    expect(chunks.map(chunk => chunk.type)).toEqual([
      'block-start', 'reasoning-delta',
      'block-start', 'text-delta',
      'block-start', 'tool-call-delta', 'tool-call-delta',
      'block-end', 'block-end', 'block-end',
      'usage', 'finish',
    ])
    expect(chunks.find(chunk => chunk.type === 'tool-call-delta')).toMatchObject({ name: 'get', argumentsDelta: '{"a":' })
    expect(chunks.find(chunk => chunk.type === 'usage')).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 8, outputTokens: 5, totalTokens: 15,
        cacheReadTokens: 2, reasoningTokens: 1,
      },
    })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(noteTokens).toHaveBeenCalledTimes(1)
    expect(noteTokens).toHaveBeenCalledWith(15)
  })

  it('calls noteTokens once with zero when usage is absent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ])))
    const noteTokens = vi.fn()
    const chunks = await collect(streamChatCompletion({ ...options, egress: egress({ noteTokens }) }))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(noteTokens).toHaveBeenCalledTimes(1)
    expect(noteTokens).toHaveBeenCalledWith(0)
  })

  it('throws before terminal block-end on content_filter', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      { choices: [{ delta: { content: 'partial' } }] },
      { choices: [{ delta: {}, finish_reason: 'content_filter' }] },
    ])))
    const chunks: StreamChunk[] = []
    await expect((async () => {
      for await (const chunk of streamChatCompletion({ ...options, egress: egress() })) chunks.push(chunk)
    })()).rejects.toMatchObject({ failure: { code: 'CONTENT_REFUSED' } })
    expect(chunks.some(chunk => chunk.type === 'block-end')).toBe(false)
  })

  it('classifies in-band SSE errors, malformed events, and empty streams', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      { error: { type: 'FreeUsageLimitError', message: 'limit' } },
    ])))
    await expect(collect(streamChatCompletion({ ...options, egress: egress() })))
      .rejects.toMatchObject({ failure: { code: 'FREE_USAGE_LIMIT' } })

    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(['{not json'])))
    await expect(collect(streamChatCompletion({ ...options, egress: egress() })))
      .rejects.toMatchObject({ failure: { code: 'INVALID_RESPONSE' } })

    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([{ choices: [{ delta: {}, finish_reason: 'stop' }] }])))
    await expect(collect(streamChatCompletion({ ...options, egress: egress() })))
      .rejects.toMatchObject({ failure: { code: 'EMPTY_RESPONSE' } })
  })

  it('surfaces HTTP failures with classified codes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'limit' } }),
      { status: 429, headers: { 'content-type': 'application/json' } },
    )))
    await expect(collect(streamChatCompletion({ ...options, egress: egress() })))
      .rejects.toMatchObject({ failure: { code: 'FREE_USAGE_LIMIT', status: 429 } })
  })
})

describe('catalog', () => {
  it('parses free chat-completion models and filters paid or non-chat entries', () => {
    expect(parseZenModel({
      id: 'foo-free', name: 'Foo', limit: { context: 1000, output: 200 },
      capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
    })).toEqual({
      id: 'foo-free', name: 'Foo', contextWindow: 1000, maxTokens: 200, reasoningEfforts: ['low', 'high'],
    })
    expect(parseZenModel({ id: 'paid', cost: { text: { input: { price: 1 }, output: { price: 2 } } } })).toBeUndefined()
    expect(parseZenModel({ id: 'embed-free', type: 'embedding' })).toBeUndefined()
    expect(parseZenModel({ id: 'x-free', api: { 'chat-completions': {} } })).toMatchObject({ id: 'x-free' })
    expect(parseZenModel(null)).toBeUndefined()
  })

  it('fetches the catalog lazily, caches it, and retains the last good list on failure', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'foo-free', name: 'Foo', limit: { context: 1000, output: 200 } },
        { id: 'paid', cost: { text: { input: { price: 1 } } } },
        { id: 'foo-free', name: 'Duplicate' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    let now = 1_000
    const onChanged = vi.fn()
    const catalog = new ZenCatalog({
      egress: () => egress(),
      baseUrl: () => 'https://opencode.ai/inference/openai/v1/',
      refreshMinutes: () => 60,
      now: () => now,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      credential: () => ({ accessToken: 'oauth-token', orgId: 'org_123' }),
      onChanged,
    })
    expect((await catalog.list()).map(record => record.id)).toEqual(['foo-free'])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect((fetchImpl.mock.calls[0] as unknown as unknown[])[0]).toBe('https://opencode.ai/inference/openai/v1/models')
    const catalogInit = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(catalogInit.method).toBe('GET')
    const catalogHeaders = catalogInit.headers as Record<string, string>
    expect(catalogHeaders.authorization).toBe('Bearer oauth-token')
    expect(catalogHeaders['x-opencode-org-id']).toBe('org_123')
    expect(catalogHeaders['user-agent']).toBe('opencode/prod/2.3.0/cli')
    expect(catalogHeaders['x-opencode-project']).toBe(DEFAULT_OPENCODE_PROJECT_ID)
    expect(catalogHeaders['x-opencode-client']).toBe('cli')
    expect(onChanged).toHaveBeenCalledTimes(1)

    now += 30_000
    await catalog.list()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 3_600_000
    fetchImpl.mockRejectedValueOnce(new Error('offline'))
    expect(await catalog.refresh()).toBe(false)
    expect((await catalog.list()).map(record => record.id)).toEqual(['foo-free'])
    expect(KILO_RECORD.id).toBe(KILO_FREE_MODEL_ID)
  })
})
