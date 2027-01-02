/** Host-side egress service: gateway, tunnel lifecycle, rotation, recovery, and diagnostics. */
import { randomBytes } from 'node:crypto'
import { appendFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { RequestFinishAction, RequestFinishPayload } from '@deepseek-ai/dsh-agent'
import { EgressGateway } from './gateway.js'
import type { GatewayRequestMeta, GatewayRoute } from './gateway.js'
import { EgressHistoryStore, RotationLimiter, resolveEgressDataDir } from './persistence.js'
import { RecoveryWaveEngine, RecoveryStrikeGate } from './recovery.js'
import { detectFreeUsageLimit, shouldHandleLimit } from './detect.js'
import { findDependency, ensureDependency } from './deps.js'
import { ensureSidecarScript } from './bunsidecar.js'
import { decideRoute, parseTarget, resolveRouteProxy } from './router.js'
import { probeDirectTrace, probeTorExit, probeWarpTrace, classifyWrongRoute } from './verify.js'
import { WarpManager, type WarpProtocol } from './warp.js'
import { TorManager, findTorBinary } from './tor.js'
import { EgressNotReadyError } from './types.js'
import { sleep } from './util.js'
import { sanitizeErrorText } from './redact.js'
import type {
  EgressMode,
  EgressPhase,
  EgressSnapshot,
  IpUsageEntry,
  RequestLogEntry,
  RotationHistoryEntry,
  RotationMode,
  RotationOutcome,
  BurnedIpEntry,
} from './types.js'
import { readinessFromSnapshot, previewEgressRoute, type EgressReadiness, type RoutePreview } from './readiness.js'
import { buildDiagnosticsJson, buildDiagnosticsReport, redactSnapshot } from './diagnostics.js'
import { Config as ConfigSchema, type EgressConfig } from './config.js'
import { loadOpenCodeCredential } from './credential.js'
import {
  classifyPoolProbeResponse,
  mintProbeSessionId,
  parsePoolRetryHints,
  poolProbeBody,
  poolProbeHeaders,
  type PoolProbeVerdict,
} from './probe.js'
import { SharedPoolLimitTracker, formatPoolLimitWait, type PoolLimitState } from './pool-limit.js'
import { LatestTorSessionTracker } from './session-exit.js'

export type { EgressConfig } from './config.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** dsh-zen app-scoped egress service. */
    zenEgress: EgressService
  }
}

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    /** Synthetic hidden recovery prompt queued by dsh-zen after a free-pool limit. */
    'zen-recovery': { kind: 'zen-recovery' }
  }
}

export const WATCHDOG_INTERVAL_MS = 15_000
export const WATCHDOG_FAILURE_THRESHOLD = 3
export const GATEWAY_FORWARD_TIMEOUT_MS = 90_000
export const STARTUP_SETTLE_WAIT_MS = 75_000
export const DIRECT_EXIT_REFRESH_MS = 30_000
export const DIRECT_EXIT_RETRY_MS = 15_000
/** Bounded pool re-tests inside one rotate() call. */
export const ROTATE_POOL_CHECK_ATTEMPTS = 3
export const ROTATE_POOL_CHECK_TIMEOUT_MS = 20_000
export const POOL_PROBE_TARGET = 'https://opencode.ai/inference/openai/v1/chat/completions'

interface PoolProbeResult {
  readonly verdict: PoolProbeVerdict
  readonly status?: number
  readonly detail?: string
  readonly retryAfterMs?: number
  readonly resetAt?: number
  readonly observedAt?: number
}

async function readLimitedResponseText(response: Response, limit = 32_768): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < limit) {
      const read = await reader.read()
      if (read.done) break
      if (read.value && read.value.length > 0) {
        text += decoder.decode(read.value, { stream: true })
        // One completed SSE event is enough to classify a streaming probe;
        // JSON error bodies finish immediately and are read whole.
        if (text.includes('\n\n') || text.includes('\r\n\r\n')) break
      }
    }
  } catch { /* classification falls back to whatever arrived */ }
  finally { await reader.cancel().catch(() => undefined) }
  return text.slice(0, limit)
}

interface ConnectionFetchRouteLike {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

type ConnectionScopeLike = Context & {
  connection: {
    fetch: {
      register(route: ConnectionFetchRouteLike): (() => Promise<void>) | (() => void)
    }
  }
}

export interface EgressProbeResult {
  readonly url: string
  readonly ok: boolean
  readonly status?: number
  readonly durationMs: number
  readonly exitIp?: string
  readonly error?: string
}

export interface ProviderSettings {
  readonly enabled: boolean
  readonly baseUrl: string
  readonly catalogRefreshMinutes: number
  readonly streamFirstByteMs: number
  readonly streamIdleMs: number
  readonly toolWaitMs: number
  readonly identityRotation: boolean
  readonly fingerprintRotation: boolean
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRotationMode(mode: EgressMode): mode is RotationMode {
  return mode === 'warp' || mode === 'tor'
}

export class EgressService extends Service {
  static Config = ConfigSchema
  private readonly gateway: EgressGateway
  private readonly history: EgressHistoryStore
  private readonly limiter: RotationLimiter
  private readonly dataDir: string
  private snapshot: EgressSnapshot
  private readonly listeners = new Set<(snapshot: EgressSnapshot) => void>()
  private warpManager: WarpManager | undefined
  private torManager: TorManager | undefined
  private queue: Promise<void> = Promise.resolve()
  private generation = 0
  private watchdog: ReturnType<typeof setInterval> | undefined
  private watchdogFailures = 0
  private watchdogBusy = false
  private recovery: RecoveryWaveEngine
  private readonly strikeGate = new RecoveryStrikeGate()
  private readonly limitStreaks = new Map<string, number>()
  private readonly poolLimits = new SharedPoolLimitTracker()
  private poolLimitWindowSeen = false
  private readonly torSessions = new LatestTorSessionTracker()
  private identityEpoch = 0
  private fingerprintEpoch = 0
  private readonly impersonateBootNonce = randomBytes(8).toString('hex')
  private bunScriptPath: string
  private disposed = false
  private started = false
  private directRefreshInFlight: Promise<void> | undefined
  private directRefreshAttemptAt = 0
  private autoSwitchInFlight: Promise<boolean> | undefined
  constructor(ctx: Context, private readonly config: EgressConfig) {
    super(ctx, 'zenEgress')
    this.dataDir = resolveEgressDataDir()
    this.bunScriptPath = ensureSidecarScript(this.dataDir)
    this.history = new EgressHistoryStore(this.dataDir)
    this.limiter = new RotationLimiter(this.dataDir)
    this.snapshot = { mode: 'direct', phase: 'off' }
    this.gateway = new EgressGateway({
      decide: (target, snapshot) => this.decideGateway(target, snapshot),
      snapshot: () => this.snapshot,
      onRequest: (entry, meta) => this.recordRequest(entry, meta),
      forwardTimeoutMs: Math.max(1_000, this.config.streamFirstByteMs.get()),
      impersonate: () => this.config.impersonateTls.get() ? findDependency('impersonate', this.dataDir) : undefined,
      impersonateSeed: () => `${this.fingerprintEpoch}:${this.impersonateBootNonce}`,
      bun: () => this.config.impersonateTls.get() ? findDependency('bun', this.dataDir) : undefined,
      bunScriptPath: () => this.bunScriptPath,
      debugLog: line => this.logDebug(line),
    })
    this.recovery = this.makeRecovery()
    ctx.effect(() => async () => { await this.dispose() })
    ctx.on('loader/volatile-update', (paths) => { void this.onConfigChange(paths) })
  }

  protected async [Service.init](): Promise<void> {
    await this.loadPersisted()
    const configured = this.config.mode.get()
    if (configured === 'direct') {
      this.setSnapshot({ ...this.snapshot, mode: 'direct', phase: 'off' })
    } else {
      this.setSnapshot({ ...this.snapshot, mode: configured, phase: 'starting', step: 'start' })
    }
    try {
      await this.gateway.start()
    } catch (error) {
      const message = `Could not start the loopback egress gateway: ${errorText(error)}`
      this.setSnapshot({ ...this.snapshot, phase: 'failed', step: 'gateway', error: message, retryable: true })
      throw error
    }
    this.started = true
    this.bindRequestFinish()
    this.registerCommands()
    this.registerRoutes()
    this.ctx.inject(['settings'], (scope) => {
      scope.effect(() => scope.settings.configure({ auto: false }, this.ctx.fiber))
    })
    if (configured !== 'direct') {
      void this.setMode(configured, { force: true }).catch(error => {
        this.ctx.logger.warn(`dsh-zen: initial ${configured} setup failed: ${errorText(error)}`)
      })
    } else {
      this.scheduleDirectExitRefresh()
    }
  }

  /** Live loopback gateway endpoint (requires bearer token). */
  get gatewayEndpoint(): string { return this.gateway.endpoint }
  get gatewayToken(): string { return this.gateway.token }
  get dataDirectory(): string { return this.dataDir }
  get identityRotationEpoch(): number { return this.identityEpoch }
  get fingerprintRotationEpoch(): number { return this.fingerprintEpoch }

  getSnapshot(): EgressSnapshot { return this.snapshot }

  subscribe(listener: (snapshot: EgressSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  providerSettings(provider: 'opencode-zen' | 'kilo-free'): ProviderSettings {
    const isZen = provider === 'opencode-zen'
    return {
      enabled: isZen ? this.config.opencodeZenEnabled.get() : this.config.kiloFreeEnabled.get(),
      baseUrl: (isZen ? this.config.opencodeZenBaseUrl.get() : this.config.kiloFreeBaseUrl.get()).replace(/\/+$/, ''),
      catalogRefreshMinutes: Math.max(1, this.config.catalogRefreshMinutes.get()),
      streamFirstByteMs: Math.max(1_000, this.config.streamFirstByteMs.get()),
      streamIdleMs: Math.max(1_000, this.config.streamIdleMs.get()),
      toolWaitMs: Math.max(1_000, this.config.toolWaitMs.get()),
      identityRotation: this.config.identityRotation.get(),
      fingerprintRotation: this.config.fingerprintRotation.get(),
    }
  }

  readiness(): EgressReadiness {
    return readinessFromSnapshot(this.snapshot, {
      root: this.dataDir,
      warpProtocol: this.config.warpProtocol.get(),
      autoRotate: this.config.autoRotate.get(),
      maxRotationsPerHour: this.config.maxRotationsPerHour.get(),
      autoContinue: this.config.autoContinue.get(),
      findBinary: (id, root) => id === 'tor' ? findTorBinary(root) : findDependency(id, root),
    })
  }

  previewRoute(target: string): RoutePreview {
    return previewEgressRoute(target, this.snapshot)
  }

  private activeTechnique(): string {
    const mode = this.snapshot.mode
    if (mode === 'direct') return 'Direct'
    if (mode === 'warp') return this.config.warpProtocol.get() === 'wireguard' ? 'WARP/WireGuard' : 'WARP/MASQUE'
    return 'Tor (SOCKS5 + HTTP bridge)'
  }

  private readinessView(): EgressReadiness {
    const readiness = this.readiness()
    return {
      ...readiness,
      items: readiness.items.map(item => ({
        ...item,
        detail: sanitizeErrorText(item.detail),
        ...(item.hint !== undefined ? { hint: sanitizeErrorText(item.hint) } : {}),
      })),
    }
  }

  private publicSnapshot(snapshot: EgressSnapshot): Omit<EgressSnapshot, 'warp' | 'tor'> {
    const { warp: _warp, tor: _tor, ...rest } = redactSnapshot(snapshot)
    return rest
  }

  private jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  private logDebug(line: string): void {
    try {
      const file = join(this.dataDir, 'debug.log')
      try {
        if (statSync(file).size > 2_000_000) renameSync(file, `${file}.1`)
      } catch { /* first line has no file yet */ }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
    } catch { /* debug logging must never break the request path */ }
  }

  private async performDirectExitRefresh(): Promise<void> {
    try {
      const probe = await probeDirectTrace(4_000)
      if (this.disposed || this.snapshot.mode !== 'direct') return
      if (probe.ok && probe.ip) {
        this.patch({ exitIp: probe.ip, verifiedAt: Date.now() })
      }
    } catch (error) {
      this.ctx.logger.debug(`dsh-zen: direct exit refresh failed: ${errorText(error)}`)
    }
  }

  private scheduleDirectExitRefresh(): void {
    const snap = this.snapshot
    if (this.disposed || snap.mode !== 'direct' || this.directRefreshInFlight) return
    const now = Date.now()
    if (snap.exitIp && snap.verifiedAt && now - snap.verifiedAt < DIRECT_EXIT_REFRESH_MS) return
    if (now - this.directRefreshAttemptAt < DIRECT_EXIT_RETRY_MS) return
    this.directRefreshAttemptAt = now
    const task = this.performDirectExitRefresh()
    this.directRefreshInFlight = task
    void task.finally(() => {
      if (this.directRefreshInFlight === task) this.directRefreshInFlight = undefined
    })
  }

  private async refreshDirectExitIfStale(): Promise<void> {
    this.scheduleDirectExitRefresh()
    await this.directRefreshInFlight
  }

  private poolLimitMessage(window: PoolLimitState): string {
    const reset = new Date(window.resetAt).toISOString()
    return `OpenCode free pool is refusing fresh exits until ${reset} (${formatPoolLimitWait(window.retryAfterMs)} remaining). Rotation paused to avoid burning exits; wait for reset or switch models.`
  }

  private activePoolLimitWindow(): PoolLimitState | undefined {
    const active = this.poolLimits.active()
    if (active !== undefined) {
      this.poolLimitWindowSeen = true
      return active
    }
    if (this.poolLimitWindowSeen) {
      this.poolLimitWindowSeen = false
      if (this.snapshot.step === 'pool-limit') {
        this.logDebug('pool-limit clear reason=expired')
        this.patch({ step: undefined, error: undefined, retryable: undefined })
      }
    }
    return undefined
  }

  private clearPoolLimitWindow(reason: string): void {
    const active = this.poolLimits.active()
    this.poolLimits.clear()
    this.poolLimitWindowSeen = false
    if (active !== undefined) {
      this.logDebug(`pool-limit clear reason=${reason} resetAt=${active.resetAt} exits=${active.exits.join(',')}`)
    }
    const snap = this.snapshot
    const clearHealth = snap.exitHealth !== undefined && snap.exitHealth !== 'ok'
    const clearStep = snap.step === 'pool-limit'
    if (clearHealth || clearStep) {
      this.patch({
        ...(clearHealth ? { exitHealth: 'ok' as const } : {}),
        ...(clearStep ? { step: undefined, error: undefined, retryable: undefined } : {}),
      })
    }
  }

  private activePoolLimitOutcome(
    targetMode: RotationMode,
    window: PoolLimitState,
    ipBefore: string | null,
    steps: string[],
  ): RotationOutcome {
    const error = this.poolLimitMessage(window)
    this.patch({ exitHealth: 'limited', step: 'pool-limit', error, retryable: false })
    this.logDebug(`rotate-skip mode=${targetMode} step=pool-limit evidence=${window.evidence} exits=${window.exits.join(',')} retryAfterMs=${window.retryAfterMs} resetAt=${window.resetAt}`)
    return {
      status: 'failed', ipBefore, ipAfter: null, steps: [...steps],
      step: 'pool-limit', error, retryAfterMs: window.retryAfterMs, retryable: false,
    }
  }

  private async probeExit(): Promise<{ ok: boolean; ip?: string; error?: string }> {
    const snap = this.snapshot
    if (snap.mode === 'direct') {
      const probe = await probeDirectTrace(6_000)
      if (probe.ok && probe.ip) {
        if (!this.disposed && this.snapshot.mode === 'direct') this.patch({ exitIp: probe.ip, verifiedAt: Date.now() })
        return { ok: true, ip: probe.ip }
      }
      return { ok: false, error: probe.error ?? 'Direct exit IP could not be verified.' }
    }
    if (snap.mode === 'warp') {
      const url = snap.warp?.httpUrl
      if (!url) return { ok: false, error: 'WARP proxy endpoint is missing.' }
      const probe = await probeWarpTrace(url, 15_000)
      if (probe.ok) {
        if (!this.disposed && this.snapshot.mode === 'warp') this.patch({ exitIp: probe.ip, verifiedAt: Date.now() })
        return { ok: true, ip: probe.ip }
      }
      return { ok: false, error: probe.error }
    }
    const url = snap.tor?.httpUrl
    if (!url) return { ok: false, error: 'Tor HTTP bridge endpoint is missing.' }
    const tag = this.torSessions.current()
    const probe = await probeTorExit(url, 20_000, undefined, tag)
    if (probe.ok) {
      if (!this.disposed && this.snapshot.mode === 'tor' && this.torSessions.current() === tag) {
        this.patch({ exitIp: probe.ip, verifiedAt: Date.now() })
      }
      return { ok: true, ip: probe.ip }
    }
    return { ok: false, error: probe.error }
  }

  private async statusPayload(): Promise<Record<string, unknown>> {
    if (this.snapshot.mode === 'direct') this.scheduleDirectExitRefresh()
    const poolLimit = this.activePoolLimitWindow()
    const snap = this.snapshot
    const config = {
      mode: this.config.mode.get(),
      autoReset: this.config.autoReset.get(),
      autoSwitch: this.config.autoSwitch.get(),
      autoRotate: this.config.autoRotate.get(),
      autoContinue: this.config.autoContinue.get(),
      warpProtocol: this.config.warpProtocol.get(),
      warpEndpoints: this.config.warpEndpoints.get(),
      warpUpstreamProxy: this.config.warpUpstreamProxy.get(),
      torBridges: this.config.torBridges.get(),
      maxRotationsPerHour: this.config.maxRotationsPerHour.get(),
      maxAttemptsPerWave: this.config.maxAttemptsPerWave.get(),
      retryDelayMs: this.config.retryDelayMs.get(),
      fallbackAfterLimits: this.config.fallbackAfterLimits.get(),
      fallbackChain: this.config.fallbackChain.get(),
      identityRotation: this.config.identityRotation.get(),
      fingerprintRotation: this.config.fingerprintRotation.get(),
      rotatePoolCheck: this.config.rotatePoolCheck.get(),
      impersonateTls: this.config.impersonateTls.get(),
      streamFirstByteMs: this.config.streamFirstByteMs.get(),
      streamIdleMs: this.config.streamIdleMs.get(),
      toolWaitMs: this.config.toolWaitMs.get(),
      opencodeZenEnabled: this.config.opencodeZenEnabled.get(),
      kiloFreeEnabled: this.config.kiloFreeEnabled.get(),
      opencodeZenBaseUrl: this.config.opencodeZenBaseUrl.get(),
      kiloFreeBaseUrl: this.config.kiloFreeBaseUrl.get(),
      catalogRefreshMinutes: this.config.catalogRefreshMinutes.get(),
    }
    return {
      ok: true,
      mode: snap.mode,
      phase: snap.phase,
      technique: this.activeTechnique(),
      exitIp: snap.exitIp ?? null,
      exitHealth: snap.exitHealth ?? null,
      verifiedAt: snap.verifiedAt ?? null,
      activeAt: snap.activeAt ?? null,
      rotatedAt: snap.rotatedAt ?? null,
      step: snap.step !== undefined ? sanitizeErrorText(snap.step) : null,
      error: snap.error !== undefined ? sanitizeErrorText(snap.error) : null,
      retryable: snap.retryable ?? null,
      retryAfterMs: poolLimit?.retryAfterMs ?? null,
      poolLimitResetAt: poolLimit?.resetAt ?? null,
      installing: snap.installing ?? null,
      autoSwitch: config.autoSwitch,
      fallbackChain: config.fallbackChain,
      fallbackAfterLimits: config.fallbackAfterLimits,
      config,
      readiness: this.readinessView(),
      snapshot: this.publicSnapshot(snap),
      generatedAt: Date.now(),
    }
  }

  private async actionResponse(ok: boolean, message: string, extra: Record<string, unknown> = {}): Promise<Response> {
    const status = await this.statusPayload()
    return this.jsonResponse({ ...status, ...extra, ok, message })
  }

  private async actionError(message: string, statusCode = 400): Promise<Response> {
    const status = await this.statusPayload()
    return this.jsonResponse({ ...status, ok: false, error: message, message }, statusCode)
  }

  private async persistSettings(patch: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
    const settings = this.ctx.get('settings') as SettingsForms | undefined
    if (!settings || typeof settings.update !== 'function') {
      return { ok: false, error: 'Settings service is unavailable; the change was not saved.' }
    }
    try {
      await settings.update('zen-egress', patch)
      return { ok: true }
    } catch (error) {
      const message = sanitizeErrorText(errorText(error))
      this.ctx.logger.warn(`dsh-zen: could not save settings: ${message}`)
      return { ok: false, error: `Could not save settings: ${message}` }
    }
  }

  private async switchMode(mode: EgressMode): Promise<EgressSnapshot> {
    const snap = await this.setMode(mode)
    const reached = mode === 'direct'
      ? snap.mode === 'direct' && snap.phase === 'off'
      : snap.mode === mode && (snap.phase === 'ready' || snap.phase === 'active')
    if (reached) {
      const saved = await this.persistSettings({ mode })
      if (!saved.ok) this.ctx.logger.warn(`dsh-zen: switched to ${mode} but could not persist it: ${saved.error}`)
    }
    return snap
  }

  private async tryAutoSwitchFromDirect(): Promise<boolean> {
    if (this.autoSwitchInFlight) return this.autoSwitchInFlight
    const task = (async (): Promise<boolean> => {
      const initial = this.snapshot
      if (initial.mode !== 'direct') {
        return (initial.mode === 'warp' || initial.mode === 'tor')
          && (initial.phase === 'ready' || initial.phase === 'active')
      }
      for (const candidate of this.fallbackLanes('direct')) {
        if (this.disposed) break
        if (candidate === 'direct') continue
        const snap = await this.switchMode(candidate)
        const reached = snap.mode === candidate && (snap.phase === 'ready' || snap.phase === 'active')
        if (reached) {
          this.logDebug(`direct-autoswitch ok candidate=${candidate}`)
          return true
        }
        this.logDebug(`direct-autoswitch fail candidate=${candidate} phase=${snap.phase} error=${sanitizeErrorText(snap.error ?? snap.phase).slice(0, 160)}`)
        this.ctx.logger.warn(`dsh-zen: Direct free-limit auto-switch to ${candidate} failed: ${sanitizeErrorText(snap.error ?? snap.phase)}`)
      }
      if (!this.disposed) {
        const after = this.snapshot
        if ((after.mode === 'warp' || after.mode === 'tor') && after.phase === 'failed') {
          try {
            await this.setMode('direct', { force: true })
          } catch (error) {
            this.ctx.logger.warn(`dsh-zen: could not restore Direct mode after auto-switch failure: ${errorText(error)}`)
          }
        }
      }
      return false
    })()
    this.autoSwitchInFlight = task
    try {
      return await task
    } finally {
      if (this.autoSwitchInFlight === task) this.autoSwitchInFlight = undefined
    }
  }

  private async handleActionRequest(request: Request): Promise<Response> {
    let body: Record<string, unknown>
    try {
      const parsed: unknown = await request.json()
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      body = parsed as Record<string, unknown>
    } catch {
      return this.jsonResponse({ ok: false, error: 'Invalid JSON action body.' }, 400)
    }
    const action = typeof body.action === 'string' ? body.action : ''
    try {
      switch (action) {
        case 'mode': {
          const mode = body.mode
          if (mode !== 'direct' && mode !== 'warp' && mode !== 'tor') {
            return this.actionError('Action "mode" requires mode direct, warp, or tor.')
          }
          const snap = await this.switchMode(mode)
          const ok = mode === 'direct'
            ? snap.mode === 'direct' && snap.phase === 'off'
            : snap.mode === mode && (snap.phase === 'ready' || snap.phase === 'active')
          const message = ok
            ? `Mode set to ${mode}${mode === 'direct' ? '.' : ` (${snap.phase}${snap.exitIp ? `, exit ${snap.exitIp}` : ''}).`}`
            : `Could not switch to ${mode}: ${sanitizeErrorText(snap.error ?? snap.phase)}`
          return this.actionResponse(ok, message)
        }
        case 'rotate': {
          const outcome = await this.rotate()
          const ok = outcome.status === 'rotated' || outcome.status === 'unverified'
          const message = ok
            ? `Rotated exit IP: ${outcome.ipBefore ?? 'unknown'} -> ${outcome.ipAfter ?? 'unknown'}.`
            : outcome.status === 'same_ip'
              ? `Exit IP did not change (${outcome.ipAfter ?? 'unknown'}).`
              : outcome.error ?? `Rotation ${outcome.status}.`
          return this.actionResponse(ok, sanitizeErrorText(message), { outcome })
        }
        case 'probe': {
          const result = await this.probeExit()
          const message = result.ok
            ? `Exit IP verified: ${result.ip ?? 'unknown'}.`
            : `Exit probe failed: ${result.error ?? 'unknown error'}`
          return this.actionResponse(result.ok, sanitizeErrorText(message))
        }
        case 'reset-usage': {
          await this.resetUsage()
          return this.actionResponse(true, 'Local usage counters reset.')
        }
        case 'retry': {
          const currentMode = this.snapshot.mode
          if (currentMode === 'direct') {
            const result = await this.probeExit()
            const message = result.ok
              ? `Direct exit verified: ${result.ip ?? 'unknown'}.`
              : `Direct probe failed: ${result.error ?? 'unknown error'}`
            return this.actionResponse(result.ok, sanitizeErrorText(message))
          }
          const snap = await this.setMode(currentMode, { force: true })
          const ok = snap.mode === currentMode && (snap.phase === 'ready' || snap.phase === 'active')
          const message = ok
            ? `${currentMode === 'warp' ? 'WARP' : 'Tor'} restarted (${snap.phase}${snap.exitIp ? `, exit ${snap.exitIp}` : ''}).`
            : `Retry failed: ${sanitizeErrorText(snap.error ?? snap.phase)}`
          return this.actionResponse(ok, message)
        }
        case 'autoswitch': {
          if (typeof body.enabled !== 'boolean') {
            return this.actionError('Action "autoswitch" requires a boolean "enabled" value.')
          }
          const saved = await this.persistSettings({ autoSwitch: body.enabled })
          if (!saved.ok) return this.actionError(saved.error ?? 'Could not save auto-switch.', 500)
          return this.actionResponse(true, `Auto-switch ${body.enabled ? 'on' : 'off'}.`)
        }
        default:
          return this.jsonResponse({ ok: false, error: `Unknown action "${action}".` }, 400)
      }
    } catch (error) {
      return this.actionResponse(false, sanitizeErrorText(errorText(error)))
    }
  }

  private registerRoutes(): void {
    const target = this.ctx as unknown as {
      inject(names: readonly string[], callback: (scope: ConnectionScopeLike) => void): unknown
    }
    target.inject(['connection'], (scope) => {
      scope.effect(() => scope.connection.fetch.register({
        path: '/api/zen/status',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => this.jsonResponse(await this.statusPayload()),
      }), 'dsh-zen: /api/zen/status route')
      scope.effect(() => scope.connection.fetch.register({
        path: '/api/zen/action',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: request => this.handleActionRequest(request),
      }), 'dsh-zen: /api/zen/action route')
    })
  }

  async waitReady(timeoutMs = 15_000): Promise<boolean> {
    if (this.modeReady()) return true
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 250)
        timer.unref?.()
      })
      if (this.modeReady()) return true
      if (this.snapshot.phase === 'failed' && this.snapshot.retryable === false) return false
    }
    return this.modeReady()
  }

  private modeReady(): boolean {
    const mode = this.snapshot.mode
    if (mode === 'direct') return true
    return this.snapshot.mode === mode && (this.snapshot.phase === 'ready' || this.snapshot.phase === 'active')
  }

  private setSnapshot(next: EgressSnapshot): void {
    this.snapshot = next
    for (const listener of this.listeners) {
      try { listener(next) } catch { /* listener failures are contained */ }
    }
  }

  private patch(partial: Partial<EgressSnapshot>): void {
    this.setSnapshot({ ...this.snapshot, ...partial })
  }

  private async loadPersisted(): Promise<void> {
    try {
      const store = await this.history.snapshot()
      const latest = store.rotations[0]
      const current = this.snapshot
      this.setSnapshot({
        ...current,
        history: store.rotations.slice(0, 20),
        ipUsage: store.usage,
        ...(latest ? {
          lastRotation: { status: latest.status, ipBefore: latest.ipBefore, ipAfter: latest.ipAfter, at: latest.at },
          rotatedAt: latest.at,
        } : {}),
      })
    } catch (error) {
      this.ctx.logger.warn(`dsh-zen: could not load egress history: ${errorText(error)}`)
    }
  }

  private async waitForSettled(): Promise<void> {
    const deadline = Date.now() + STARTUP_SETTLE_WAIT_MS
    while (!this.disposed) {
      const snap = this.snapshot
      if (snap.phase !== 'starting' && snap.phase !== 'rotating') return
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      await sleep(Math.min(200, remaining))
    }
  }

  private async decideGateway(target: string, snapshot: EgressSnapshot): Promise<GatewayRoute> {
    let effective = snapshot
    const initial = decideRoute(snapshot.mode, target, snapshot)
    if (initial.needsTunnel && (snapshot.phase === 'starting' || snapshot.phase === 'rotating')) {
      await this.waitForSettled()
      effective = this.snapshot
    }
    const decision = decideRoute(effective.mode, target, effective)
    const proxyUrl = resolveRouteProxy(decision, effective)
    if (decision.route === 'warp') {
      const parsed = parseTarget(target)
      if (parsed && parsed.url.protocol !== 'https:') {
        throw new EgressNotReadyError(effective, 'Plain HTTP URLs cannot use WARP; the WARP proxy only carries HTTPS CONNECT')
      }
    }
    return {
      route: decision.route,
      reason: decision.reason,
      host: decision.host,
      ...(proxyUrl ? { proxyUrl } : {}),
    }
  }

  private recordRequest(entry: RequestLogEntry, meta: GatewayRequestMeta): void {
    const beforeTag = this.torSessions.current()
    const afterTag = this.torSessions.noteRequest(entry.route, meta.sessionId)
    if (entry.route === 'tor' && afterTag !== undefined && afterTag !== beforeTag) {
      this.logDebug(`tor-session-tag tag=${afterTag}`)
    }
    const log = [entry, ...(this.snapshot.requestLog ?? [])].slice(0, 100)
    this.patch({ requestLog: log })
    if (entry.route !== 'direct' && this.snapshot.exitIp) {
      void this.history.noteIpUsage(this.snapshot.exitIp).then(usage => {
        if (!this.disposed) this.patch({ ipUsage: usage })
      }).catch(() => { /* usage accounting must not break requests */ })
    }
  }

  /** Note additional token usage for the active exit (called by the provider adapter after a stream settles). */
  noteTokens(tokens: number): void {
    const ip = this.snapshot.exitIp
    if (!ip || !Number.isFinite(tokens) || tokens <= 0) return
    void this.history.noteIpUsage(ip, { tokens, requests: 0 }).then(usage => {
      if (!this.disposed) this.patch({ ipUsage: usage })
    }).catch(() => { /* ignore */ })
  }

  private async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    this.stopWatchdog()
    this.listeners.clear()
    try { await this.gateway.close() } catch { /* ignore */ }
    await Promise.allSettled([this.stopManagers()])
  }

  private mapInstalling(info: { readonly id: string; readonly name: string; readonly version: string } | undefined): void {
    if (this.disposed) return
    this.patch(info ? { installing: info, step: `install-${info.id}` } : { installing: undefined })
  }

  private startWatchdog(): void {
    this.stopWatchdog()
    this.watchdogFailures = 0
    const timer = setInterval(() => { void this.watchdogTick() }, WATCHDOG_INTERVAL_MS)
    timer.unref?.()
    this.watchdog = timer
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog)
    this.watchdog = undefined
    this.watchdogFailures = 0
    this.watchdogBusy = false
  }

  private async watchdogTick(): Promise<void> {
    if (this.watchdogBusy || this.disposed) return
    const snap = this.snapshot
    if (snap.mode === 'direct' || (snap.phase !== 'ready' && snap.phase !== 'active')) return
    this.watchdogBusy = true
    try {
      let ok = false
      let ip: string | undefined
      let error = 'tunnel health probe failed'
      let probeTag: string | undefined
      if (snap.mode === 'warp' && snap.warp?.httpUrl) {
        const probe = await probeWarpTrace(snap.warp.httpUrl, 10_000)
        ok = probe.ok
        if (probe.ok) ip = probe.ip
        else error = probe.error
      } else if (snap.mode === 'tor' && snap.tor?.httpUrl) {
        probeTag = this.torSessions.current()
        const probe = await probeTorExit(snap.tor.httpUrl, 15_000, undefined, probeTag)
        ok = probe.ok
        if (probe.ok) ip = probe.ip
        else error = probe.error
      }
      if (this.disposed) return
      if (this.snapshot.mode !== snap.mode || this.snapshot.phase !== snap.phase) return
      if (ok) {
        this.watchdogFailures = 0
        const tagStillCurrent = snap.mode !== 'tor' || this.torSessions.current() === probeTag
        if (ip && ip !== this.snapshot.exitIp && tagStillCurrent) {
          this.patch({ exitIp: ip, verifiedAt: Date.now() })
        }
        return
      }
      this.watchdogFailures += 1
      if (this.watchdogFailures >= WATCHDOG_FAILURE_THRESHOLD) {
        const message = `${snap.mode === 'warp' ? 'WARP' : 'Tor'} health check failed ${this.watchdogFailures} times: ${error}`
        this.stopWatchdog()
        this.patch({ phase: 'failed', step: 'watchdog', error: message, retryable: true })
        void this.stopManagers().catch(() => { /* ignore */ })
      }
    } finally {
      this.watchdogBusy = false
    }
  }

  private async stopManagers(): Promise<void> {
    const warp = this.warpManager
    const tor = this.torManager
    this.warpManager = undefined
    this.torManager = undefined
    const results = await Promise.allSettled([
      warp ? warp.stop() : Promise.resolve(),
      tor ? tor.stop() : Promise.resolve(),
    ])
    for (const result of results) {
      if (result.status === 'rejected') this.ctx.logger.warn(`dsh-zen: failed to stop tunnel: ${errorText(result.reason)}`)
    }
  }

  async setMode(mode: EgressMode, options: { force?: boolean } = {}): Promise<EgressSnapshot> {
    const current = this.snapshot
    if (!options.force) {
      if (mode === 'direct' && current.mode === 'direct' && current.phase === 'off') return current
      if (mode !== 'direct' && current.mode === mode
        && (current.phase === 'ready' || current.phase === 'active'
          || current.phase === 'starting' || current.phase === 'rotating')) {
        if (current.phase === 'starting') await this.queue.catch(() => undefined)
        return this.snapshot
      }
    }
    if (mode === 'direct') {
      this.generation += 1
      this.stopWatchdog()
      this.torSessions.clear()
      this.directRefreshAttemptAt = 0
      this.patch({
        mode: 'direct', phase: 'off', step: undefined, error: undefined, retryable: undefined,
        exitIp: undefined, verifiedAt: undefined, activeAt: undefined, exitHealth: undefined,
        warp: undefined, tor: undefined, installing: undefined,
      })
      const stop = this.stopManagers()
      this.queue = Promise.allSettled([this.queue, stop]).then(() => undefined)
      await stop
      this.scheduleDirectExitRefresh()
      return this.snapshot
    }
    this.generation += 1
    const gen = this.generation
    if (!isRotationMode(mode)) return this.snapshot
    this.stopWatchdog()
    this.torSessions.clear()
    this.patch({
      mode, phase: 'starting', step: 'start', error: undefined, retryable: undefined,
      exitIp: undefined, verifiedAt: undefined, activeAt: undefined, exitHealth: undefined,
      installing: undefined,
      ...(mode === 'warp' ? { tor: undefined } : { warp: undefined }),
    })
    const run = async (): Promise<void> => {
      if (gen !== this.generation || this.disposed) return
      await this.stopManagers()
      if (gen !== this.generation || this.disposed) return
      await this.ensureImpersonate()
      if (gen !== this.generation || this.disposed) return
      if (mode === 'warp') await this.startWarp(gen)
      else await this.startTor(gen)
    }
    const task = this.queue.then(run, run)
    this.queue = task.catch(() => undefined)
    try {
      await task
    } catch (error) {
      if (gen === this.generation) {
        this.patch({ phase: 'failed', step: 'start', error: errorText(error), retryable: true })
      }
    }
    return this.snapshot
  }

  /** Managed-host TLS transports: bun sidecar first, curl-impersonate fallback. */
  private async ensureImpersonate(): Promise<void> {
    if (!this.config.impersonateTls.get()) return
    if (!findDependency('impersonate', this.dataDir)) {
      try {
        const result = await ensureDependency('impersonate', { root: this.dataDir, timeoutMs: 60_000 })
        this.logDebug(`impersonate install ok=${result.ok} ${result.ok ? result.path : result.error}`)
        if (!result.ok) {
          this.ctx.logger.warn(`dsh-zen: curl-impersonate unavailable: ${result.error}; managed requests keep the plain TLS path.`)
        }
      } catch (error) {
        this.ctx.logger.warn(`dsh-zen: curl-impersonate install failed: ${errorText(error)}; managed requests keep the plain TLS path.`)
      }
    }
    if (!findDependency('bun', this.dataDir)) {
      try {
        const result = await ensureDependency('bun', { root: this.dataDir, timeoutMs: 120_000 })
        this.logDebug(`bun install ok=${result.ok} ${result.ok ? result.path : result.error}`)
        if (!result.ok) {
          this.ctx.logger.warn(`dsh-zen: bun unavailable: ${result.error}; falling back to curl-impersonate TLS.`)
        }
      } catch (error) {
        this.ctx.logger.warn(`dsh-zen: bun install failed: ${errorText(error)}; falling back to curl-impersonate TLS.`)
      }
    }
  }

  private async startWarp(gen: number): Promise<void> {
    const protocol = this.config.warpProtocol.get()
    const manager = new WarpManager({
      root: this.dataDir,
      protocol,
      endpoints: this.config.warpEndpoints.get(),
      upstreamProxy: this.config.warpUpstreamProxy.get(),
      log: line => this.ctx.logger.debug(line),
      onInstalling: info => this.mapInstalling(info),
      wrongRouteCheck: async exitIp => {
        const direct = await probeDirectTrace()
        const problem = classifyWrongRoute(exitIp, direct)
        if (problem) throw new Error(problem.message)
      },
    })
    this.warpManager = manager
    const result = await manager.setup()
    this.mapInstalling(undefined)
    if (gen !== this.generation || this.disposed) {
      await manager.stop().catch(() => undefined)
      if (this.warpManager === manager) this.warpManager = undefined
      return
    }
    if (!result.ok) {
      await manager.stop().catch(() => undefined)
      if (this.warpManager === manager) this.warpManager = undefined
      this.patch({ phase: 'failed', step: result.step, error: result.error, retryable: true, installing: undefined })
      return
    }
    const tunnel = result.tunnel
    const now = Date.now()
    this.patch({
      mode: 'warp', phase: 'ready', step: undefined, error: undefined, retryable: undefined, installing: undefined,
      exitIp: tunnel.exitIp, verifiedAt: now, activeAt: now,
      warp: {
        httpUrl: tunnel.httpUrl,
        ...(tunnel.socksUrl ? { socksUrl: tunnel.socksUrl } : {}),
        ...(tunnel.healthPort !== undefined ? { healthPort: tunnel.healthPort } : {}),
        exitIp: tunnel.exitIp,
      },
    })
    this.startWatchdog()
  }

  private async startTor(gen: number): Promise<void> {
    this.torSessions.clear()
    const manager = new TorManager({
      root: this.dataDir,
      bridges: this.config.torBridges.get(),
      log: line => this.ctx.logger.debug(line),
      onInstalling: info => this.mapInstalling(info),
      burnExcluded: async () => (await this.history.burnedIps()).map(entry => entry.ip),
    })
    this.torManager = manager
    const result = await manager.setup()
    this.mapInstalling(undefined)
    if (gen !== this.generation || this.disposed) {
      await manager.stop().catch(() => undefined)
      if (this.torManager === manager) this.torManager = undefined
      return
    }
    if (!result.ok) {
      await manager.stop().catch(() => undefined)
      if (this.torManager === manager) this.torManager = undefined
      this.patch({ phase: 'failed', step: result.step, error: result.error, retryable: true, installing: undefined })
      return
    }
    const tunnel = result.tunnel
    const now = Date.now()
    this.patch({
      mode: 'tor', phase: 'ready', step: undefined, error: undefined, retryable: undefined, installing: undefined,
      exitIp: tunnel.exitIp, verifiedAt: now, activeAt: now,
      tor: {
        socksUrl: tunnel.socksUrl,
        httpUrl: tunnel.httpUrl,
        ...(tunnel.httpPort !== undefined ? { httpPort: tunnel.httpPort } : {}),
        ...(tunnel.controlPort !== undefined ? { controlPort: tunnel.controlPort } : {}),
        exitIp: tunnel.exitIp,
      },
    })
    this.startWatchdog()
  }

  async rotate(
    mode?: RotationMode,
    poolAttempts = ROTATE_POOL_CHECK_ATTEMPTS,
    sessionId?: string,
  ): Promise<RotationOutcome> {
    const initial = this.snapshot
    const targetMode = mode ?? (isRotationMode(initial.mode) ? initial.mode : undefined)
    if (!targetMode) {
      return { status: 'failed', ipBefore: null, ipAfter: null, steps: [], step: 'mode', error: 'Select WARP or Tor before rotating.' }
    }
    if (initial.mode !== targetMode) {
      return { status: 'failed', ipBefore: null, ipAfter: null, steps: [], step: 'mode', error: `Current mode is ${initial.mode}, not ${targetMode}.` }
    }
    if (initial.phase !== 'ready' && initial.phase !== 'active') {
      return { status: 'failed', ipBefore: initial.exitIp ?? null, ipAfter: null, steps: [], step: 'not-ready', error: `The ${targetMode === 'warp' ? 'WARP' : 'Tor'} tunnel is not ready.` }
    }
    const sessionTag = sessionId !== undefined && sessionId.trim().length > 0 ? sessionId : undefined
    const probeEnabled = this.config.rotatePoolCheck.get()
    const attempts = probeEnabled ? Math.max(1, Math.floor(poolAttempts)) : 1
    const allSteps: string[] = []
    const firstBefore: string | null = initial.exitIp ?? null
    const initialActive = this.activePoolLimitWindow()
    if (initialActive !== undefined) {
      const skipped = this.activePoolLimitOutcome(targetMode, initialActive, initial.exitIp ?? null, [])
      await this.recordRotation(targetMode, skipped)
      return skipped
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
      const snap = this.snapshot
      if (snap.mode !== targetMode) {
        return { status: 'failed', ipBefore: snap.exitIp ?? null, ipAfter: null, steps: [...allSteps], step: 'mode', error: `Current mode is ${snap.mode}, not ${targetMode}.` }
      }
      if (snap.phase !== 'ready' && snap.phase !== 'active') {
        return { status: 'failed', ipBefore: snap.exitIp ?? null, ipAfter: null, steps: [...allSteps], step: 'not-ready', error: `The ${targetMode === 'warp' ? 'WARP' : 'Tor'} tunnel is not ready.` }
      }
      const active = this.activePoolLimitWindow()
      if (active !== undefined) {
        const skipped = this.activePoolLimitOutcome(targetMode, active, snap.exitIp ?? null, allSteps)
        await this.recordRotation(targetMode, skipped)
        return skipped
      }
      const reservation = await this.limiter.reserve(Math.max(1, this.config.maxRotationsPerHour.get()))
      if (!reservation.ok) {
        const error = `Rotation hourly cap reached (${reservation.used}/${reservation.limit}). Try again later.`
        const capped: RotationOutcome = {
          status: 'failed', ipBefore: snap.exitIp ?? null, ipAfter: null, steps: [...allSteps], step: 'rate-limit',
          error, retryAfterMs: reservation.retryAfterMs, retryable: false,
        }
        await this.recordRotation(targetMode, capped)
        this.logDebug(`rotate-stop mode=${targetMode} step=rate-limit used=${reservation.used}/${reservation.limit}`)
        return capped
      }
      const gen = this.generation
      this.patch({ phase: 'rotating', step: 'rotate', error: undefined, retryable: undefined })
      let outcome: RotationOutcome
      try {
        if (targetMode === 'warp') {
          if (!this.warpManager) throw new Error('WARP manager is not running.')
          outcome = await this.warpManager.rotate({
            ipBefore: snap.exitIp ?? null,
            isBurned: ip => this.history.isBurnedIp(ip),
            cancelled: () => gen !== this.generation || this.disposed,
          })
        } else {
          if (!this.torManager) throw new Error('Tor manager is not running.')
          outcome = await this.torManager.rotate({
            ipBefore: snap.exitIp ?? null,
            isBurned: ip => this.history.isBurnedIp(ip),
            ...(sessionTag !== undefined ? { sessionTag } : {}),
          })
        }
      } catch (error) {
        outcome = {
          status: 'failed', ipBefore: snap.exitIp ?? null, ipAfter: null, steps: [],
          step: 'rotate', error: errorText(error),
        }
      }
      if (gen !== this.generation || this.disposed) {
        const cancelled: RotationOutcome = { ...outcome, status: 'cancelled', retryable: false }
        await this.recordRotation(targetMode, cancelled)
        return cancelled
      }
      const warpTunnel = targetMode === 'warp' ? this.warpManager?.tunnel : undefined
      const torTunnel = targetMode === 'tor' ? this.torManager?.tunnel : undefined
      const exitIp = warpTunnel?.exitIp ?? torTunnel?.exitIp
      const now = Date.now()
      if (warpTunnel || torTunnel) {
        const rotatedOk = outcome.status === 'rotated' || outcome.status === 'unverified' || outcome.status === 'same_ip'
        this.patch({
          phase: 'ready', step: undefined, error: outcome.status === 'failed' ? outcome.error : undefined,
          retryable: outcome.status === 'failed' ? true : undefined,
          ...(exitIp ? { exitIp, verifiedAt: now } : {}),
          ...(rotatedOk ? { rotatedAt: now } : {}),
          ...(warpTunnel ? {
            warp: {
              httpUrl: warpTunnel.httpUrl,
              ...(warpTunnel.socksUrl ? { socksUrl: warpTunnel.socksUrl } : {}),
              ...(warpTunnel.healthPort !== undefined ? { healthPort: warpTunnel.healthPort } : {}),
              exitIp: warpTunnel.exitIp,
            },
          } : {}),
          ...(torTunnel ? {
            tor: {
              socksUrl: torTunnel.socksUrl,
              httpUrl: torTunnel.httpUrl,
              ...(this.snapshot.tor?.httpPort !== undefined ? { httpPort: this.snapshot.tor.httpPort } : {}),
              ...(this.snapshot.tor?.controlPort !== undefined ? { controlPort: this.snapshot.tor.controlPort } : {}),
              exitIp: torTunnel.exitIp,
            },
          } : {}),
        })
        if (rotatedOk) {
          this.identityEpoch += 1
          this.fingerprintEpoch += 1
        }
        this.startWatchdog()
      } else {
        this.stopWatchdog()
        this.patch({
          phase: 'failed', step: outcome.step ?? 'rotate',
          error: outcome.error ?? 'Rotation failed and no verified tunnel remains.',
          retryable: true,
        })
      }
      allSteps.push(...outcome.steps)
      if (outcome.status === 'failed' || outcome.status === 'cancelled') {
        const failedOutcome: RotationOutcome = {
          ...outcome,
          steps: [...allSteps],
          retryable: outcome.status === 'cancelled' ? false : (outcome.retryable ?? true),
        }
        await this.recordRotation(targetMode, failedOutcome)
        this.logDebug(`rotate mode=${targetMode} attempt=${attempt + 1}/${attempts} status=${failedOutcome.status} step=${failedOutcome.step ?? '-'} session=${sessionTag !== undefined ? 'on' : 'off'} error=${sanitizeErrorText(failedOutcome.error ?? '-').slice(0, 160)}`)
        return failedOutcome
      }
      if (!probeEnabled) {
        const done: RotationOutcome = { ...outcome, steps: [...allSteps], retryable: true }
        await this.recordRotation(targetMode, done)
        this.logDebug(`rotate mode=${targetMode} attempt=${attempt + 1}/${attempts} status=${done.status} ip=${done.ipBefore ?? '-'}->${done.ipAfter ?? '-'} probe=skipped session=${sessionTag !== undefined ? 'on' : 'off'}`)
        return done
      }
      const probe = await this.poolGateCheck(sessionTag, outcome.ipAfter ?? this.snapshot.exitIp)
      this.patch({ exitHealth: probe.verdict === 'pass' ? 'ok' : probe.verdict === 'limited' ? 'limited' : 'unknown' })
      this.logDebug(`rotate-pool mode=${targetMode} attempt=${attempt + 1}/${attempts} ip=${outcome.ipBefore ?? '-'}->${outcome.ipAfter ?? '-'} verdict=${probe.verdict} status=${probe.status ?? '-'} session=${sessionTag !== undefined ? 'on' : 'off'}`)
      const verified: RotationOutcome = {
        ...outcome,
        steps: [...allSteps],
        probeVerdict: probe.verdict,
        retryable: true,
      }
      if (probe.verdict === 'pass') {
        this.clearPoolLimitWindow('probe-pass')
        await this.recordRotation(targetMode, verified)
        return verified
      }
      if (probe.verdict === 'limited') {
        const probeExitIp = outcome.ipAfter ?? this.snapshot.exitIp
        const window = this.poolLimits.observeRefusal({
          ...(probeExitIp !== undefined ? { exitIp: probeExitIp } : {}),
          ...(probe.retryAfterMs !== undefined ? { retryAfterMs: probe.retryAfterMs } : {}),
          ...(probe.resetAt !== undefined ? { resetAt: probe.resetAt } : {}),
          ...(probe.observedAt !== undefined ? { observedAt: probe.observedAt } : {}),
          source: 'probe',
        })
        if (window !== undefined) {
          this.poolLimitWindowSeen = true
          const error = this.poolLimitMessage(window)
          const persistent: RotationOutcome = {
            ...verified,
            status: 'failed',
            step: 'pool-limit',
            error,
            retryAfterMs: window.retryAfterMs,
            probeVerdict: 'limited',
            retryable: false,
          }
          this.patch({ exitHealth: 'limited', step: 'pool-limit', error, retryable: false })
          await this.recordRotation(targetMode, persistent)
          this.logDebug(`rotate-stop mode=${targetMode} step=pool-limit evidence=${window.evidence} exits=${window.exits.join(',')} retryAfterMs=${window.retryAfterMs} resetAt=${window.resetAt} ip=${outcome.ipAfter ?? 'unknown'} attempts=${attempt + 1}/${attempts}`)
          return persistent
        }
        if (outcome.ipAfter) await this.burnIp(outcome.ipAfter, 'free-pool-limit')
        if (attempt + 1 < attempts) {
          await this.recordRotation(targetMode, verified)
          this.ctx.logger.info(`dsh-zen: rotated exit ${outcome.ipAfter ?? 'unknown'} still hits the free-pool gate; rotating again.`)
          continue
        }
        const resetAt = probe.resetAt
        const retryAfterMs = resetAt !== undefined ? Math.max(0, resetAt - Date.now()) : probe.retryAfterMs
        const resetNote = resetAt !== undefined ? ` Pool resets at ${new Date(resetAt).toISOString()}.` : ''
        const error = `Fresh exit ${outcome.ipAfter ?? 'unknown'} still hit the free-pool limit after ${attempts} attempt(s).${resetNote}`
        const persistent: RotationOutcome = {
          ...verified,
          status: 'failed',
          step: 'pool-limit',
          error,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          probeVerdict: 'limited',
          retryable: false,
        }
        this.patch({ exitHealth: 'limited', step: 'pool-limit', error, retryable: false })
        await this.recordRotation(targetMode, persistent)
        this.logDebug(`rotate-stop mode=${targetMode} step=pool-limit ip=${outcome.ipAfter ?? 'unknown'} attempts=${attempts}`)
        return persistent
      }
      const stopped: RotationOutcome = {
        ...verified,
        status: 'failed',
        step: `probe-${probe.verdict}`,
        error: `Free-pool probe did not verify the exit (${probe.verdict}${probe.status !== undefined ? `, HTTP ${probe.status}` : ''}): ${probe.detail ?? 'no detail'}`,
        probeVerdict: probe.verdict,
        retryable: false,
      }
      await this.recordRotation(targetMode, stopped)
      this.logDebug(`rotate-stop mode=${targetMode} step=probe-${probe.verdict} status=${probe.status ?? '-'}`)
      return stopped
    }
    const exhausted: RotationOutcome = {
      status: 'failed', ipBefore: firstBefore, ipAfter: null, steps: [...allSteps],
      step: 'exhausted', error: 'Rotation attempts exhausted without a verified exit.', retryable: false,
    }
    await this.recordRotation(targetMode, exhausted)
    return exhausted
  }

  /** Exact accepted free-pool inference probe through the live tunnel. */
  private async poolGateCheck(gatewaySessionTag?: string, exitIp?: string): Promise<PoolProbeResult> {
    let credential: ReturnType<typeof loadOpenCodeCredential>
    try {
      credential = loadOpenCodeCredential()
    } catch (error) {
      const detail = sanitizeErrorText(errorText(error)).slice(0, 240)
      this.logDebug(`pool-probe credential-error=${detail}`)
      return { verdict: 'auth', detail }
    }
    const headers = poolProbeHeaders({
      gatewayToken: this.gateway.token,
      accessToken: credential.accessToken,
      orgId: credential.orgId,
      sessionId: mintProbeSessionId(),
      ...(gatewaySessionTag !== undefined ? { gatewaySessionTag } : {}),
    })
    try {
      const response = await fetch(this.gateway.endpoint, {
        method: 'POST',
        headers,
        body: poolProbeBody(),
        signal: AbortSignal.timeout(ROTATE_POOL_CHECK_TIMEOUT_MS),
      })
      const observedAt = Date.now()
      const text = await readLimitedResponseText(response)
      const verdict = classifyPoolProbeResponse(response.status, text)
      const hints = parsePoolRetryHints(response.headers, text, observedAt)
      const detail = verdict === 'pass'
        ? undefined
        : sanitizeErrorText(text.replace(/\s+/g, ' ').trim()).slice(0, 200)
      this.logDebug(`pool-probe exit=${exitIp ?? this.snapshot.exitIp ?? 'unknown'} status=${response.status} verdict=${verdict}${hints.retryAfterMs !== undefined ? ` retryAfterMs=${hints.retryAfterMs}` : ''}${hints.resetAt !== undefined ? ` resetAt=${hints.resetAt}` : ''}${detail ? ` detail=${detail.slice(0, 120)}` : ''}`)
      return {
        verdict,
        status: response.status,
        observedAt,
        ...hints,
        ...(detail !== undefined && detail.length > 0 ? { detail } : {}),
      }
    } catch (error) {
      const detail = sanitizeErrorText(errorText(error)).slice(0, 200)
      this.logDebug(`pool-probe error=${detail}`)
      return { verdict: 'error', detail }
    }
  }

  private async recordRotation(mode: RotationMode, outcome: RotationOutcome): Promise<void> {
    const now = Date.now()
    const entry: RotationHistoryEntry = {
      at: now,
      mode,
      status: outcome.status,
      ipBefore: outcome.ipBefore,
      ipAfter: outcome.ipAfter,
      ...(outcome.step !== undefined ? { step: outcome.step } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
      ...(outcome.probeVerdict !== undefined ? { probeVerdict: outcome.probeVerdict } : {}),
    }
    try {
      const history = await this.history.recordRotation(entry, now)
      if (this.disposed) return
      this.patch({
        history: history.slice(0, 20),
        lastRotation: { status: entry.status, ipBefore: entry.ipBefore, ipAfter: entry.ipAfter, at: entry.at },
      })
    } catch (error) {
      this.ctx.logger.warn(`dsh-zen: could not persist rotation history: ${errorText(error)}`)
    }
  }

  async burnCurrent(reason = 'manual'): Promise<BurnedIpEntry[]> {
    const ip = this.snapshot.exitIp
    if (!ip) return this.history.burnedIps()
    return this.history.burnIp(ip, reason, this.snapshot.mode)
  }

  async burnIp(ip: string, reason = 'manual'): Promise<BurnedIpEntry[]> {
    return this.history.burnIp(ip, reason, this.snapshot.mode)
  }

  async burnHistory(): Promise<BurnedIpEntry[]> { return this.history.burnedIps() }
  async rotationHistory(limit = 20): Promise<RotationHistoryEntry[]> { return this.history.rotations(limit) }
  async ipUsage(): Promise<IpUsageEntry[]> { return this.history.ipUsage() }

  async resetUsage(): Promise<void> {
    await this.history.resetUsage()
    this.recovery.reset()
    this.strikeGate.reset()
    this.limitStreaks.clear()
    this.poolLimits.reset()
    this.poolLimitWindowSeen = false
    if (!this.disposed) this.patch({ ipUsage: [] })
  }

  async checkWrongRoute(): Promise<{ ok: boolean; message: string }> {
    const snap = this.snapshot
    if (!snap.exitIp) return { ok: false, message: 'No verified tunnel exit IP yet.' }
    if (snap.mode === 'tor') {
      const tag = this.torSessions.current()
      const probe = snap.tor?.httpUrl ? await probeTorExit(snap.tor.httpUrl, 20_000, undefined, tag) : { ok: false as const, error: 'Tor bridge endpoint missing.' }
      return probe.ok
        ? { ok: true, message: `Tor exit ${probe.ip} verified by the Tor check.` }
        : { ok: false, message: probe.error }
    }
    if (snap.mode !== 'warp') return { ok: true, message: 'Direct mode uses the normal DSH connection.' }
    const direct = await probeDirectTrace()
    const problem = classifyWrongRoute(snap.exitIp, direct)
    if (problem) return { ok: false, message: problem.message }
    return { ok: true, message: `WARP exit ${snap.exitIp} differs from the direct route.` }
  }

  async probe(target: string): Promise<EgressProbeResult> {
    const started = Date.now()
    let url: URL
    try {
      url = new URL(target)
    } catch {
      return { url: target, ok: false, durationMs: 0, error: 'Enter a valid http(s) URL.' }
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { url: target, ok: false, durationMs: 0, error: 'Only http and https URLs can be probed.' }
    }
    try {
      const response = await fetch(this.gateway.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.gateway.token}`,
          'x-zen-target': url.href,
          'x-zen-provider': 'probe',
        },
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text().catch(() => '')
      let error: string | undefined
      if (!response.ok) {
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } }
          error = parsed.error?.message ?? `HTTP ${response.status}`
        } catch {
          error = text.slice(0, 200) || `HTTP ${response.status}`
        }
      }
      const exitIp = url.hostname === 'www.cloudflare.com' ? /^ip=(.+)$/m.exec(text)?.[1]?.trim() : undefined
      return {
        url: url.href, ok: response.ok, status: response.status, durationMs: Date.now() - started,
        ...(exitIp ? { exitIp } : {}),
        ...(error !== undefined ? { error } : {}),
      }
    } catch (error) {
      return { url: url.href, ok: false, durationMs: Date.now() - started, error: errorText(error) }
    }
  }

  diagnosticsJson(): Promise<string> {
    return this.buildDiagnostics().then(data => buildDiagnosticsJson(data))
  }

  diagnosticsReport(): Promise<string> {
    return this.buildDiagnostics().then(data => buildDiagnosticsReport(data))
  }

  private async buildDiagnostics() {
    const [rotations, burnedIps, usage] = await Promise.all([
      this.history.rotations(20),
      this.history.burnedIps(),
      this.history.ipUsage(),
    ])
    return {
      snapshot: this.snapshot,
      readiness: this.readiness(),
      rotations,
      burnedIps,
      usage,
      generatedAt: Date.now(),
      versions: {
        'dsh-zen-egress': '0.1.0',
        'warp-protocol': this.config.warpProtocol.get(),
        'node': process.version,
      },
      appVersion: '0.1.0',
    }
  }

  private makeRecovery(): RecoveryWaveEngine {
    const engine = new RecoveryWaveEngine({
      maxAttempts: Math.max(1, this.config.maxAttemptsPerWave.get()),
      retryDelayMs: Math.max(0, this.config.retryDelayMs.get()),
      beforeWave: async () => {
        if (this.poolLimits.active() !== undefined) return
        await this.history.resetUsage()
        if (!this.disposed) this.patch({ ipUsage: [] })
        await this.burnCurrent('free-usage-limit')
      },
    })
    engine.bindDriver({
      rotate: async (mode, sessionId) => this.rotate(mode, undefined, sessionId),
    })
    return engine
  }

  private async onConfigChange(paths: ReadonlyArray<readonly (string | number)[]>): Promise<void> {
    const changed = new Set(paths.map(path => String(path[0])))
    const all = changed.size === 0
    const mode = this.config.mode.get()
    if ((all || changed.has('mode')) && mode !== this.snapshot.mode && !(mode === 'warp' && this.snapshot.mode === 'warp')) {
      void this.setMode(mode).catch(error => this.ctx.logger.warn(`dsh-zen: mode change failed: ${errorText(error)}`))
    } else if (this.snapshot.mode === 'warp' && (changed.has('warpProtocol') || changed.has('warpEndpoints') || changed.has('warpUpstreamProxy'))) {
      void this.setMode('warp').catch(error => this.ctx.logger.warn(`dsh-zen: WARP restart failed: ${errorText(error)}`))
    } else if (this.snapshot.mode === 'tor' && changed.has('torBridges')) {
      void this.setMode('tor').catch(error => this.ctx.logger.warn(`dsh-zen: Tor restart failed: ${errorText(error)}`))
    } else {
      if (changed.has('maxAttemptsPerWave') || changed.has('retryDelayMs')) {
        const old = this.recovery
        this.recovery = this.makeRecovery()
        void old
      }
      this.setSnapshot({ ...this.snapshot })
    }
  }

  private bindRequestFinish(): void {
    this.ctx.on('agent/request-finish', (payload, next): Promise<RequestFinishAction> => {
      if (!this.ctx.fiber.isLive) return next()
      return this.ctx.fiber.task<RequestFinishAction>(() => this.recoverRequest(payload, next))
    })
  }

  /** Ordered native lanes after the current mode, honoring fallbackChain. */
  private fallbackLanes(current: EgressMode): EgressMode[] {
    const chain: EgressMode[] = []
    for (const item of this.config.fallbackChain.get()) {
      if (item !== 'warp' && item !== 'tor' && item !== 'direct') continue
      if (!chain.includes(item)) chain.push(item)
    }
    const usable = chain.filter(lane => lane !== current)
    if (current === 'direct') return usable
    const index = chain.indexOf(current)
    // Walk the ordered chain after the current lane, then wrap to earlier
    // lanes. This avoids a dead end at the last lane (for example Tor with the
    // default [warp, tor] chain falls back to WARP).
    return index >= 0
      ? [...chain.slice(index + 1), ...chain.slice(0, index)].filter(lane => lane !== current)
      : usable
  }

  private async trySwitchFallback(current: EgressMode): Promise<EgressMode | undefined> {
    if (this.activePoolLimitWindow() !== undefined) {
      this.logDebug(`fallback-skip from=${current} reason=pool-limit`)
      return undefined
    }
    for (const lane of this.fallbackLanes(current)) {
      if (this.disposed) return undefined
      this.logDebug(`fallback-try from=${current} to=${lane}`)
      const snap = await this.switchMode(lane)
      const reached = lane === 'direct'
        ? snap.mode === 'direct' && snap.phase === 'off'
        : snap.mode === lane && (snap.phase === 'ready' || snap.phase === 'active')
      if (reached) {
        this.logDebug(`fallback-ok from=${current} to=${lane}`)
        return lane
      }
      this.logDebug(`fallback-fail from=${current} to=${lane} phase=${snap.phase} error=${sanitizeErrorText(snap.error ?? snap.phase).slice(0, 160)}`)
      this.ctx.logger.warn(`dsh-zen: fallback to ${lane} failed: ${sanitizeErrorText(snap.error ?? snap.phase)}`)
    }
    return undefined
  }

  private async recoverRequest(
    payload: RequestFinishPayload,
    next: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> {
    const agent = payload.agent
    const sessionId = agent ? String(agent.session.id) : undefined
    if (payload.reason.kind !== 'error') {
      // A success proves the current route works again; clear the streak.
      if (!payload.signal.aborted) {
        if (payload.config.provider === 'opencode-zen') this.clearPoolLimitWindow('request-success')
        if (sessionId !== undefined) {
          this.strikeGate.clear(sessionId)
          this.limitStreaks.delete(sessionId)
          if (this.snapshot.exitHealth !== undefined && this.snapshot.exitHealth !== 'ok') {
            this.patch({ exitHealth: 'ok' })
          }
        }
      }
      return next()
    }
    if (payload.signal.aborted) return next()
    const provider = payload.config.provider
    if (provider !== 'opencode-zen' && provider !== 'kilo-free') return next()
    const baseUrl = provider === 'opencode-zen'
      ? this.config.opencodeZenBaseUrl.get()
      : this.config.kiloFreeBaseUrl.get()
    let host = ''
    try { host = new URL(baseUrl).hostname } catch { return next() }
    const failure = payload.reason.failure
    const status = failure.status ?? 0
    let detection = detectFreeUsageLimit({ url: baseUrl, status }, failure.message)
    if (!detection.limit && failure.code === 'FREE_USAGE_LIMIT') {
      detection = { limit: true, reason: 'adapter-free-limit' }
    }
    this.logDebug(`request-finish provider=${provider} status=${status} code=${failure.code ?? '-'} limit=${detection.limit} reason=${detection.reason} retryAfterMs=${failure.providerRetryAfterMs ?? '-'} mode=${this.snapshot.mode} session=${sessionId ?? '-'} msg=${failure.message.slice(0, 120)}`)
    if (detection.limit && this.snapshot.exitIp) this.patch({ exitHealth: 'limited' })
    if (provider === 'opencode-zen' && detection.limit) {
      this.activePoolLimitWindow()
      const retryAfterMs = failure.providerRetryAfterMs
      const observedAt = Date.now()
      const resetAt = retryAfterMs !== undefined ? observedAt + retryAfterMs : undefined
      const window = this.poolLimits.observeRefusal({
        ...(this.snapshot.exitIp ? { exitIp: this.snapshot.exitIp } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(resetAt !== undefined ? { resetAt } : {}),
        observedAt,
        source: 'request',
      })
      if (window !== undefined) {
        this.poolLimitWindowSeen = true
        const error = this.poolLimitMessage(window)
        this.patch({ exitHealth: 'limited', step: 'pool-limit', error, retryable: false })
        this.logDebug(`recovery-skip reason=pool-limit evidence=${window.evidence} exits=${window.exits.join(',')} retryAfterMs=${window.retryAfterMs} resetAt=${window.resetAt} session=${sessionId ?? '-'} mode=${this.snapshot.mode}`)
        return next()
      }
    }
    const snap = this.snapshot
    const mode = snap.mode
    // Direct mode has no tunnel to rotate. When auto-reset and auto-switch are
    // both enabled, try the configured fallback lanes and retry the failed
    // request once a tunnel is ready; otherwise restore Direct and let the
    // failure surface.
    if (mode === 'direct') {
      if (!detection.limit) return next()
      if (!this.config.autoReset.get() || !this.config.autoSwitch.get()) return next()
      if (sessionId !== undefined && !this.strikeGate.admit(sessionId)) return next()
      const switched = await this.tryAutoSwitchFromDirect()
      if (payload.signal.aborted || this.disposed) return next()
      this.logDebug(`direct-autoswitch switched=${switched} session=${sessionId ?? '-'}`)
      return switched ? { kind: 'retry' } : next()
    }
    // RequestFinishPayload carries no probe or purpose field; auxiliary
    // ctx.llm.stream() calls with purposes bypass the agent request-finish hook.
    if (!shouldHandleLimit(detection, {
      mode,
      ...(provider === 'opencode-zen' ? { host } : {}),
    })) return next()
    if (snap.phase !== 'ready' && snap.phase !== 'active') return next()
    if (!isRotationMode(mode)) return next()
    // Stand down when this session keeps failing despite fresh exits.
    if (sessionId !== undefined && !this.strikeGate.admit(sessionId)) {
      this.logDebug(`recovery-skip reason=strike-cap session=${sessionId} mode=${mode}`)
      return next()
    }
    const threshold = Math.max(1, this.config.fallbackAfterLimits.get())
    if (sessionId !== undefined) {
      const streak = (this.limitStreaks.get(sessionId) ?? 0) + 1
      if (streak >= threshold) {
        this.logDebug(`fallback-trigger session=${sessionId} streak=${streak} threshold=${threshold} mode=${mode} chain=${this.config.fallbackChain.get().join('>')}`)
        const nextLane = await this.trySwitchFallback(mode)
        if (nextLane !== undefined) {
          this.limitStreaks.delete(sessionId)
          this.strikeGate.clear(sessionId)
          this.logDebug(`fallback-switched session=${sessionId} from=${mode} to=${nextLane}`)
          if (payload.signal.aborted || this.disposed) return next()
          return { kind: 'retry' }
        }
        this.limitStreaks.set(sessionId, streak)
        this.logDebug(`fallback-exhausted session=${sessionId} streak=${streak} mode=${mode}`)
        return next()
      }
      this.limitStreaks.set(sessionId, streak)
      this.logDebug(`limit-streak session=${sessionId} count=${streak}/${threshold} mode=${mode}`)
    }
    const depth = agent?.session.header.delegationDepth
      ?? (agent?.session.header.parentSession !== undefined ? 1 : 0)
    const result = await this.recovery.handle({
      participant: {
        sessionId: sessionId ?? 'unknown-session',
        parentDepth: depth ?? 0,
        mode,
        autoReset: this.config.autoReset.get(),
        autoRotate: this.config.autoRotate.get(),
        autoContinue: this.config.autoContinue.get(),
      },
      failedRequestId: `${String(payload.attemptId)}:${payload.turn}:${payload.step}`,
      detect: detection.limit,
    })
    if (payload.signal.aborted || this.disposed) return next()
    const lastRotation = result.rotations.at(-1)
    this.logDebug(`recovery action=${result.action} ok=${result.ok} reason=${result.reason ?? '-'} retryAfterMs=${result.retryAfterMs ?? '-'} session=${sessionId ?? '-'} rotations=${result.rotations.length} last=${lastRotation ? `${lastRotation.status}/${lastRotation.step ?? '-'}/${lastRotation.probeVerdict ?? '-'}/retryable=${lastRotation.retryable ?? 'default'}/retryAfterMs=${lastRotation.retryAfterMs ?? '-'}` : '-'}`)
    if (result.action === 'rotate') {
      return { kind: 'retry' }
    }
    if (result.action === 'continue' && result.prompt) {
      try {
        const message = createUserMessage({
          content: [{ type: 'text', text: result.prompt }],
          source: { kind: 'zen-recovery' },
        })
        agent?.followup(message)
      } catch (error) {
        this.ctx.logger.warn(`dsh-zen: could not queue automatic continue: ${errorText(error)}`)
      }
      return next()
    }
    return next()
  }

  private registerCommands(): void {
    this.ctx.inject(['commands'], (scope) => {
      const register = (
        name: string,
        description: string,
        handler: (invocation: CommandInvocation) => Promise<CommandResult> | CommandResult,
        inputHint?: string,
      ): void => {
        scope.effect(() => scope.commands.register({
          name,
          description,
          ...(inputHint ? { input: { hint: inputHint } } : {}),
          handler,
        }))
      }
      register('rotateip', 'Rotate the active WARP or Tor exit IP', async () => {
        const outcome = await this.rotate()
        if (outcome.status === 'rotated' || outcome.status === 'unverified') {
          return { kind: 'success', text: `Rotated exit IP: ${outcome.ipBefore ?? 'unknown'} -> ${outcome.ipAfter ?? 'unknown'}.` }
        }
        if (outcome.status === 'same_ip') {
          return { kind: 'error', text: `Exit IP did not change (${outcome.ipAfter ?? 'unknown'}).` }
        }
        return { kind: 'error', text: outcome.error ?? `Rotation ${outcome.status}.` }
      })
      register('rotate', 'Alias for /rotateip', async () => this.runCommand('rotateip', async () => this.rotate()))
      register('resetusage', 'Reset local dsh-zen per-IP usage counters', async () => {
        await this.resetUsage()
        return { kind: 'success', text: 'Local usage counters reset.' }
      })
      register('status', 'Show dsh-zen egress mode, technique, exit IP, and readiness', async () => {
        if (this.snapshot.mode === 'direct') await this.refreshDirectExitIfStale()
        const snap = this.snapshot
        const ready = this.readiness()
        const chain = this.config.fallbackChain.get()
        const lines = [
          `Mode: ${snap.mode} (${snap.phase})`,
          `Technique: ${this.activeTechnique()}`,
          snap.exitIp ? `Exit IP: ${snap.exitIp}` : 'Exit IP: unverified',
          `Exit health: ${snap.exitHealth ?? 'unknown'}`,
          `Auto-switch: ${this.config.autoSwitch.get() ? 'on' : 'off'}`,
          `Fallback: ${chain.length > 0 ? chain.join(' -> ') : 'none'} after ${this.config.fallbackAfterLimits.get()} consecutive limits`,
          `Readiness: ${ready.ready ? 'ready' : 'not ready'}`,
          ...ready.items.filter(item => !item.ok).map(item => `- ${item.label}: ${item.detail}`),
        ]
        if (snap.error) lines.push(`Error: ${sanitizeErrorText(snap.error)}`)
        return { kind: 'success', text: lines.join('\n') }
      })
      register('diagnostics', 'Copy-safe redacted dsh-zen diagnostics report', async () => {
        const report = await this.diagnosticsReport()
        return { kind: 'success', text: report }
      })
      register('route', 'Preview which route a URL takes', (invocation) => {
        const target = invocation.rawInput.trim()
        if (!target) return { kind: 'error', text: 'Usage: /route <http(s) URL>' }
        const preview = this.previewRoute(target)
        const lines = [
          `URL: ${preview.url}`,
          preview.host ? `Host: ${preview.host}` : undefined,
          `Mode: ${preview.mode}`,
          preview.route ? `Route: ${preview.route} (${preview.reason ?? 'selected'})` : undefined,
          preview.transport ? `Transport: ${preview.transport}` : undefined,
          preview.ok ? 'Ready: yes' : `Error: ${preview.error ?? 'not ready'}`,
        ].filter((line): line is string => line !== undefined)
        return preview.ok ? { kind: 'success', text: lines.join('\n') } : { kind: 'error', text: lines.join('\n') }
      }, '<url>')
      register('probe', 'Verify the current exit IP or probe a URL through the active egress route', async (invocation) => {
        const target = invocation.rawInput.trim()
        if (!target) {
          const exit = await this.probeExit()
          if (exit.ok) return { kind: 'success', text: `Exit IP verified: ${exit.ip ?? 'unknown'}.` }
          return { kind: 'error', text: `Exit probe failed: ${exit.error ?? 'unknown error'}` }
        }
        const result = await this.probe(target)
        if (result.ok) {
          return {
            kind: 'success',
            text: `Probe OK (${result.status ?? 200}) in ${result.durationMs}ms${result.exitIp ? ` · exit ${result.exitIp}` : ''}.`,
          }
        }
        return { kind: 'error', text: `Probe failed: ${result.error ?? 'unknown error'}` }
      }, '[url]')
      register('burn', 'Burn the current exit IP or a specific IP', async (invocation) => {
        const target = invocation.rawInput.trim()
        if (target) {
          const burned = await this.burnIp(target, 'manual')
          return { kind: 'success', text: `Burned ${target}. Tracked burned entries: ${burned.length}.` }
        }
        const ip = this.snapshot.exitIp
        if (!ip) return { kind: 'error', text: 'No verified exit IP to burn.' }
        const burned = await this.burnCurrent('manual')
        return { kind: 'success', text: `Burned current exit ${ip}. Tracked burned entries: ${burned.length}.` }
      }, '[ip]')
      register('history', 'Show recent rotations, burned IPs, and usage', async () => {
        const [rotations, burned, usage] = await Promise.all([
          this.history.rotations(10), this.history.burnedIps(), this.history.ipUsage(),
        ])
        const lines = [
          `Rotations: ${rotations.length === 0 ? 'none' : rotations.map(r => `${new Date(r.at).toISOString()} ${r.mode} ${r.status} ${r.ipBefore ?? '?'}->${r.ipAfter ?? '?'}${r.probeVerdict ? ` probe=${r.probeVerdict}` : ''}${r.step ? ` step=${r.step}` : ''}`).join('; ')}`,
          `Burned IPs: ${burned.length === 0 ? 'none' : burned.slice(0, 10).map(b => b.ip).join(', ')}`,
          `Usage: ${usage.length === 0 ? 'none' : usage.slice(0, 10).map(u => `${u.ip}:${u.requests}req/${u.tokens}tok`).join(', ')}`,
        ]
        return { kind: 'success', text: lines.join('\n') }
      })
      const switchModeCommand = async (mode: EgressMode): Promise<CommandResult> => {
        const snap = await this.switchMode(mode)
        const reached = mode === 'direct'
          ? snap.mode === 'direct' && snap.phase === 'off'
          : snap.mode === mode && (snap.phase === 'ready' || snap.phase === 'active')
        if (!reached) {
          return { kind: 'error', text: sanitizeErrorText(snap.error ?? `Could not switch to ${mode}.`) }
        }
        return {
          kind: 'success',
          text: `Egress mode set to ${mode}${mode === 'direct' ? '.' : ` (${snap.phase}${snap.exitIp ? `, exit ${snap.exitIp}` : ''}).`}`,
        }
      }
      register('mode', 'Switch egress mode: direct, warp, or tor', async (invocation) => {
        const value = invocation.rawInput.trim().toLowerCase()
        if (value !== 'direct' && value !== 'warp' && value !== 'tor') {
          return { kind: 'error', text: 'Usage: /mode <direct|warp|tor>' }
        }
        return switchModeCommand(value)
      }, '<direct|warp|tor>')
      register('direct', 'Switch egress mode to Direct', () => switchModeCommand('direct'))
      register('warp', 'Switch egress mode to WARP', () => switchModeCommand('warp'))
      register('tor', 'Switch egress mode to Tor', () => switchModeCommand('tor'))
      register('autoswitch', 'Enable or disable automatic WARP/Tor failover from Direct free limits', async (invocation) => {
        const value = invocation.rawInput.trim().toLowerCase()
        if (value === '') {
          return { kind: 'success', text: `Auto-switch is ${this.config.autoSwitch.get() ? 'on' : 'off'}. Usage: /autoswitch on|off` }
        }
        if (value !== 'on' && value !== 'off') {
          return { kind: 'error', text: 'Usage: /autoswitch on|off' }
        }
        const enabled = value === 'on'
        const saved = await this.persistSettings({ autoSwitch: enabled })
        if (!saved.ok) return { kind: 'error', text: saved.error ?? 'Could not save auto-switch setting.' }
        return { kind: 'success', text: `Auto-switch ${enabled ? 'on' : 'off'}.` }
      }, '[on|off]')
      register('larp', 'Open dsh-zen settings', () => ({
        kind: 'success',
        text: 'Opening dsh-zen settings.',
      }))
    })
  }

  private async runCommand(_name: string, action: () => Promise<RotationOutcome>): Promise<CommandResult> {
    const outcome = await action()
    if (outcome.status === 'rotated' || outcome.status === 'unverified') {
      return { kind: 'success', text: `Rotated exit IP: ${outcome.ipBefore ?? 'unknown'} -> ${outcome.ipAfter ?? 'unknown'}.` }
    }
    return { kind: 'error', text: outcome.error ?? `Rotation ${outcome.status}.` }
  }
}
