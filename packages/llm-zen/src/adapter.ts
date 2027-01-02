/** DSH LLM adapter for OpenCode Zen free models and Kilo Free. */
import {
  LlmAdapter,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  KILO_FREE_MODEL_ID,
  KILO_RECORD,
  ZenCatalog,
  baseUrlForCompletion,
  reasoningInfo,
  toModelInfo,
  type ZenModelRecord,
} from './catalog.js'
import {
  buildHeaders,
  buildRequestBody,
  failureError,
  streamChatCompletion,
  type EgressLike,
  type ProviderID,
} from './wire.js'
import { loadOpenCodeCredential, ZenCredentialError, type OpenCodeCredential } from './credentials.js'

export const MANAGED_PROVIDERS: readonly ProviderID[] = ['opencode-zen', 'kilo-free']

export interface ZenAdapterOptions {
  readonly egress: () => EgressLike
  readonly catalog: ZenCatalog
}

export const ZEN_RETRY_POLICY: ResolvedRetryPolicy = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 1,
  retryableCodes: [
    'FREE_USAGE_LIMIT',
    'EMPTY_RESPONSE',
    'RATE_LIMIT',
    'SERVER',
    'TIMEOUT',
    'TRANSPORT',
  ],
}, 'llm-zen provider retryPolicy')

export class ZenAdapter extends LlmAdapter {
  constructor(private readonly options: ZenAdapterOptions) {
    super()
  }

  private settings(provider: ProviderID) {
    return this.options.egress().providerSettings(provider)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    if (provider === 'opencode-zen') return { id: provider, name: 'OpenCode Zen Free' }
    if (provider === 'kilo-free') return { id: provider, name: 'Kilo Free' }
    return { id: provider, name: provider }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return provider === 'opencode-zen' || provider === 'kilo-free' ? ZEN_RETRY_POLICY : undefined
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider === 'opencode-zen') {
      const settings = this.settings('opencode-zen')
      if (!settings.enabled) return []
      const records = await this.options.catalog.list()
      return records.map(record => toModelInfo('opencode-zen', record))
    }
    if (provider === 'kilo-free') {
      if (!this.settings('kilo-free').enabled) return []
      return [toModelInfo('kilo-free', KILO_RECORD)]
    }
    return []
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (provider === 'opencode-zen') {
      const record = await this.options.catalog.find(model)
      const fallback: ZenModelRecord = record ?? {
        id: model,
        name: model,
        contextWindow: 200_000,
        maxTokens: 32_000,
      }
      return resolved(provider, fallback)
    }
    if (provider === 'kilo-free') {
      if (model !== KILO_FREE_MODEL_ID) {
        throw failureError(`Kilo Free has no model "${model}"`, 'UNKNOWN_MODEL')
      }
      return resolved(provider, KILO_RECORD)
    }
    throw failureError(`unknown managed provider "${provider}"`, 'NO_ADAPTER')
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const provider = options.provider as ProviderID
    if (provider !== 'opencode-zen' && provider !== 'kilo-free') {
      throw failureError(`unknown managed provider "${provider}"`, 'NO_ADAPTER')
    }
    const settings = this.settings(provider)
    if (!settings.enabled) {
      throw failureError(`Provider "${provider}" is disabled in dsh-zen settings.`, 'INVALID_CONFIG')
    }
    if (provider === 'kilo-free' && options.model !== KILO_FREE_MODEL_ID) {
      throw failureError(`Kilo Free has no model "${options.model}"`, 'UNKNOWN_MODEL')
    }
    if (provider === 'opencode-zen') {
      const record = await this.options.catalog.find(options.model)
      const efforts = record?.reasoningEfforts
      if (options.reasoningEffort !== undefined && efforts !== undefined
        && !efforts.includes(String(options.reasoningEffort))) {
        throw failureError(
          `Model "${options.model}" does not support reasoning effort "${String(options.reasoningEffort)}"`,
          'UNSUPPORTED_REASONING_EFFORT',
        )
      }
    }
    const egress = this.options.egress()
    let credential: OpenCodeCredential | undefined
    if (provider === 'opencode-zen') {
      try {
        credential = loadOpenCodeCredential()
      } catch (error) {
        if (error instanceof ZenCredentialError) {
          throw failureError(error.message, error.code)
        }
        throw failureError(
          `Could not load the OpenCode OAuth credential: ${error instanceof Error ? error.message : String(error)}`,
          'ZEN_AUTH_INVALID',
        )
      }
    }
    const headers = buildHeaders(provider, options, egress, settings, credential)
    const body = buildRequestBody(options)
    const target = baseUrlForCompletion(settings)
    const sessionId = options.sessionId === undefined ? headers.sessionId : String(options.sessionId)
    yield* streamChatCompletion({
      egress,
      provider,
      target,
      model: options.model,
      sessionId,
      headers: headers.headers,
      body: JSON.stringify(body),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      firstByteMs: settings.streamFirstByteMs,
      idleMs: settings.streamIdleMs,
    })
  }
}

function resolved(provider: ProviderID, record: ZenModelRecord): LlmResolvedModelInfo {
  const reasoning = reasoningInfo(record)
  return {
    ...toModelInfo(provider, record),
    ...(record.contextWindow !== undefined ? { context: { contextWindow: record.contextWindow } } : {}),
    ...(record.maxTokens !== undefined ? { defaultMaxTokens: record.maxTokens } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  }
}
