/** OpenCode Zen free-model discovery, filtering, cache, and fallback catalog. */
import type { LlmModelInfo, LlmModelReasoningInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { EgressLike, ProviderID } from './wire.js'
import {
  DEFAULT_OPENCODE_PROJECT_ID,
  OPENCODE_USER_AGENT,
  failureError,
  gatewayFetch,
} from './wire.js'
import { loadOpenCodeCredential, type OpenCodeCredential } from './credentials.js'

export interface ZenModelRecord {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly reasoningEfforts?: readonly string[]
}

export const ZEN_FALLBACK_MODELS: readonly ZenModelRecord[] = [
  { id: 'big-pickle', name: 'Big Pickle', contextWindow: 200_000, maxTokens: 32_000 },
  { id: 'mimo-v2.6-flash-free', name: 'MiMo-V2.6-Flash Free', contextWindow: 200_000, maxTokens: 32_000 },
  {
    id: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free',
    contextWindow: 200_000, maxTokens: 32_000, reasoningEfforts: ['low', 'high', 'max'],
  },
  {
    id: 'iceman-free', name: 'Iceman Free',
    contextWindow: 262_144, maxTokens: 131_072, reasoningEfforts: ['low', 'medium', 'high'],
  },
  {
    id: 'nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL Free',
    contextWindow: 1_048_576, maxTokens: 131_072, reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning Free',
    contextWindow: 262_144, maxTokens: 262_144, reasoningEfforts: ['low', 'medium', 'high'],
  },
  {
    id: 'hy4-flash-free', name: 'Hy4.1 Flash Free',
    contextWindow: 1_048_576, maxTokens: 65_536, reasoningEfforts: ['low', 'high'],
  },
  {
    id: 'flint-v1.1-free', name: 'Flint 1.1 Free',
    contextWindow: 262_144, maxTokens: 262_144, reasoningEfforts: ['low', 'medium', 'high'],
  },
  {
    id: 'crux-alpha-free', name: 'Crux-Alpha Free',
    contextWindow: 1_048_576, maxTokens: 131_072, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
]

export const KILO_FREE_MODEL_ID = 'kilo-auto/free'
export const KILO_RECORD: ZenModelRecord = {
  id: KILO_FREE_MODEL_ID,
  name: 'Kilo Free',
  description: 'Keyless Kilo gateway free route',
  contextWindow: 256_000,
  maxTokens: 32_768,
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function parseCostIsFree(model: Record<string, unknown>): boolean {
  const cost = recordOf(model.cost)
  const text = recordOf(cost?.text)
  const input = recordOf(text?.input)
  const output = recordOf(text?.output)
  const inputPrice = numberField(input?.price)
  const outputPrice = numberField(output?.price)
  if (inputPrice !== undefined || outputPrice !== undefined) {
    return (inputPrice ?? 0) === 0 && (outputPrice ?? 0) === 0
  }
  const id = stringField(model.id) ?? ''
  return id.endsWith('-free') || id === 'big-pickle'
}

function parseReasoning(model: Record<string, unknown>): readonly string[] | undefined {
  const capabilities = recordOf(model.capabilities)
  const reasoning = recordOf(capabilities?.reasoning)
  if (reasoning === undefined) return undefined
  const supported = reasoning.supported
  if (supported === false) return undefined
  const efforts = Array.isArray(reasoning.effort)
    ? reasoning.effort.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : []
  if (efforts.length > 0) return efforts
  if (supported === true || reasoning.toggle === true) return ['low', 'medium', 'high']
  return undefined
}

export function parseZenModel(raw: unknown): ZenModelRecord | undefined {
  const model = recordOf(raw)
  if (model === undefined) return undefined
  const id = stringField(model.id)
  if (id === undefined) return undefined
  const type = stringField(model.type)
  if (type !== undefined && type !== 'chat') return undefined
  const api = recordOf(model.api)
  if (api !== undefined && recordOf(api['chat-completions']) === undefined) return undefined
  if (!parseCostIsFree(model)) return undefined
  const limit = recordOf(model.limit)
  const name = stringField(model.name) ?? id
  const description = stringField(model.description)
  const reasoningEfforts = parseReasoning(model)
  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(numberField(limit?.context) !== undefined ? { contextWindow: numberField(limit?.context)! } : {}),
    ...(numberField(limit?.output) !== undefined ? { maxTokens: numberField(limit?.output)! } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}

export function toModelInfo(provider: ProviderID, record: ZenModelRecord): LlmModelInfo {
  return {
    provider,
    id: record.id,
    name: record.name,
    ...(record.description !== undefined ? { description: record.description } : {}),
    inputModalities: ['text'],
  }
}

export function reasoningInfo(record: ZenModelRecord): LlmModelReasoningInfo | undefined {
  if (record.reasoningEfforts === undefined || record.reasoningEfforts.length === 0) return undefined
  return {
    efforts: record.reasoningEfforts.map(effort => ({
      id: effort as ReasoningEffortId,
      name: `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`,
    })),
  }
}

export interface ModelCatalogOptions {
  readonly egress: () => EgressLike
  readonly baseUrl: () => string
  readonly refreshMinutes: () => number
  readonly now?: () => number
  readonly fetchImpl?: typeof fetch
  readonly onChanged?: () => void
  readonly timeoutMs?: number
  /** Optional credential source; defaults to the active local OpenCode OAuth row. */
  readonly credential?: () => Pick<OpenCodeCredential, 'accessToken' | 'orgId'> | undefined
}

function defaultCatalogCredential(): Pick<OpenCodeCredential, 'accessToken' | 'orgId'> | undefined {
  try {
    return loadOpenCodeCredential()
  } catch {
    return undefined
  }
}

export function catalogHeaders(
  credential: Pick<OpenCodeCredential, 'accessToken' | 'orgId'> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': OPENCODE_USER_AGENT,
    'x-opencode-client': 'cli',
    'x-opencode-project': DEFAULT_OPENCODE_PROJECT_ID,
  }
  if (credential !== undefined) {
    headers.authorization = `Bearer ${credential.accessToken}`
    headers['x-opencode-org-id'] = credential.orgId
  }
  return headers
}

export class ZenCatalog {
  private records: readonly ZenModelRecord[] = ZEN_FALLBACK_MODELS
  private lastGood: readonly ZenModelRecord[] | undefined
  private fetchedAt = 0
  private lastAttempt = 0
  private inFlight: Promise<boolean> | undefined
  private readonly now: () => number

  constructor(private readonly options: ModelCatalogOptions) {
    this.now = options.now ?? Date.now
  }

  private refreshMs(): number {
    return Math.max(1, this.options.refreshMinutes()) * 60_000
  }

  private baseUrl(): string {
    return this.options.baseUrl().replace(/\/+$/, '')
  }

  private fallback(): readonly ZenModelRecord[] {
    return this.lastGood ?? ZEN_FALLBACK_MODELS
  }

  private changed(before: readonly ZenModelRecord[], after: readonly ZenModelRecord[]): boolean {
    if (before.length !== after.length) return true
    for (let index = 0; index < before.length; index++) {
      if (before[index]?.id !== after[index]?.id) return true
    }
    return false
  }

  async refresh(): Promise<boolean> {
    if (this.inFlight !== undefined) return this.inFlight
    const task = this.load().finally(() => { this.inFlight = undefined })
    this.inFlight = task
    return task
  }

  private async load(): Promise<boolean> {
    this.lastAttempt = this.now()
    try {
      const egress = this.options.egress()
      const target = `${this.baseUrl()}/models`
      const credential = this.options.credential === undefined
        ? defaultCatalogCredential()
        : this.options.credential()
      const headers = catalogHeaders(credential)
      const fetcher = this.options.fetchImpl
      let response: Response
      if (fetcher !== undefined) {
        response = await fetcher(target, { method: 'GET', headers })
      } else {
        response = await gatewayFetch(egress, {
          target,
          provider: 'opencode-zen',
          method: 'GET',
          headers,
          timeoutMs: this.options.timeoutMs ?? 20_000,
        })
      }
      if (!response.ok) {
        const body = await response.text().catch(() => '')
        throw failureError(`Zen catalog returned HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`, `HTTP_${response.status}`, { status: response.status })
      }
      const parsed = await response.json() as unknown
      const root = recordOf(parsed)
      const rawList = root?.data
      if (!Array.isArray(rawList)) throw failureError('Zen catalog response has no data array', 'INVALID_RESPONSE')
      const records: ZenModelRecord[] = []
      const seen = new Set<string>()
      for (const raw of rawList) {
        const record = parseZenModel(raw)
        if (record === undefined || seen.has(record.id)) continue
        seen.add(record.id)
        records.push(record)
      }
      if (records.length === 0) throw failureError('Zen catalog returned no free chat models', 'INVALID_RESPONSE')
      const previous = this.records
      this.records = records
      this.lastGood = records
      this.fetchedAt = this.now()
      if (this.changed(previous, records)) this.options.onChanged?.()
      return true
    } catch {
      const previous = this.records.length > 0 ? this.records : this.fallback()
      this.records = previous
      return false
    }
  }

  async list(): Promise<readonly ZenModelRecord[]> {
    const now = this.now()
    const stale = this.fetchedAt === 0 || now - this.fetchedAt >= this.refreshMs()
    if (stale && this.inFlight === undefined && (this.lastAttempt === 0 || now - this.lastAttempt >= 2_000)) {
      await this.refresh()
    }
    return this.records
  }

  async find(modelId: string): Promise<ZenModelRecord | undefined> {
    const records = await this.list()
    return records.find(record => record.id === modelId)
  }

  async backgroundRefresh(): Promise<void> {
    const now = this.now()
    if (this.fetchedAt === 0 || now - this.fetchedAt >= this.refreshMs()) {
      await this.refresh()
    }
  }
}

export function baseUrlForCompletion(settings: { baseUrl: string }): string {
  return `${settings.baseUrl.replace(/\/+$/, '')}/chat/completions`
}
