/** Shared egress vocabulary and fail-closed error. */
import type { PoolProbeVerdict } from './probe.js'

export type EgressMode = 'direct' | 'warp' | 'tor'
export type EgressPhase = 'off' | 'starting' | 'ready' | 'active' | 'rotating' | 'failed' | 'stopping'
export type RotationMode = Exclude<EgressMode, 'direct'>

export type RouteReason =
  | 'selected'
  | 'loopback'
  | 'private'
  | 'tor-host'
  | 'not-tor-host'
  | 'not-ready'

export interface RouteDecision {
  readonly route: EgressMode
  readonly reason: RouteReason
}

export interface WarpEndpoint {
  readonly httpUrl: string
  readonly socksUrl?: string
  readonly healthPort?: number
  readonly exitIp?: string
}

export interface TorEndpoint {
  readonly socksUrl: string
  readonly httpUrl: string
  readonly httpPort?: number
  readonly controlPort?: number
  readonly exitIp?: string
}

export interface RotationHistoryEntry {
  readonly at: number
  readonly mode: string
  readonly status: string
  readonly ipBefore: string | null
  readonly ipAfter: string | null
  readonly step?: string
  readonly error?: string
  readonly retryAfterMs?: number
  readonly probeVerdict?: PoolProbeVerdict
}

export interface BurnedIpEntry {
  readonly ip: string
  readonly at: number
  readonly reason: string
  readonly mode?: string
}

export interface IpUsageEntry {
  readonly ip: string
  requests: number
  tokens: number
  readonly firstAt: number
  lastAt: number
  burnedAt?: number
}

export interface RequestLogEntry {
  readonly at: number
  readonly host: string
  readonly route: EgressMode
  readonly reason: RouteReason
  readonly status?: number
  readonly durationMs?: number
  readonly provider?: string
  readonly model?: string
  readonly ip?: string
}

export interface Installing {
  readonly id: string
  readonly name: string
  readonly version: string
}

export interface EgressSnapshot {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step?: string
  readonly error?: string
  readonly retryable?: boolean
  readonly exitIp?: string
  readonly verifiedAt?: number
  readonly activeAt?: number
  readonly rotatedAt?: number
  /** Whether the current exit passes the provider free-pool gate. */
  readonly exitHealth?: 'ok' | 'limited' | 'unknown'
  readonly lastRotation?: {
    readonly status: string
    readonly ipBefore: string | null
    readonly ipAfter: string | null
    readonly at: number
  }
  readonly history?: readonly RotationHistoryEntry[]
  readonly requestLog?: readonly RequestLogEntry[]
  readonly ipUsage?: readonly IpUsageEntry[]
  readonly installing?: Installing
  readonly warp?: WarpEndpoint
  readonly tor?: TorEndpoint
}

export class EgressNotReadyError extends Error {
  readonly code = 'EGRESS_NOT_READY' as const
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step: string | undefined
  readonly retryable: boolean

  constructor(snapshot: EgressSnapshot, detail?: string) {
    const label = snapshot.mode === 'warp' ? 'WARP' : snapshot.mode === 'tor' ? 'Tor' : 'Egress'
    const parts: string[] = []
    if (snapshot.step) parts.push(snapshot.step)
    if (snapshot.error && snapshot.error !== snapshot.step) parts.push(snapshot.error)
    if (detail) parts.push(detail)
    const reason = parts.join(': ').trim().replace(/\.+$/, '')
    const hasActionableGuidance = /Network settings|switch to Direct|use Direct/i.test(reason)
    super(
      reason
        ? `${label} is not ready: ${reason}.${hasActionableGuidance ? '' : ' Open Network settings or switch to Direct.'}`
        : `${label} is not ready. Open Network settings or switch to Direct.`,
    )
    this.name = 'EgressNotReadyError'
    this.mode = snapshot.mode
    this.phase = snapshot.phase
    this.step = snapshot.step
    this.retryable = snapshot.retryable !== false
  }
}

export class TunnelError extends Error {
  readonly code: string
  readonly step: string | undefined
  readonly retryable: boolean

  constructor(code: string, message: string, options: { step?: string; retryable?: boolean } = {}) {
    super(message)
    this.name = 'TunnelError'
    this.code = code
    this.step = options.step
    this.retryable = options.retryable ?? true
  }
}

export type RotationStatus = 'rotated' | 'same_ip' | 'unverified' | 'failed' | 'cancelled'

export interface RotationOutcome {
  readonly status: RotationStatus
  readonly ipBefore: string | null
  readonly ipAfter: string | null
  readonly steps: string[]
  readonly step?: string
  readonly error?: string
  readonly retryAfterMs?: number
  /** Result of the exact free-pool probe after rotation, when enabled. */
  readonly probeVerdict?: PoolProbeVerdict
  /** False when callers must not loop another rotation on this outcome. */
  readonly retryable?: boolean
}
