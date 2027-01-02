/** App-owned Tor tunnel: config, bridges, pluggable transports, supervised daemon, rotation, HTTP bridge. */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { dirname, join } from 'node:path'
import { ensureDependency, findDependency } from './deps.js'
import { torChildEnv } from './env.js'
import { resolveAsset, type PinnedAssetID, type TorTransportAssetID } from './manifest.js'
import { spawnSupervised, stopSupervisedPid, tailLogLines, type ManagedChild } from './supervisor.js'
import { normalizeSessionTag, openSocks5Socket } from './transport.js'
import { pickFreePort, runProcess, sleep } from './util.js'
import { probeTorExit } from './verify.js'
import type { Installing, RotationOutcome, TorEndpoint } from './types.js'

export const TOR_TRANSPORT_BINARIES: Record<string, TorTransportAssetID> = {
  obfs4: 'lyrebird',
  snowflake: 'lyrebird',
  meek_lite: 'lyrebird',
  webtunnel: 'lyrebird',
  conjure: 'conjure-client',
}

export function torTransportAssetID(transport: string): TorTransportAssetID | undefined {
  return TOR_TRANSPORT_BINARIES[transport]
}

function isFile(path: string): boolean {
  try { return existsSync(path) && statSync(path).isFile() } catch { return false }
}

function findOnPath(names: readonly string[]): string | undefined {
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : ['']
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = join(dir, name.toLowerCase().endsWith(ext.toLowerCase()) ? name : name + ext)
        if (isFile(candidate)) return candidate
      }
    }
  }
  return undefined
}

export function findTorBinary(root: string): string | undefined {
  const override = process.env.DSH_ZEN_TOR_BIN
  if (override && isFile(override)) return override
  const managed = findDependency('tor', root)
  if (managed) return managed
  const onPath = findOnPath([process.platform === 'win32' ? 'tor.exe' : 'tor'])
  if (onPath) return onPath
  if (process.platform !== 'win32') {
    for (const candidate of ['/usr/sbin/tor', '/usr/bin/tor', '/usr/local/sbin/tor', '/usr/local/bin/tor']) {
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

export function findTorTransportBinary(transport: string, root: string): string | undefined {
  const assetID = torTransportAssetID(transport)
  if (!assetID) return undefined
  const override = process.env[assetID === 'lyrebird' ? 'DSH_ZEN_LYREBIRD_BIN' : 'DSH_ZEN_CONJURE_CLIENT_BIN']
  if (override && isFile(override)) return override
  const tor = findTorBinary(root)
  if (tor) {
    const names = process.platform === 'win32' ? [`${assetID}.exe`, assetID] : [assetID]
    for (const dir of [dirname(tor), join(dirname(tor), 'pluggable_transports')]) {
      for (const name of names) {
        const candidate = join(dir, name)
        if (isFile(candidate)) return candidate
      }
    }
  }
  const managed = findDependency(assetID, root)
  if (managed) return managed
  return findOnPath([assetID])
}

export function geoipPaths(bin: string): { geoip?: string; geoip6?: string } {
  const candidates = [
    join(dirname(bin), 'geoip'),
    join(dirname(bin), '..', 'share', 'tor', 'geoip'),
    '/usr/share/tor/geoip',
  ]
  const geoip = candidates.find(candidate => existsSync(candidate))
  if (!geoip) return {}
  return { geoip, geoip6: existsSync(`${geoip}6`) ? `${geoip}6` : undefined }
}

export function renderTorrc(options: {
  dataDir: string
  socksPort: number
  controlPort: number
  geoip?: string
  geoip6?: string
  bridges?: readonly string[]
  transportPlugins?: Readonly<Record<string, string>>
  excludedExits?: readonly string[]
}): string {
  const lines = [
    `SocksPort 127.0.0.1:${options.socksPort} IsolateSOCKSAuth`,
    `ControlPort 127.0.0.1:${options.controlPort}`,
    'CookieAuthentication 1',
    `DataDirectory ${join(options.dataDir, 'tordata')}`,
    'Log notice stdout',
    'ClientOnly 1',
    'AvoidDiskWrites 1',
  ]
  if (options.geoip) lines.push(`GeoIPFile ${options.geoip}`)
  if (options.geoip6) lines.push(`GeoIPv6File ${options.geoip6}`)
  if (options.excludedExits && options.excludedExits.length > 0) {
    lines.push(`ExcludeExitNodes ${options.excludedExits.join(',')}`)
  }
  const bridges = (options.bridges ?? []).map(line => line.trim()).filter(Boolean)
  if (bridges.length > 0) {
    lines.push('UseBridges 1')
    const transports = [...new Set(bridges.map(line => line.split(/\s+/)[0] ?? '').filter(Boolean))]
    const byBinary = new Map<string, string[]>()
    for (const transport of transports) {
      const binary = options.transportPlugins?.[transport]
      if (!binary) continue
      const list = byBinary.get(binary) ?? []
      list.push(transport)
      byBinary.set(binary, list)
    }
    for (const [binary, names] of byBinary) {
      const executable = /\s/.test(binary) ? `"${binary}"` : binary
      lines.push(`ClientTransportPlugin ${names.join(',')} exec ${executable}`)
    }
    for (const bridge of bridges) lines.push(`Bridge ${bridge}`)
  }
  return `${lines.join('\n')}\n`
}

let circuitCounter = 0
export function currentTorCircuitUser(): string {
  return `zen${circuitCounter}`
}
export function nextTorCircuitUser(): string {
  circuitCounter += 1
  return currentTorCircuitUser()
}

/**
 * Stable SOCKS auth user per session tag within one rotation epoch. Tor's
 * IsolateSOCKSAuth gives different auth pairs independent circuits, so
 * parallel DSH sessions (including spawned agents) each get their own exit
 * IP without any per-request circuit churn.
 */
export function sessionCircuitUser(sessionTag: string | undefined, epoch = 0): string | undefined {
  const normalized = normalizeSessionTag(sessionTag)
  if (normalized === undefined) return undefined
  const digest = createHash('sha256').update(`zen-session\u0000${normalized}`).digest('hex')
  return `zs${epoch.toString(36)}${digest.slice(0, 20)}`
}

export class TorHttpBridge {
  private server: Server | undefined
  private circuitUser = currentTorCircuitUser()
  private globalEpoch = 0
  private readonly sessionEpochs = new Map<string, number>()
  private readonly streams = new Map<Duplex, string | undefined>()
  port = 0
  url = ''

  constructor(private readonly socksPort: number) {}

  setCircuitUser(user: string): void {
    this.circuitUser = user
    // Bump the epoch so per-session circuit users change too; otherwise a
    // global NEWNYM leaves every session's existing circuit in place.
    this.globalEpoch += 1
  }

  /** Advance one session's circuit epoch without disturbing other sessions. */
  prepareSessionRotation(sessionTag: string): boolean {
    const normalized = normalizeSessionTag(sessionTag)
    if (normalized === undefined) return false
    this.sessionEpochs.set(normalized, (this.sessionEpochs.get(normalized) ?? 0) + 1)
    this.dropTunnels(normalized)
    return true
  }

  /** Advance the global epoch and drop every tunnel (global rotation). */
  prepareGlobalRotation(user?: string): void {
    if (user !== undefined) this.circuitUser = user
    this.globalEpoch += 1
    this.dropTunnels()
  }

  private epochFor(sessionTag: string | undefined): number {
    const normalized = normalizeSessionTag(sessionTag)
    if (normalized === undefined) return this.globalEpoch
    return this.globalEpoch + (this.sessionEpochs.get(normalized) ?? 0)
  }

  async start(): Promise<void> {
    await this.close()
    const server = createServer((req, res) => { void this.handleHttp(req, res) })
    server.on('connect', (req, client, head) => { void this.handleConnect(req, client, head) })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('Could not bind the Tor HTTP bridge')
    }
    this.server = server
    this.port = address.port
    this.url = `http://127.0.0.1:${this.port}`
  }

  dropTunnels(sessionTag?: string): void {
    const normalized = sessionTag === undefined ? undefined : normalizeSessionTag(sessionTag)
    for (const [socket, owner] of this.streams) {
      if (sessionTag !== undefined && owner !== normalized) continue
      try { socket.destroy() } catch { /* ignore */ }
      this.streams.delete(socket)
    }
    if (sessionTag === undefined) this.streams.clear()
  }

  private trackStream(socket: Duplex, sessionTag: string | undefined): void {
    this.streams.set(socket, normalizeSessionTag(sessionTag))
    socket.once('close', () => { this.streams.delete(socket) })
  }

  async close(): Promise<void> {
    this.dropTunnels()
    const server = this.server
    this.server = undefined
    if (!server) return
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private async openTunnel(host: string, port: number, sessionTag?: string): Promise<net.Socket> {
    const normalized = normalizeSessionTag(sessionTag)
    return openSocks5Socket({
      socksHost: '127.0.0.1',
      socksPort: this.socksPort,
      targetHost: host,
      targetPort: port,
      username: sessionCircuitUser(normalized, this.epochFor(normalized)) ?? this.circuitUser,
      password: 'x',
      timeoutMs: 20_000,
    })
  }

  private async handleConnect(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    let host: string
    let port: number
    try {
      const parsed = parseAuthority(req.url ?? '')
      if (!parsed) throw new Error('invalid CONNECT target')
      ;({ host, port } = parsed)
    } catch {
      client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const sessionTag = sessionTagOfRequest(req)
    let upstream: net.Socket
    try {
      upstream = await this.openTunnel(host, port, sessionTag)
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'tunnel failed'
      client.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: ${Buffer.byteLength(detail)}\r\n\r\n${detail}`)
      return
    }
    const cleanup = (): void => {
      this.streams.delete(client)
      this.streams.delete(upstream)
    }
    this.trackStream(client, sessionTag)
    this.trackStream(upstream, sessionTag)
    client.once('error', () => { upstream.destroy(); cleanup() })
    upstream.once('error', () => { client.destroy(); cleanup() })
    client.once('close', () => { upstream.destroy(); cleanup() })
    upstream.once('close', () => { client.destroy(); cleanup() })
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    client.pipe(upstream)
    upstream.pipe(client)
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let target: URL
    try {
      target = new URL(req.url ?? '')
      if (target.protocol !== 'http:') throw new Error('unsupported')
      if (!req.url?.startsWith('http://')) {
        const host = req.headers.host
        if (!host) throw new Error('missing Host')
        target = new URL(`${req.url ?? '/'}`, `http://${host}`)
      }
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' })
      res.end('Tor bridge requires an absolute http(s) proxy request or CONNECT')
      return
    }
    try {
      const host = target.hostname.replace(/^\[|\]$/g, '')
      const port = target.port ? Number(target.port) : 80
      const sessionTag = typeof req.headers['x-zen-session'] === 'string'
        ? normalizeSessionTag(req.headers['x-zen-session'])
        : undefined
      const socket = await this.openTunnel(host, port, sessionTag)
      this.trackStream(socket, sessionTag)
      const headers = { ...req.headers }
      delete headers['proxy-connection']
      const upstreamReq = (await import('node:http')).request({
        host, port,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers: { ...headers, host: target.host, connection: 'close' },
        createConnection: () => socket,
      }, upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
        upstreamRes.on('error', () => res.destroy())
      })
      upstreamReq.on('error', error => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
        res.end(`Tor bridge error: ${error.message}`)
      })
      req.pipe(upstreamReq)
    } catch (error) {
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end(`Tor bridge error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * Session tag for circuit isolation, from either the CONNECT header the
 * gateway sends (X-Zen-Session) or the proxy basic-auth username a sidecar
 * client encodes in its proxy URL (Bun fetch cannot set CONNECT headers).
 */
function sessionTagOfRequest(req: IncomingMessage): string | undefined {
  const header = req.headers['x-zen-session']
  if (typeof header === 'string') {
    const normalized = normalizeSessionTag(header)
    if (normalized !== undefined) return normalized
  }
  const auth = req.headers['proxy-authorization']
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8')
      const colon = decoded.indexOf(':')
      const user = colon >= 0 ? decoded.slice(0, colon) : decoded
      const normalized = normalizeSessionTag(user)
      if (normalized !== undefined) return normalized
    } catch { /* fall through to the default circuit */ }
  }
  return undefined
}

function parseAuthority(authority: string): { host: string; port: number } | undefined {
  let value = authority.trim()
  if (value.startsWith('http://') || value.startsWith('https://')) {
    try {
      const url = new URL(value)
      return { host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80) }
    } catch { return undefined }
  }
  let host: string
  let portText: string
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close === -1 || value[close + 1] !== ':') return undefined
    host = value.slice(1, close)
    portText = value.slice(close + 2)
  } else {
    const colon = value.lastIndexOf(':')
    if (colon <= 0) return undefined
    host = value.slice(0, colon)
    portText = value.slice(colon + 1)
  }
  if (!host || !/^\d+$/.test(portText)) return undefined
  const port = Number(portText)
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
  return { host, port }
}

export interface TorTunnel extends TorEndpoint {
  readonly dir: string
  readonly torrcPath: string
  readonly pidFile: string
  readonly logPath: string
  readonly cookiePath: string
  readonly socksPort: number
  readonly controlPort: number
  readonly httpPort: number
  readonly socksUrl: string
  readonly httpUrl: string
  readonly exitIp: string
}

export interface TorManagerOptions {
  readonly root: string
  readonly bridges?: readonly string[]
  readonly readyTimeoutMs?: number
  readonly skipDependencies?: boolean
  readonly log?: (line: string) => void
  readonly onInstalling?: (info: Installing | undefined) => void
  readonly burnExcluded?: () => Promise<readonly string[]>
  readonly wrongRouteCheck?: (exitIp: string) => Promise<void>
}

type Failure = { ok: false; step: string; error: string; logTail?: string[] }

export class TorManager {
  readonly dir: string
  private child: ManagedChild | undefined
  private bridge: TorHttpBridge | undefined
  private current: TorTunnel | undefined
  private lastSocksPort = 0

  constructor(readonly options: TorManagerOptions) {
    this.dir = join(options.root, 'tor')
  }

  get tunnel(): TorTunnel | undefined { return this.current }
  private log(line: string): void { this.options.log?.(line) }

  private async ensureDep(id: PinnedAssetID): Promise<{ ok: true; path: string } | Failure> {
    const existing = findDependency(id, this.options.root)
    if (existing) return { ok: true, path: existing }
    if (this.options.skipDependencies) return { ok: false, step: 'dependency', error: `Missing Tor dependency: ${id}` }
    if (!resolveAsset(id)) return { ok: false, step: 'dependency', error: `Tor dependency ${id} is not available for ${process.platform}/${process.arch}` }
    const result = await ensureDependency(id, {
      root: this.options.root,
      ...(this.options.onInstalling ? { onInstalling: this.options.onInstalling } : {}),
    })
    if (!result.ok) return { ok: false, step: `install-${id}`, error: result.error }
    return { ok: true, path: result.path }
  }

  private resolveTransportPlugins(bridges: readonly string[]): { ok: true; plugins: Record<string, string> } | Failure {
    const plugins: Record<string, string> = {}
    for (const bridge of bridges) {
      const transport = bridge.split(/\s+/)[0] ?? ''
      if (!transport) return { ok: false, step: 'bridges', error: 'Bridge line is empty or has no transport.' }
      if (plugins[transport]) continue
      if (!torTransportAssetID(transport)) {
        return { ok: false, step: 'bridges', error: `Unsupported bridge transport "${transport}".` }
      }
      const binary = findTorTransportBinary(transport, this.options.root)
      if (!binary) {
        return { ok: false, step: 'bridges', error: `No pluggable transport binary found for "${transport}". Set its DSH_ZEN_*_BIN override.` }
      }
      plugins[transport] = binary
    }
    return { ok: true, plugins }
  }

  private torEnv(binary: string): Record<string, string> {
    return torChildEnv(dirname(binary))
  }

  async verifyConfig(bridges = this.options.bridges ?? []): Promise<{ ok: true; binary: string; torrcPath: string; bridges: number; transports: Record<string, string> } | Failure> {
    const binary = findTorBinary(this.options.root)
    if (!binary) return { ok: false, step: 'dependency', error: 'Tor binary was not found (bundled, managed, or PATH)' }
    const clean = bridges.map(line => line.trim()).filter(Boolean)
    const plugins = this.resolveTransportPlugins(clean)
    if (!plugins.ok) return plugins
    mkdirSync(this.dir, { recursive: true })
    const torrcPath = join(this.dir, 'torrc.verify')
    writeFileSync(torrcPath, renderTorrc({
      dataDir: this.dir, socksPort: await pickFreePort(), controlPort: await pickFreePort(),
      ...geoipPaths(binary), bridges: clean, transportPlugins: plugins.plugins,
    }), { mode: 0o600 })
    const result = await runProcess(binary, ['--verify-config', '-f', torrcPath], { env: this.torEnv(binary), timeoutMs: 15_000 })
    if (result.code !== 0) {
      const tail = tailLogLines(result.stderr ? writeTempOutput(this.dir, result.stderr) : join(this.dir, 'missing.log'), 5)
      return { ok: false, step: 'config', error: `Tor config verification failed: ${(result.stderr || result.stdout || result.error || 'unknown error').trim().slice(-300)}`, ...(tail.length ? { logTail: tail } : {}) }
    }
    return { ok: true, binary, torrcPath, bridges: clean.length, transports: plugins.plugins }
  }

  async setup(): Promise<{ ok: true; tunnel: TorTunnel } | Failure> {
    mkdirSync(this.dir, { recursive: true })
    await this.stop()
    let binary = findTorBinary(this.options.root)
    if (!binary) {
      if (this.options.skipDependencies) return { ok: false, step: 'dependency', error: 'Tor binary was not found (bundled, managed, or PATH)' }
      const tor = await this.ensureDep('tor')
      if (!tor.ok) return tor
      binary = tor.path
    }
    const bridges = (this.options.bridges ?? []).map(line => line.trim()).filter(Boolean)
    for (const bridge of bridges) {
      const transport = bridge.split(/\s+/)[0] ?? ''
      const assetID = torTransportAssetID(transport)
      if (!assetID) return { ok: false, step: 'bridges', error: `Unsupported bridge transport "${transport}".` }
      if (findTorTransportBinary(transport, this.options.root)) continue
      const installed = await this.ensureDep(assetID)
      if (!installed.ok) return installed
    }
    const plugins = this.resolveTransportPlugins(bridges)
    if (!plugins.ok) return plugins

    const socksPort = await pickFreePort()
    let controlPort = await pickFreePort()
    while (controlPort === socksPort) controlPort = await pickFreePort()
    this.lastSocksPort = socksPort
    const geo = geoipPaths(binary)
    const torrcPath = join(this.dir, 'torrc')
    mkdirSync(join(this.dir, 'tordata'), { recursive: true })
    const excluded = this.options.burnExcluded ? await this.options.burnExcluded() : []
    writeFileSync(torrcPath, renderTorrc({
      dataDir: this.dir, socksPort, controlPort, ...geo, bridges,
      transportPlugins: plugins.plugins,
      excludedExits: excluded.filter(ip => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip)),
    }), { mode: 0o600 })

    const env = this.torEnv(binary)
    const verify = await runProcess(binary, ['--verify-config', '-f', torrcPath], { env, timeoutMs: 15_000 })
    if (verify.code !== 0) {
      return { ok: false, step: 'config', error: `Tor config parse failed: ${(verify.stderr || verify.stdout || verify.error || 'unknown error').trim().slice(-300)}` }
    }

    const pidFile = join(this.dir, 'tor.pid')
    const logPath = join(this.dir, 'tor.log')
    writeFileSync(logPath, '', { mode: 0o600 })
    this.log(`[tor] starting${bridges.length > 0 ? ` with ${bridges.length} bridge(s)` : ''}`)
    let child: ManagedChild
    try {
      child = spawnSupervised({
        kind: 'tor', binary, args: ['-f', torrcPath], configPath: torrcPath,
        pidFile, logPath, env,
      })
    } catch (error) {
      return { ok: false, step: 'start', error: `Could not start Tor: ${error instanceof Error ? error.message : String(error)}` }
    }
    this.child = child
    const readyTimeoutMs = this.options.readyTimeoutMs ?? (bridges.length > 0 ? 180_000 : 90_000)
    const deadline = Date.now() + readyTimeoutMs
    let booted = false
    while (Date.now() < deadline) {
      if (!child.isAlive()) {
        const tail = tailLogLines(logPath, 5)
        await child.stop()
        this.child = undefined
        return { ok: false, step: 'start', error: `Tor exited before bootstrap${tail.length ? `: ${tail[tail.length - 1]}` : ''}`, logTail: tail }
      }
      const content = child.logText()
      if (content.includes('Bootstrapped 100%')) { booted = true; break }
      if (/Failed to parse\/validate config/i.test(content)) {
        await child.stop()
        this.child = undefined
        return { ok: false, step: 'config', error: 'Tor config parse failed' }
      }
      await sleep(300)
    }
    if (!booted) {
      const tail = tailLogLines(logPath, 5)
      await child.stop()
      this.child = undefined
      return { ok: false, step: 'bootstrap', error: `Tor bootstrap timed out after ${Math.round(readyTimeoutMs / 1000)}s${tail.length ? `: ${tail[tail.length - 1]}` : ''}`, logTail: tail }
    }

    // One bridge handles every proof attempt and becomes the runtime bridge,
    // so a successful proof never depends on binding a second loopback port.
    let bridge: TorHttpBridge | undefined
    let proof: { ok: true; ip: string } | { ok: false; error: string } = { ok: false, error: 'Tor proof timed out' }
    try {
      bridge = new TorHttpBridge(socksPort)
      try {
        await bridge.start()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.log(`[tor] proof bridge failed: ${message}`)
        await child.stop()
        this.child = undefined
        return { ok: false, step: 'bridge', error: `Tor HTTP bridge failed: ${message}` }
      }
      const proofDeadline = Date.now() + Math.min(60_000, Math.max(15_000, readyTimeoutMs))
      while (Date.now() < proofDeadline) {
        if (!child.isAlive()) {
          const tail = tailLogLines(logPath, 5)
          await child.stop()
          this.child = undefined
          return { ok: false, step: 'start', error: `Tor exited during proof${tail.length ? `: ${tail[tail.length - 1]}` : ''}`, logTail: tail }
        }
        try {
          const result = await probeTorExit(bridge.url, Math.min(10_000, Math.max(500, proofDeadline - Date.now())))
          if (result.ok) {
            proof = result
            break
          }
          proof = result
          this.log(`[tor] proof attempt failed: ${result.error}`)
        } catch (error) {
          proof = { ok: false, error: error instanceof Error ? error.message : String(error) }
          this.log(`[tor] proof attempt failed: ${proof.error}`)
        }
        await sleep(400)
      }
      if (!proof.ok) {
        const tail = tailLogLines(logPath, 5)
        this.log(`[tor] proof failed: ${proof.error}`)
        await child.stop()
        this.child = undefined
        return { ok: false, step: 'proof', error: `Tor proof failed: ${proof.error}`, logTail: tail }
      }
      if (this.options.wrongRouteCheck) {
        try { await this.options.wrongRouteCheck(proof.ip) } catch (error) {
          await child.stop()
          this.child = undefined
          return { ok: false, step: 'wrong-route', error: error instanceof Error ? error.message : String(error) }
        }
      }

      this.bridge = bridge
      bridge = undefined
      const tunnel: TorTunnel = {
        dir: this.dir, torrcPath, pidFile, logPath,
        cookiePath: join(this.dir, 'tordata', 'control_auth_cookie'),
        socksPort, controlPort, httpPort: this.bridge.port,
        socksUrl: `socks5://127.0.0.1:${socksPort}`, httpUrl: this.bridge.url,
        exitIp: proof.ip,
      }
      this.current = tunnel
      this.log(`[tor] ready ip=${proof.ip} bridge=${tunnel.httpUrl}`)
      return { ok: true, tunnel }
    } finally {
      if (bridge) await bridge.close().catch(() => { /* best-effort cleanup */ })
    }
  }

  async stop(): Promise<void> {
    if (this.bridge) { await this.bridge.close(); this.bridge = undefined }
    if (this.child) { await this.child.stop(); this.child = undefined }
    await stopSupervisedPid(join(this.dir, 'tor.pid'))
    this.current = undefined
  }

  /** Warm Tor daemon reuse: if a tunnel already exists, just return it. */
  get existing(): TorTunnel | undefined { return this.current }

  async probe(
    exitSocksPort?: number,
    timeoutMs = 8_000,
    sessionTag?: string,
  ): Promise<{ ok: true; ip: string } | { ok: false; error: string }> {
    const port = exitSocksPort ?? this.current?.socksPort ?? this.lastSocksPort
    if (!port) return { ok: false, error: 'Tor SOCKS port unavailable' }
    const bridge = this.bridge
    if (bridge && port === this.bridgePort()) return probeTorExit(bridge.url, timeoutMs, undefined, sessionTag)
    const temp = new TorHttpBridge(port)
    try {
      await temp.start()
      return await probeTorExit(temp.url, timeoutMs, undefined, sessionTag)
    } finally {
      await temp.close()
    }
  }

  private bridgePort(): number | undefined {
    return this.current?.socksPort
  }

  private async control(commands: readonly string[], timeoutMs = 8_000): Promise<string> {
    const tunnel = this.current
    if (!tunnel) throw new Error('Tor is not running')
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: tunnel.controlPort })
      let out = ''
      let settled = false
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error); else resolve(out)
      }
      const timer = setTimeout(() => { socket.destroy(); finish(new Error('tor control timeout')) }, timeoutMs)
      timer.unref?.()
      socket.setEncoding('utf8')
      socket.once('connect', () => { for (const command of commands) socket.write(`${command}\r\n`) })
      socket.on('data', (chunk: string) => {
        out += chunk
        if (/250 closing connection/i.test(out)) { socket.destroy(); finish() }
      })
      socket.once('close', () => finish())
      socket.once('error', error => finish(error))
    })
  }

  async rotate(options: {
    ipBefore: string | null
    isBurned: (ip: string) => boolean | Promise<boolean>
    sessionTag?: string
  }): Promise<RotationOutcome> {
    const steps: string[] = [`ip_before=${options.ipBefore ?? 'unknown'}`]
    const tunnel = this.current
    if (!tunnel) return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'mode', error: 'Tor tunnel is not running.' }
    const sessionTag = normalizeSessionTag(options.sessionTag)
    if (options.sessionTag !== undefined && sessionTag === undefined) {
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'session', error: 'Session tag is not valid for per-session circuit rotation.' }
    }
    let cookie: string
    try { cookie = readFileSync(tunnel.cookiePath).toString('hex') } catch {
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'setconf', error: 'no Tor control auth cookie' }
    }
    const excluded = await this.options.burnExcluded?.() ?? []
    const v4 = excluded.filter(ip => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip))
    // Per-session rotation changes only that session's SOCKS auth circuit
    // identity; a global NEWNYM would also churn every other session's exits.
    const commands = [
      `AUTHENTICATE ${cookie}`,
      v4.length > 0 ? `SETCONF ExcludeExitNodes=${v4.join(',')}` : 'RESETCONF ExcludeExitNodes',
      ...(sessionTag === undefined ? ['SIGNAL NEWNYM'] : []),
      'QUIT',
    ]
    let response: string
    try { response = await this.control(commands) } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      steps.push(`setconf=${message}`)
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'setconf', error: message }
    }
    const lines = response.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const closingIndex = lines.findIndex(line => /^250 closing connection\b/i.test(line))
    const beforeClose = closingIndex >= 0 ? lines.slice(0, closingIndex) : lines
    const okLines = beforeClose.filter(line => line.startsWith('250 OK')).length
    const rejected = beforeClose.filter(line => /^[45]\d\d /.test(line))
    const expectedOk = sessionTag === undefined ? 3 : 2
    if (okLines < expectedOk || rejected.length > 0 || closingIndex < 0) {
      steps.push('setconf=refused')
      return {
        status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'setconf',
        error: `Tor refused the new circuit request (${rejected[0] ?? (closingIndex < 0 ? 'missing closing connection' : `${okLines}/${expectedOk} OK`)}).`,
      }
    }
    steps.push(`setconf=ok excluded=${v4.length}`)
    if (sessionTag !== undefined) {
      if (!this.bridge?.prepareSessionRotation(sessionTag)) {
        return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'bridge', error: 'Tor HTTP bridge is not running.' }
      }
      steps.push(`session=${sessionTag}`)
    } else {
      const circuit = nextTorCircuitUser()
      this.bridge?.prepareGlobalRotation(circuit)
      steps.push(`circuit=${circuit}`)
    }
    let latest: string | undefined
    let lastError = 'Tor did not answer after the new circuit.'
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await this.probe(tunnel.socksPort, 8_000, sessionTag)
      if (result.ok) {
        latest = result.ip
        if (!options.ipBefore || result.ip !== options.ipBefore) break
      } else lastError = result.error
      await sleep(400)
    }
    if (!latest) {
      steps.push(`probe failed: ${lastError}`)
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter: null, steps, step: 'probe-after', error: lastError }
    }
    steps.push(`ip_after=${latest}`)
    this.current = { ...tunnel, exitIp: latest }
    if (await options.isBurned(latest)) {
      return { status: 'failed', ipBefore: options.ipBefore, ipAfter: latest, steps, step: 'burned', error: `Rotated Tor exit ${latest} is already burned.` }
    }
    if (!options.ipBefore) return { status: 'unverified', ipBefore: null, ipAfter: latest, steps }
    if (options.ipBefore === latest) return { status: 'same_ip', ipBefore: options.ipBefore, ipAfter: latest, steps }
    return { status: 'rotated', ipBefore: options.ipBefore, ipAfter: latest, steps }
  }
}

function writeTempOutput(dir: string, text: string): string {
  const file = join(dir, 'tor-verify.log')
  try { writeFileSync(file, text, { mode: 0o600 }) } catch { /* ignore */ }
  return file
}

export { sleep }
