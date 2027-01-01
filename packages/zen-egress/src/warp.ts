/** App-owned WARP tunnel: MASQUE (usque) and WireGuard (wireproxy + wgcf). */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { ensureDependency, findDependency } from './deps.js'
import { registrationEnv, withoutProxyEnv } from './env.js'
import { missingAssetMessage, resolveAsset } from './manifest.js'
import { spawnSupervised, stopSupervisedPid, tailLogLines, type ManagedChild } from './supervisor.js'
import { pickFreePort, runProcess, sleep } from './util.js'
import { probeWarpTrace } from './verify.js'
import { canonicalEgressIdentity } from './identity.js'
import type { Installing, RotationOutcome, WarpEndpoint } from './types.js'

export type WarpProtocol = 'masque' | 'wireguard'

export const DEFAULT_WARP_ENDPOINTS = [
  '162.159.192.1:2408', '162.159.195.1:2408', '162.159.192.1:4198', '162.159.192.1:1701',
  '188.114.97.1:4500', '162.159.192.1:4500', '162.159.193.1:2408', '188.114.96.1:2408',
  '162.159.192.1:500', '162.159.193.1:500', '162.159.193.1:4500', '162.159.192.1:854',
] as const
export const WARP_MTU = 1280
export const WARP_KEEPALIVE_SECS = 15
export const REGISTRATION_BACKOFF_MS = 15 * 60_000
const MASQUE_LISTENER_MARKER = 'L4 HTTP proxy listening on'

export function validWarpEndpoint(value: string): boolean {
  const trimmed = value.trim()
  if (!/^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):\d{1,5}$/.test(trimmed)) return false
  const port = Number(trimmed.slice(trimmed.lastIndexOf(':') + 1))
  return Number.isInteger(port) && port > 0 && port <= 65_535
}

export function warpEndpointPool(configured?: readonly string[]): string[] {
  const env = process.env.DSH_ZEN_WARP_ENDPOINTS
  const list = configured && configured.length > 0 ? configured : env !== undefined
    ? env.split(',').map(v => v.trim()).filter(Boolean)
    : [...DEFAULT_WARP_ENDPOINTS]
  const valid = list.filter(validWarpEndpoint)
  return valid.length > 0 ? valid : [...DEFAULT_WARP_ENDPOINTS]
}

export function randomCredential(): string {
  return randomBytes(18).toString('base64url')
}

export function parseMasqueEndpoint(value: string): { host: string; port: number; family: 'v4' | 'v6' | 'host' } | undefined {
  const trimmed = value.trim()
  if (!validWarpEndpoint(trimmed)) return undefined
  const index = trimmed.lastIndexOf(':')
  const port = Number(trimmed.slice(index + 1))
  let host = trimmed.slice(0, index)
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) && host.split('.').every(part => Number(part) <= 255)) return { host, port, family: 'v4' }
  if (host.includes(':')) return { host, port, family: 'v6' }
  if (/^[\d.]+$/.test(host)) return undefined
  return { host, port, family: 'host' }
}

export function usqueRegisterArgs(configPath: string): string[] {
  return ['register', '--accept-tos', '--config', configPath]
}
export function usqueEnrollArgs(configPath: string): string[] {
  return ['enroll', '--regen-key', '--config', configPath]
}
export function usqueProxyArgs(options: { configPath: string; port: number; username: string; password: string; connectPort?: number }): string[] {
  return [
    'l4-http-proxy', '--config', options.configPath, '--bind', '127.0.0.1', '--port', String(options.port),
    '--username', options.username, '--password', options.password,
    ...(options.connectPort !== undefined ? ['--connect-port', String(options.connectPort)] : []),
  ]
}

export function rewriteMasqueConfig(text: string, endpoint: string): string | undefined {
  const parsed = parseMasqueEndpoint(endpoint)
  if (!parsed || parsed.family === 'host') return undefined
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const config = { ...(value as Record<string, unknown>) }
  if (parsed.family === 'v4') {
    config.endpoint_v4 = parsed.host; config.endpoint_h2_v4 = parsed.host
    config.endpoint_v6 = ''; config.endpoint_h2_v6 = ''
  } else {
    config.endpoint_v6 = parsed.host; config.endpoint_h2_v6 = parsed.host
    config.endpoint_v4 = ''; config.endpoint_h2_v4 = ''
  }
  return `${JSON.stringify(config, null, 2)}\n`
}

export function renderWireproxyConfig(options: {
  profilePath: string; httpPort: number; socksPort: number
  httpUsername: string; httpPassword: string; socksUsername: string; socksPassword: string
}): string {
  return [
    `WGConfig = ${options.profilePath}`,
    '[http]',
    `BindAddress = 127.0.0.1:${options.httpPort}`,
    `Username = ${options.httpUsername}`,
    `Password = ${options.httpPassword}`,
    '[Socks5]',
    `BindAddress = 127.0.0.1:${options.socksPort}`,
    `Username = ${options.socksUsername}`,
    `Password = ${options.socksPassword}`,
    '',
  ].join('\n')
}

function sectionRange(lines: string[], name: string): { start: number; end: number } | undefined {
  const header = new RegExp(`^\\s*\\[${name}\\]\\s*$`)
  const start = lines.findIndex(line => header.test(line))
  if (start === -1) return undefined
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[[^\]]+\]\s*$/.test(lines[i]!)) { end = i; break }
  }
  return { start, end }
}
function upsertLine(lines: string[], section: { start: number; end: number }, key: string, value: string): void {
  const pattern = new RegExp(`^\\s*${key}\\s*=`, 'i')
  for (let i = section.start + 1; i < section.end; i++) {
    if (pattern.test(lines[i]!)) { lines[i] = `${key} = ${value}`; return }
  }
  let at = section.end
  while (at > section.start + 1 && lines[at - 1]!.trim() === '') at--
  lines.splice(at, 0, `${key} = ${value}`)
}
export function tuneWarpProfile(profile: string, endpoint?: string): string {
  const lines = profile.split(/\r?\n/).filter(line => !/^\s*CheckAlive(?:Interval)?\s*=/i.test(line))
  const iface = sectionRange(lines, 'Interface')
  if (iface) upsertLine(lines, iface, 'MTU', String(WARP_MTU))
  const peer = sectionRange(lines, 'Peer')
  if (peer) {
    upsertLine(lines, peer, 'PersistentKeepalive', String(WARP_KEEPALIVE_SECS))
    if (endpoint && validWarpEndpoint(endpoint)) upsertLine(lines, peer, 'Endpoint', endpoint.trim())
  }
  return lines.join('\n')
}

export interface WarpTunnel extends WarpEndpoint {
  readonly protocol: WarpProtocol
  readonly dir: string
  readonly pidFile: string
  readonly logPath: string
  readonly exitIp: string
  readonly httpUrl: string
  readonly socksUrl?: string
  readonly healthPort?: number
}

export interface WarpManagerOptions {
  readonly root: string
  readonly protocol: WarpProtocol
  readonly upstreamProxy?: string
  readonly endpoints?: readonly string[]
  readonly traceTimeoutMs?: number
  readonly readyTimeoutMs?: number
  readonly skipDependencies?: boolean
  readonly log?: (line: string) => void
  readonly onInstalling?: (info: Installing | undefined) => void
  readonly wrongRouteCheck?: (exitIp: string) => Promise<void>
}

type Failure = { ok: false; step: string; error: string; retryAfterMs?: number; logTail?: string[] }

export class WarpManager {
  readonly dir: string
  private child: ManagedChild | undefined
  private current: WarpTunnel | undefined
  private rotationCounter = 0

  constructor(readonly options: WarpManagerOptions) {
    this.dir = join(options.root, 'warp')
  }

  get tunnel(): WarpTunnel | undefined { return this.current }
  registrationBackoffRemaining(now = Date.now()): number { return this.readBackoff(now) }
  private log(line: string): void { this.options.log?.(line) }

  private async ensureAsset(id: 'usque' | 'wireproxy' | 'wgcf'): Promise<{ ok: true; path: string } | Failure> {
    const existing = findDependency(id, this.options.root)
    if (existing) return { ok: true, path: existing }
    if (this.options.skipDependencies) {
      return { ok: false, step: 'dependency', error: `Missing WARP dependency: ${id}` }
    }
    if (!resolveAsset(id)) return { ok: false, step: 'dependency', error: missingAssetMessage(id) }
    const result = await ensureDependency(id, {
      root: this.options.root,
      ...(this.options.onInstalling ? { onInstalling: this.options.onInstalling } : {}),
    })
    if (!result.ok) return { ok: false, step: `install-${id}`, error: result.error }
    return { ok: true, path: result.path }
  }

  private backoffFile(): string { return join(this.dir, 'registration-backoff.json') }
  private readBackoff(now = Date.now()): number {
    try {
      const value = JSON.parse(readFileSync(this.backoffFile(), 'utf8')) as { until?: number }
      return typeof value.until === 'number' && value.until > now ? value.until - now : 0
    } catch { return 0 }
  }
  private writeBackoff(): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(this.backoffFile(), JSON.stringify({ until: Date.now() + REGISTRATION_BACKOFF_MS }), { mode: 0o600 })
    } catch { /* ignore */ }
  }
  private clearBackoff(): void { try { rmSync(this.backoffFile(), { force: true }) } catch { /* ignore */ } }

  private async withRegistration<T>(label: string, fn: () => Promise<T>): Promise<T> {
    mkdirSync(this.dir, { recursive: true })
    return withFileLock(join(this.dir, '.registration.lock'), async () => {
      const remaining = this.readBackoff()
      if (remaining > 0) {
        throw new Error(`${label} is cooling down after Cloudflare rate limiting. Try again in ${Math.ceil(remaining / 60_000)} min.`)
      }
      return fn()
    }, { waitMs: 60_000 })
  }

  async setup(): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
    mkdirSync(this.dir, { recursive: true })
    await this.stop()
    if (this.options.protocol === 'masque') return this.setupMasque()
    return this.setupWireguard()
  }

  private async runRegistration(binary: string, args: string[], label: string): Promise<{ ok: true } | Failure> {
    const env = registrationEnv(this.options.upstreamProxy)
    try {
      return await this.withRegistration(label, async () => {
        this.log(`[warp] ${label}`)
        const result = await runProcess(binary, args, { env, timeoutMs: 45_000 })
        const detail = (result.stderr || result.stdout || result.error || '').trim().slice(-400)
        if (result.code === 0) { this.clearBackoff(); return { ok: true as const } }
        if (/429|rate.?limit|too many requests/i.test(detail)) {
          this.writeBackoff()
          return {
            ok: false as const, step: 'register',
            retryAfterMs: REGISTRATION_BACKOFF_MS,
            error: `${label} failed: Cloudflare is rate-limiting registrations. Try again later, switch WARP protocol, or use Direct. (${detail || `exit ${result.code}`})`,
          }
        }
        return { ok: false as const, step: 'register', error: `${label} failed (${result.code}): ${detail || 'unknown error'}` }
      })
    } catch (error) {
      return { ok: false, step: 'register', error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async waitMasqueReady(child: ManagedChild, httpUrl: string, deadlineMs: number): Promise<{ ok: true; ip: string } | Failure> {
    const started = Date.now()
    let sawMarker = false
    while (Date.now() - started < deadlineMs) {
      if (!child.isAlive()) {
        const tail = tailLogLines(child.spec.logPath, 5)
        return { ok: false, step: 'start', error: `usque exited before becoming ready${tail.length ? `: ${tail[tail.length - 1]}` : ''}`, logTail: tail }
      }
      if (!sawMarker && child.logText().includes(MASQUE_LISTENER_MARKER)) sawMarker = true
      if (sawMarker) {
        // Slow QUIC handshakes on throttled UDP links need more than 8s per probe.
        const probe = await probeWarpTrace(httpUrl, Math.min(25_000, Math.max(500, deadlineMs - (Date.now() - started))))
        if (probe.ok) return { ok: true, ip: probe.ip }
      }
      await sleep(300)
    }
    const tail = tailLogLines(child.spec.logPath, 5)
    return { ok: false, step: 'trace', error: 'The WARP MASQUE tunnel did not complete Cloudflare readiness trace in time.', logTail: tail }
  }

  private async startMasqueProxy(configPath: string): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
    const usque = await this.ensureAsset('usque')
    if (!usque.ok) return usque
    const endpoint = this.pickEndpoint()
    let connectPort: number | undefined
    if (validWarpEndpoint(endpoint)) {
      connectPort = Number(endpoint.slice(endpoint.lastIndexOf(':') + 1))
      try {
        const rewritten = rewriteMasqueConfig(readFileSync(configPath, 'utf8'), endpoint)
        if (rewritten !== undefined) writeFileSync(configPath, rewritten, { mode: 0o600 })
      } catch { /* registration may have replaced the config; usque reports the real error */ }
    }
    const port = await pickFreePort()
    const username = randomCredential()
    const password = randomCredential()
    const httpUrl = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}`
    const pidFile = join(this.dir, 'usque.pid')
    const logPath = join(this.dir, 'usque.log')
    let child: ManagedChild
    try {
      child = spawnSupervised({
        kind: 'masque', binary: usque.path,
        args: usqueProxyArgs({ configPath, port, username, password, ...(connectPort !== undefined ? { connectPort } : {}) }),
        configPath, pidFile, logPath, env: withoutProxyEnv(),
      })
    } catch (error) {
      return { ok: false, step: 'start', error: `Could not start usque: ${error instanceof Error ? error.message : String(error)}` }
    }
    this.child = child
    const ready = await this.waitMasqueReady(child, httpUrl, this.options.readyTimeoutMs ?? 45_000)
    if (!ready.ok) {
      await child.stop()
      this.child = undefined
      return ready
    }
    if (this.options.wrongRouteCheck) {
      try { await this.options.wrongRouteCheck(ready.ip) } catch (error) {
        await child.stop()
        this.child = undefined
        return { ok: false, step: 'wrong-route', error: error instanceof Error ? error.message : String(error) }
      }
    }
    const tunnel: WarpTunnel = {
      protocol: 'masque', dir: this.dir, pidFile, logPath, exitIp: ready.ip, httpUrl,
      socksUrl: undefined, healthPort: undefined,
    }
    this.current = tunnel
    this.log(`[warp] masque ready ip=${ready.ip}`)
    return { ok: true, tunnel }
  }

  private async ensureMasqueConfig(usque: string): Promise<{ ok: true; configPath: string } | Failure> {
    const configPath = join(this.dir, 'usque-config.json')
    const valid = (): boolean => {
      try {
        const value = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
        return typeof value.id === 'string' && value.id.length > 0
          && typeof value.access_token === 'string' && value.access_token.length > 0
          && typeof value.private_key === 'string' && value.private_key.length > 0
      } catch { return false }
    }
    if (valid()) return { ok: true, configPath }
    const registered = await this.runRegistration(usque, usqueRegisterArgs(configPath), 'usque register')
    if (!registered.ok) return registered
    if (!valid()) return { ok: false, step: 'register', error: 'usque register did not produce a usable config file' }
    try { chmodSync(configPath, 0o600) } catch { /* ignore */ }
    return { ok: true, configPath }
  }

  private async setupMasque(): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
    const usque = await this.ensureAsset('usque')
    if (!usque.ok) return usque
    const config = await this.ensureMasqueConfig(usque.path)
    if (!config.ok) return config
    return this.startMasqueProxy(config.configPath)
  }

  private async ensureWgcfAccount(wgcf: string): Promise<{ ok: true; accountPath: string } | Failure> {
    const accountPath = join(this.dir, 'wgcf-account.toml')
    if (existsSync(accountPath)) return { ok: true, accountPath }
    const registered = await this.runRegistration(wgcf, ['register', '--accept-tos', '--config', accountPath], 'wgcf register')
    if (!registered.ok) return registered
    if (!existsSync(accountPath)) return { ok: false, step: 'register', error: 'wgcf register did not create an account file' }
    try { chmodSync(accountPath, 0o600) } catch { /* ignore */ }
    return { ok: true, accountPath }
  }

  private async generateWarpProfile(wgcf: string, accountPath: string, profilePath: string, endpoint?: string): Promise<{ ok: true; profile: string } | Failure> {
    rmSync(profilePath, { force: true })
    const result = await runProcess(wgcf, ['generate', '--config', accountPath, '--profile', profilePath, '--keepalive', String(WARP_KEEPALIVE_SECS)], {
      env: withoutProxyEnv(), timeoutMs: 45_000,
    })
    if (result.code !== 0 || !existsSync(profilePath)) {
      return { ok: false, step: 'generate', error: `wgcf generate failed (${result.code}): ${(result.stderr || result.stdout || result.error || '').trim().slice(-300)}` }
    }
    const tuned = tuneWarpProfile(readFileSync(profilePath, 'utf8'), endpoint)
    writeFileSync(profilePath, tuned, { mode: 0o600 })
    return { ok: true, profile: tuned }
  }

  private async startWireproxy(profilePath: string, configPath: string, healthy: (httpUrl: string) => Promise<{ ok: true; ip: string } | Failure>): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
    const deps = await Promise.all([this.ensureAsset('wireproxy'), this.ensureAsset('wgcf')])
    if (!deps[0]!.ok) return deps[0] as Failure
    if (!deps[1]!.ok) return deps[1] as Failure
    const wireproxy = (deps[0] as { ok: true; path: string }).path
    const httpPort = await pickFreePort()
    let socksPort = await pickFreePort()
    while (socksPort === httpPort) socksPort = await pickFreePort()
    let healthPort = await pickFreePort()
    while (healthPort === httpPort || healthPort === socksPort) healthPort = await pickFreePort()
    const httpUsername = randomCredential()
    const httpPassword = randomCredential()
    const socksUsername = randomCredential()
    const socksPassword = randomCredential()
    writeFileSync(configPath, renderWireproxyConfig({
      profilePath, httpPort, socksPort, httpUsername, httpPassword, socksUsername, socksPassword,
    }), { mode: 0o600 })
    const test = await runProcess(wireproxy, ['-c', configPath, '-n'], { env: withoutProxyEnv(), timeoutMs: 15_000 })
    if (test.code !== 0) {
      return { ok: false, step: 'config', error: `wireproxy config check failed: ${(test.stderr || test.stdout || test.error || '').trim().slice(-300)}` }
    }
    const pidFile = join(this.dir, 'wireproxy.pid')
    const logPath = join(this.dir, 'wireproxy.log')
    let child: ManagedChild
    try {
      child = spawnSupervised({
        kind: 'warp', binary: wireproxy,
        args: ['-c', configPath, '-i', `127.0.0.1:${healthPort}`],
        configPath, pidFile, logPath, env: withoutProxyEnv(),
      })
    } catch (error) {
      return { ok: false, step: 'start', error: `Could not start wireproxy: ${error instanceof Error ? error.message : String(error)}` }
    }
    this.child = child
    const httpUrl = `http://${encodeURIComponent(httpUsername)}:${encodeURIComponent(httpPassword)}@127.0.0.1:${httpPort}`
    const socksUrl = `socks5://${encodeURIComponent(socksUsername)}:${encodeURIComponent(socksPassword)}@127.0.0.1:${socksPort}`
    const deadline = Date.now() + (this.options.readyTimeoutMs ?? 30_000)
    let last: Failure | undefined
    while (Date.now() < deadline) {
      if (!child.isAlive()) {
        const tail = tailLogLines(logPath, 5)
        await child.stop()
        this.child = undefined
        return { ok: false, step: 'start', error: `wireproxy exited before becoming ready${tail.length ? `: ${tail[tail.length - 1]}` : ''}`, logTail: tail }
      }
      const result = await healthy(httpUrl)
      if (result.ok) {
        if (this.options.wrongRouteCheck) {
          try { await this.options.wrongRouteCheck(result.ip) } catch (error) {
            await child.stop(); this.child = undefined
            return { ok: false, step: 'wrong-route', error: error instanceof Error ? error.message : String(error) }
          }
        }
        const tunnel: WarpTunnel = {
          protocol: 'wireguard', dir: this.dir, pidFile, logPath, exitIp: result.ip,
          httpUrl, socksUrl, healthPort,
        }
        this.current = tunnel
        return { ok: true, tunnel }
      }
      last = result.ok === false ? result : last
      await sleep(500)
    }
    const tail = tailLogLines(logPath, 5)
    await child.stop()
    this.child = undefined
    return { ok: false, step: 'trace', error: last && !last.ok ? last.error : 'wireproxy tunnel did not verify', logTail: tail }
  }

  private async setupWireguard(): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
    const wgcf = await this.ensureAsset('wgcf')
    if (!wgcf.ok) return wgcf
    const account = await this.ensureWgcfAccount(wgcf.path)
    if (!account.ok) return account
    const profilePath = join(this.dir, 'wgcf-profile.conf')
    const cachedProfile = join(this.dir, 'wgcf-profile.last-good.conf')
    if (!existsSync(profilePath) && existsSync(cachedProfile)) writeFileSync(profilePath, readFileSync(cachedProfile))
    let endpoint: string | undefined = this.pickEndpoint()
    let generated = await this.generateWarpProfile(wgcf.path, account.accountPath, profilePath, endpoint)
    if (!generated.ok) {
      if (existsSync(cachedProfile)) {
        writeFileSync(profilePath, readFileSync(cachedProfile), { mode: 0o600 })
        endpoint = undefined
      } else return generated
    }
    const configPath = join(this.dir, 'wireproxy.conf')
    const result = await this.startWireproxy(profilePath, configPath, async httpUrl => {
      const probe = await probeWarpTrace(httpUrl, this.options.traceTimeoutMs ?? 15_000)
      return probe.ok ? { ok: true, ip: probe.ip } : { ok: false, step: 'trace', error: probe.error }
    })
    if (result.ok) {
      try { writeFileSync(cachedProfile, readFileSync(profilePath), { mode: 0o600 }) } catch { /* ignore */ }
    }
    return result
  }

  private pickEndpoint(): string {
    const pool = warpEndpointPool(this.options.endpoints)
    const index = this.rotationCounter % pool.length
    return pool[index]!
  }

  async stop(): Promise<void> {
    if (this.child) { await this.child.stop(); this.child = undefined }
    await stopSupervisedPid(join(this.dir, 'usque.pid'))
    await stopSupervisedPid(join(this.dir, 'wireproxy.pid'))
    this.current = undefined
  }

  async rotate(options: {
    ipBefore: string | null
    isBurned: (ip: string) => boolean | Promise<boolean>
    cancelled?: () => boolean
  }): Promise<RotationOutcome> {
    if (this.options.protocol === 'masque') return this.rotateMasque(options)
    return this.rotateWireguard(options)
  }

  private async rotateMasque(options: { ipBefore: string | null; isBurned: (ip: string) => boolean | Promise<boolean>; cancelled?: () => boolean }): Promise<RotationOutcome> {
    const steps: string[] = [`ip_before=${options.ipBefore ?? 'unknown'}`]
    if (options.cancelled?.()) return { status: 'cancelled', ipBefore: options.ipBefore, ipAfter: null, steps }
    const usque = await this.ensureAsset('usque')
    if (!usque.ok) return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: usque.step, error: usque.error }
    const configPath = join(this.dir, 'usque-config.json')
    let backup: string | undefined
    try { backup = readFileSync(configPath, 'utf8') } catch { /* ignore */ }
    const oldTunnel = this.current
    const oldChild = this.child
    if (oldChild) { await oldChild.stop(); this.child = undefined }
    this.rotationCounter += 1
    steps.push('enroll')
    const enrolled = await this.runRegistration(usque.path, usqueEnrollArgs(configPath), 'usque enroll')
    if (!enrolled.ok) {
      if (oldTunnel) await this.restartMasque(backup, configPath, oldTunnel)
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'enroll', error: enrolled.error, ...(enrolled.retryAfterMs ? { retryAfterMs: enrolled.retryAfterMs } : {}) }
    }
    steps.push('start')
    const started = await this.startMasqueProxy(configPath)
    if (!started.ok) {
      if (backup !== undefined) writeFileSync(configPath, backup, { mode: 0o600 })
      if (oldTunnel) await this.restartMasque(backup, configPath, oldTunnel)
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: started.step, error: started.error }
    }
    const ipAfter = started.tunnel.exitIp
    steps.push(`ip_after=${ipAfter}`)
    if (await options.isBurned(ipAfter)) {
      await this.stop()
      if (backup !== undefined) writeFileSync(configPath, backup, { mode: 0o600 })
      if (oldTunnel) await this.restartMasque(backup, configPath, oldTunnel)
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter, steps, step: 'burned', error: `Rotated WARP exit ${ipAfter} is already burned.` }
    }
    if (!options.ipBefore) return { status: 'unverified', ipBefore: null, ipAfter, steps }
    if (canonicalEgressIdentity(options.ipBefore) === canonicalEgressIdentity(ipAfter)) {
      return { status: 'same_ip', ipBefore: options.ipBefore, ipAfter, steps }
    }
    return { status: 'rotated', ipBefore: options.ipBefore, ipAfter, steps }
  }

  private async restartMasque(backup: string | undefined, configPath: string, oldTunnel: WarpTunnel): Promise<void> {
    if (backup !== undefined) {
      try { writeFileSync(configPath, backup, { mode: 0o600 }) } catch { /* ignore */ }
    }
    const restarted = await this.startMasqueProxy(configPath)
    if (!restarted.ok) this.current = oldTunnel
  }

  private async rotateWireguard(options: { ipBefore: string | null; isBurned: (ip: string) => boolean | Promise<boolean>; cancelled?: () => boolean }): Promise<RotationOutcome> {
    const steps: string[] = [`ip_before=${options.ipBefore ?? 'unknown'}`]
    const deps = await Promise.all([this.ensureAsset('wgcf'), this.ensureAsset('wireproxy')])
    if (!deps[0]!.ok) return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: deps[0]!.step, error: deps[0]!.error }
    if (!deps[1]!.ok) return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: deps[1]!.step, error: deps[1]!.error }
    const wgcf = (deps[0] as { ok: true; path: string }).path
    const accountPath = join(this.dir, 'wgcf-account.toml')
    const profilePath = join(this.dir, 'wgcf-profile.conf')
    const cachedProfile = join(this.dir, 'wgcf-profile.last-good.conf')
    const configPath = join(this.dir, 'wireproxy.conf')
    let oldAccount: Buffer | undefined
    let oldProfile: Buffer | undefined
    try { oldAccount = readFileSync(accountPath) } catch { /* ignore */ }
    try { oldProfile = readFileSync(profilePath) } catch { /* ignore */ }
    const oldChild = this.child
    if (oldChild) { await oldChild.stop(); this.child = undefined }
    let lastError: string | undefined
    let lastStep = 'register'
    let lastIp: string | null = null
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.cancelled?.()) return { status: 'cancelled', ipBefore: options.ipBefore, ipAfter: lastIp, steps }
      this.rotationCounter += 1
      const tag = `${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`
      const tempAccount = join(this.dir, `wgcf-account.${tag}.toml`)
      const tempProfile = join(this.dir, `wgcf-profile.${tag}.conf`)
      try {
        lastStep = 'register'
        steps.push(`register:${attempt + 1}`)
        const registered = await this.runRegistration(wgcf, ['register', '--accept-tos', '--config', tempAccount], 'wgcf register')
        if (!registered.ok) {
          lastError = registered.error
          if (registered.retryAfterMs) {
            await this.restoreWireguard(oldAccount, oldProfile, accountPath, profilePath, cachedProfile, configPath, oldChild)
            return { status: 'failed', ipBefore: options.ipBefore, ipAfter: lastIp, steps, step: 'register', error: registered.error, retryAfterMs: registered.retryAfterMs }
          }
          continue
        }
        lastStep = 'generate'
        const generated = await this.generateWarpProfile(wgcf, tempAccount, tempProfile, this.pickEndpoint())
        if (!generated.ok) { lastError = generated.error; continue }
        writeFileSync(profilePath, generated.profile, { mode: 0o600 })
        lastStep = 'start'
        steps.push('start')
        const started = await this.startWireproxy(profilePath, configPath, async httpUrl => {
          const probe = await probeWarpTrace(httpUrl, this.options.traceTimeoutMs ?? 15_000)
          return probe.ok ? { ok: true, ip: probe.ip } : { ok: false, step: 'trace', error: probe.error }
        })
        if (!started.ok) { lastError = started.error; continue }
        lastIp = started.tunnel.exitIp
        steps.push(`ip_after=${lastIp}`)
        if (await options.isBurned(lastIp)) {
          lastError = `Rotated WARP exit ${lastIp} is already burned.`
          await this.stop()
          continue
        }
        if (!options.ipBefore) {
          await this.promoteWireguard(tempAccount, tempProfile, accountPath, profilePath, cachedProfile)
          return { status: 'unverified', ipBefore: null, ipAfter: lastIp, steps }
        }
        if (canonicalEgressIdentity(options.ipBefore) === canonicalEgressIdentity(lastIp)) {
          await this.stop()
          lastError = 'Rotated WARP exit did not change.'
          lastStep = 'same-ip'
          continue
        }
        await this.promoteWireguard(tempAccount, tempProfile, accountPath, profilePath, cachedProfile)
        return { status: 'rotated', ipBefore: options.ipBefore, ipAfter: lastIp, steps }
      } finally {
        try { rmSync(tempAccount, { force: true }) } catch { /* ignore */ }
        try { rmSync(tempProfile, { force: true }) } catch { /* ignore */ }
      }
    }
    await this.restoreWireguard(oldAccount, oldProfile, accountPath, profilePath, cachedProfile, configPath, oldChild)
    const status = lastStep === 'same-ip' ? 'same_ip' : lastIp ? 'unverified' : 'failed'
    return {
      status, ipBefore: options.ipBefore, ipAfter: lastIp, steps,
      ...(status !== 'same_ip' ? { step: lastStep } : {}),
      ...(lastError ? { error: lastError } : {}),
    }
  }

  private async promoteWireguard(tempAccount: string, tempProfile: string, accountPath: string, profilePath: string, cachedProfile: string): Promise<void> {
    try { writeFileSync(accountPath, readFileSync(tempAccount), { mode: 0o600 }) } catch { /* ignore */ }
    try { writeFileSync(cachedProfile, readFileSync(profilePath), { mode: 0o600 }) } catch { /* ignore */ }
  }

  private async restoreWireguard(
    oldAccount: Buffer | undefined, oldProfile: Buffer | undefined,
    accountPath: string, profilePath: string, cachedProfile: string, configPath: string, oldChild: ManagedChild | undefined,
  ): Promise<void> {
    try { if (oldAccount) writeFileSync(accountPath, oldAccount, { mode: 0o600 }) } catch { /* ignore */ }
    try { if (oldProfile) writeFileSync(profilePath, oldProfile, { mode: 0o600 }) } catch { /* ignore */ }
    try { if (oldProfile) writeFileSync(cachedProfile, oldProfile, { mode: 0o600 }) } catch { /* ignore */ }
    if (oldProfile) {
      const restarted = await this.startWireproxy(profilePath, configPath, async httpUrl => {
        const probe = await probeWarpTrace(httpUrl, this.options.traceTimeoutMs ?? 15_000)
        return probe.ok ? { ok: true, ip: probe.ip } : { ok: false, step: 'trace', error: probe.error }
      })
      if (!restarted.ok) {
        this.log(`[warp] restored tunnel failed to restart: ${restarted.error}`)
        void oldChild
      }
    }
  }
}
