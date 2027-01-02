/** dsh-zen-llm plugin entry: OpenCode Zen free models and Kilo Free on ctx.llm. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { ZenAdapter, type ZenAdapterOptions } from './adapter.js'
import { ZenCatalog } from './catalog.js'
import type { EgressLike, ProviderID } from './wire.js'

export { ZenAdapter, ZEN_RETRY_POLICY, MANAGED_PROVIDERS } from './adapter.js'
export {
  KILO_FREE_MODEL_ID,
  KILO_RECORD,
  ZEN_FALLBACK_MODELS,
  ZenCatalog,
  catalogHeaders,
  parseZenModel,
  toModelInfo,
  reasoningInfo,
} from './catalog.js'
export {
  DEFAULT_MAX_COMPLETION_TOKENS,
  DEFAULT_OPENCODE_PROJECT_ID,
  OPENCODE_USER_AGENT,
  buildHeaders,
  buildMessages,
  buildRequestBody,
  classifyError,
  classifyErrorPayload,
  failureError,
  gatewayFetch,
  gatewayHeaders,
  identityFor,
  mintSessionId,
  streamChatCompletion,
  wireVersion,
  withPromptEnv,
} from './wire.js'
export {
  ZenCredentialError,
  loadOpenCodeCredential,
  resolveOpenCodeDbPath,
} from './credentials.js'
export type { OpenCodeCredential, CredentialLookupOptions, ZenCredentialErrorCode } from './credentials.js'
export type { EgressLike, ProviderID, ProviderSettingsLike, GatewayOptions, ChatStreamOptions, IdentityOptions } from './wire.js'

export const name = 'llm-zen'
export const inject = ['llm', 'zenEgress']

/** Provider plugin has no independent configuration; dsh-zen-egress owns live settings. */
export interface Config {}
export const Config = z.object({})

function egressOf(ctx: Context): EgressLike {
  const value = (ctx as unknown as { zenEgress?: EgressLike }).zenEgress
  if (value === undefined) throw new Error('zenEgress service is not available')
  return value
}

/**
 * Register the managed free-model routes and keep them in sync with live settings.
 * @param ctx - plugin context with `llm` and `zenEgress`.
 * @param _config - empty validated plugin configuration.
 */
export function apply(ctx: Context, _config: Config): void {
  const catalog = new ZenCatalog({
    egress: () => egressOf(ctx),
    baseUrl: () => egressOf(ctx).providerSettings('opencode-zen').baseUrl,
    refreshMinutes: () => egressOf(ctx).providerSettings('opencode-zen').catalogRefreshMinutes,
    onChanged: () => { ctx.emit('llm/models-updated', 'opencode-zen') },
  })
  const adapterOptions: ZenAdapterOptions = { egress: () => egressOf(ctx), catalog }
  const adapter = new ZenAdapter(adapterOptions)
  let registration: ReturnType<Context['llm']['registerAdapter']> | undefined

  const enabledProviders = (): ProviderID[] => {
    const egress = egressOf(ctx)
    const providers: ProviderID[] = []
    if (egress.providerSettings('opencode-zen').enabled) providers.push('opencode-zen')
    if (egress.providerSettings('kilo-free').enabled) providers.push('kilo-free')
    return providers
  }

  const sync = (): void => {
    const providers = enabledProviders()
    if (registration !== undefined) {
      registration.replace(providers)
    } else if (providers.length > 0) {
      registration = ctx.llm.registerAdapter(providers, adapter)
    }
  }

  sync()
  ctx.on('loader/volatile-update', () => {
    try { sync() } catch (error) {
      ctx.logger.warn(`llm-zen: could not update provider registrations: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  const timer = setInterval(() => {
    try {
      if (egressOf(ctx).providerSettings('opencode-zen').enabled) {
        void catalog.backgroundRefresh().catch(() => undefined)
      }
    } catch { /* service may be disposing */ }
  }, 60_000)
  timer.unref?.()
  ctx.effect(() => () => { clearInterval(timer) }, 'llm-zen: catalog refresh')
}

export default { name, inject, Config, apply }
