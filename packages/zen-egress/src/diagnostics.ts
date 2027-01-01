/** Redacted human and JSON diagnostics reports. Never includes prompts, API keys, or request bodies. */
import { redactProxyEndpoint, sanitizeErrorText } from './redact.js'
import type { EgressReadiness } from './readiness.js'
import type { BurnedIpEntry, EgressSnapshot, IpUsageEntry, RotationHistoryEntry } from './types.js'

export interface DiagnosticsInput {
  readonly snapshot: EgressSnapshot
  readonly readiness: EgressReadiness
  readonly rotations?: readonly RotationHistoryEntry[]
  readonly burnedIps?: readonly BurnedIpEntry[]
  readonly usage?: readonly IpUsageEntry[]
  readonly generatedAt?: number
  readonly versions?: Readonly<Record<string, string>>
  readonly appVersion?: string
}

export function redactSnapshot(snapshot: EgressSnapshot): EgressSnapshot {
  return {
    ...snapshot,
    ...(snapshot.error !== undefined ? { error: sanitizeErrorText(snapshot.error) } : {}),
    ...(snapshot.step !== undefined ? { step: sanitizeErrorText(snapshot.step) } : {}),
    ...(snapshot.warp ? { warp: redactProxyEndpoint(snapshot.warp) } : {}),
    ...(snapshot.tor ? { tor: redactProxyEndpoint(snapshot.tor) } : {}),
    ...(snapshot.requestLog ? { requestLog: snapshot.requestLog.slice(0, 100) } : {}),
    ...(snapshot.ipUsage ? { ipUsage: snapshot.ipUsage.slice(0, 100) } : {}),
  }
}

function rotationView(entry: RotationHistoryEntry, withError: boolean): Record<string, unknown> {
  return {
    at: entry.at,
    mode: entry.mode,
    status: entry.status,
    ipBefore: entry.ipBefore,
    ipAfter: entry.ipAfter,
    ...(entry.step !== undefined ? { step: entry.step } : {}),
    ...(withError && entry.error !== undefined ? { error: sanitizeErrorText(entry.error) } : {}),
    ...(entry.retryAfterMs !== undefined ? { retryAfterMs: entry.retryAfterMs } : {}),
  }
}

function structured(input: DiagnosticsInput): Record<string, unknown> {
  const snapshot = redactSnapshot(input.snapshot)
  return {
    generatedAt: input.generatedAt ?? Date.now(),
    ...(input.appVersion !== undefined ? { appVersion: input.appVersion } : {}),
    ...(input.versions !== undefined ? { versions: { ...input.versions } } : {}),
    mode: snapshot.mode,
    phase: snapshot.phase,
    ...(snapshot.step !== undefined ? { step: snapshot.step } : {}),
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    exitIp: snapshot.exitIp ?? null,
    verifiedAt: snapshot.verifiedAt ?? null,
    activeAt: snapshot.activeAt ?? null,
    rotatedAt: snapshot.rotatedAt ?? null,
    readiness: {
      ready: input.readiness.ready,
      mode: input.readiness.mode,
      items: input.readiness.items.map(item => ({
        ...item,
        detail: sanitizeErrorText(item.detail),
        ...(item.hint !== undefined ? { hint: sanitizeErrorText(item.hint) } : {}),
      })),
    },
    endpoints: {
      ...(snapshot.warp ? { warp: snapshot.warp } : {}),
      ...(snapshot.tor ? { tor: snapshot.tor } : {}),
    },
    rotations: (input.rotations ?? []).slice(0, 20).map(entry => rotationView(entry, true)),
    burnedIps: (input.burnedIps ?? []).slice(0, 50).map(entry => ({
      ...entry,
      reason: sanitizeErrorText(entry.reason),
      ...(entry.mode !== undefined ? { mode: sanitizeErrorText(entry.mode) } : {}),
    })),
    usage: (input.usage ?? []).slice(0, 50).map(entry => ({ ...entry })),
  }
}

export function buildDiagnosticsJson(input: DiagnosticsInput): string {
  return JSON.stringify(structured(input), null, 2)
}

export function buildDiagnosticsReport(input: DiagnosticsInput): string {
  const data = structured(input)
  const generatedAt = typeof data.generatedAt === 'number' ? new Date(data.generatedAt).toISOString() : 'unknown'
  const snapshot = input.snapshot
  const lines: string[] = []
  lines.push('dsh-zen diagnostics')
  lines.push(`generated: ${generatedAt}`)
  if (input.appVersion !== undefined) lines.push(`app: dsh-zen ${input.appVersion}`)
  if (input.versions !== undefined) {
    for (const [name, version] of Object.entries(input.versions)) lines.push(`version ${name}: ${version}`)
  }
  lines.push(`mode: ${snapshot.mode}`)
  lines.push(`phase: ${snapshot.phase}`)
  if (snapshot.step !== undefined) lines.push(`step: ${sanitizeErrorText(snapshot.step)}`)
  if (snapshot.error !== undefined) lines.push(`error: ${sanitizeErrorText(snapshot.error)}`)
  lines.push(`exit IP: ${snapshot.exitIp ?? 'unverified'}`)
  lines.push(`verified at: ${snapshot.verifiedAt !== undefined ? new Date(snapshot.verifiedAt).toISOString() : 'never'}`)
  if (snapshot.rotatedAt !== undefined) lines.push(`last rotation: ${new Date(snapshot.rotatedAt).toISOString()}`)
  lines.push('')
  lines.push('Readiness:')
  for (const item of input.readiness.items) {
    lines.push(`- [${item.ok ? 'ok' : 'missing'}] ${item.id}: ${item.label} — ${sanitizeErrorText(item.detail)}`)
    if (item.hint) lines.push(`  hint: ${sanitizeErrorText(item.hint)}`)
  }
  if (snapshot.warp) {
    lines.push('')
    lines.push(`WARP endpoint: ${redactProxyEndpoint(snapshot.warp).httpUrl ?? 'n/a'}`)
  }
  if (snapshot.tor) {
    const tor = redactProxyEndpoint(snapshot.tor)
    lines.push('')
    lines.push(`Tor SOCKS: ${tor.socksUrl ?? 'n/a'}`)
    lines.push(`Tor HTTP bridge: ${tor.httpUrl ?? 'n/a'}`)
  }
  const rotations = (input.rotations ?? []).slice(0, 20)
  lines.push('')
  lines.push(`Rotations (${rotations.length}):`)
  if (rotations.length === 0) lines.push('- none')
  for (const entry of rotations) {
    const error = entry.error !== undefined ? ` error=${sanitizeErrorText(entry.error)}` : ''
    lines.push(`- ${new Date(entry.at).toISOString()} ${entry.mode} ${entry.status} ${entry.ipBefore ?? '?'} -> ${entry.ipAfter ?? '?'}${entry.step ? ` step=${sanitizeErrorText(entry.step)}` : ''}${error}`)
  }
  const burned = (input.burnedIps ?? []).slice(0, 50)
  lines.push('')
  lines.push(`Burned identities (${burned.length}):`)
  if (burned.length === 0) lines.push('- none')
  for (const entry of burned) {
    lines.push(`- ${entry.ip} since ${new Date(entry.at).toISOString()} (${sanitizeErrorText(entry.reason)})`)
  }
  const usage = (input.usage ?? []).slice(0, 50)
  lines.push('')
  lines.push(`Per-IP usage (${usage.length}):`)
  if (usage.length === 0) lines.push('- none')
  for (const entry of usage) {
    lines.push(`- ${entry.ip}: requests=${entry.requests} tokens=${entry.tokens} last=${new Date(entry.lastAt).toISOString()}`)
  }
  return `${lines.join('\n')}\n`
}
