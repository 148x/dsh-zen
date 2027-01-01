/** Managed curl-impersonate transport: browser-grade TLS for managed hosts. */
import { spawn, type ChildProcess } from 'node:child_process'
import type http from 'node:http'
import { PassThrough } from 'node:stream'
import { withoutProxyEnv } from './env.js'
import { TunnelError } from './types.js'

/** Modern Chrome client hello; a target present in the pinned curl-impersonate build. */
export const IMPERSONATE_TARGET = 'chrome131'

/** Desktop profile pool; the seed picks one and holds it until the seed changes. */
const PROFILE_POOL = ['chrome131', 'chrome136', 'chrome133a', 'firefox133', 'firefox135', 'safari180', 'edge101'] as const

export function pickImpersonateProfile(seed: string): string {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0
  return PROFILE_POOL[Math.abs(h) % PROFILE_POOL.length]!
}

export interface ImpersonateRequestOptions {
  readonly binary: string
  readonly target: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: Buffer
  readonly proxyUrl?: string
  readonly impersonateTarget?: string
  /** Seeds the profile pick; changes across rotations like LarpCode's nonce. */
  readonly profileSeed?: string
  readonly connectTimeoutMs?: number
  readonly signal?: AbortSignal
  /** Debug sink; every transport decision and response metric lands here. */
  readonly log?: (line: string) => void
}

export interface ImpersonateResponse {
  readonly statusCode: number
  readonly headers: Record<string, string>
  readonly stream: ImpersonateStream
}

export type ImpersonateStream = PassThrough & {
  statusCode: number
  headers: http.IncomingHttpHeaders
  complete: boolean
}

/**
 * One request through curl-impersonate. Response shape mirrors
 * proxyHttpRequest so the gateway can stream it like any upstream. The
 * impersonation applies to the outbound TLS to the target; the proxy hop stays
 * a plain local HTTP CONNECT into the tunnel bridge.
 */
export async function impersonateHttpRequest(options: ImpersonateRequestOptions): Promise<ImpersonateResponse> {
  const profile = pickImpersonateProfile(options.profileSeed ?? options.target)
  const args = [
    '-sS', '--no-buffer', '-i',
    '--impersonate', profile,
    '--connect-timeout', String(Math.max(1, Math.round((options.connectTimeoutMs ?? 30_000) / 1000))),
    // curl emits the proxy's own CONNECT block before the response; without
    // suppression the parser used to read it as the response head.
    '--suppress-connect-headers',
    // curl-impersonate advertises Chrome's Accept-Encoding in the ClientHello;
    // --compressed decodes on our side so stdout stays parseable SSE.
    '--compressed',
  ]
  if (options.proxyUrl) args.push('--proxy', options.proxyUrl)
  if (options.method !== 'GET' && options.method !== 'HEAD') args.push('-X', options.method)
  for (const [name, value] of Object.entries(options.headers)) {
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'content-length' || lower === 'transfer-encoding') continue
    // curl picks the browser-matching Accept-Encoding; forcing identity breaks it.
    if (lower === 'accept-encoding') continue
    args.push('-H', `${name}: ${value}`)
  }
  if (options.body && options.body.length > 0) args.push('--data-binary', '@-')
  args.push(options.target)

  let child: ChildProcess
  try {
    child = spawn(options.binary, args, {
      env: withoutProxyEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new TunnelError('IMPERSONATE', `Could not start curl-impersonate: ${error instanceof Error ? error.message : String(error)}`)
  }
  options.log?.(`spawn target=${options.target} method=${options.method} proxy=${options.proxyUrl !== undefined} body=${options.body?.length ?? 0}B profile=${profile}`)
  const aborted = (): void => { child.kill('SIGKILL') }
  options.signal?.addEventListener('abort', aborted, { once: true })
  if (options.signal?.aborted) aborted()

  if (options.body && options.body.length > 0 && child.stdin) {
    child.stdin.end(options.body)
  } else {
    child.stdin?.end()
  }

  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    if (stderr.length < 8_000) stderr += chunk
  })

  const headerDone = new Promise<ImpersonateStream>((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let resolvedHeaderBlock = false
    let bodyBytes = 0
    let skippedPreambles = 0
    const fail = (error: TunnelError): void => {
      options.signal?.removeEventListener('abort', aborted)
      reject(error)
    }
    child.once('error', error => fail(new TunnelError('IMPERSONATE', `curl-impersonate failed: ${error.message}`)))
    child.once('exit', () => {
      if (!resolvedHeaderBlock) {
        fail(new TunnelError('IMPERSONATE', `curl-impersonate exited before responding${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`))
      }
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (resolvedHeaderBlock) return
      buffer = Buffer.concat([buffer, chunk])
      // Loop: a proxy hop emits its own header blocks before the real response —
      // "HTTP/1.1 200 Connection Established" from CONNECT, then interim 1xx.
      for (;;) {
        const split = findHeaderSplit(buffer)
        if (split === undefined) return
        const blockText = buffer.subarray(0, split.bodyStart).toString('utf8')
        const parsed = parseHeaderBlock(blockText)
        if (parsed === undefined) return
        const isPreamble = isPreambleBlock(parsed, blockText)
        if (!isPreamble) {
          resolvedHeaderBlock = true
          options.signal?.removeEventListener('abort', aborted)
          options.log?.(`response status=${parsed.statusCode} preambles=${skippedPreambles} headers=${Object.keys(parsed.headers).length} firstBody=${buffer.length - split.bodyStart}B`)
          const stream: ImpersonateStream = Object.assign(new PassThrough(), {
            statusCode: parsed.statusCode,
            headers: parsed.headers,
            complete: false,
          })
          const body = buffer.subarray(split.bodyStart)
          bodyBytes = body.length
          if (body.length > 0) stream.write(body)
          child.stdout?.removeAllListeners()
          child.stdout?.on('data', (next: Buffer) => {
            bodyBytes += next.length
            stream.write(next)
          })
          child.stdout?.once('end', () => {
            options.log?.(`stream end total=${bodyBytes}B status=${parsed.statusCode}`)
            stream.end()
          })
          child.stdout?.on('error', () => stream.destroy())
          resolve(stream)
          return
        }
        skippedPreambles += 1
        options.log?.(`preamble ${skippedPreambles}: ${blockText.split(/\r?\n/)[0]?.trim()}`)
        buffer = buffer.subarray(split.bodyStart)
      }
    })
  })

  const status = await headerDone
  child.stderr = null
  return {
    statusCode: status.statusCode,
    headers: status.headers as Record<string, string>,
    stream: status,
  }
}

interface HeaderSplit {
  readonly bodyStart: number
}

/**
 * True for blocks that are transport preamble, not the response: the CONNECT
 * tunnel's own "200 Connection Established" and interim 1xx replies. Without
 * this the gateway hands the real response headers downstream as body bytes,
 * which parses as an empty SSE stream.
 */
export function isPreambleBlock(
  parsed: { statusCode: number; headers: http.IncomingHttpHeaders },
  blockText: string,
): boolean {
  if (parsed.statusCode < 200) return true
  if (/established/i.test(blockText.split(/\r?\n/)[0] ?? '')) return true
  if (parsed.statusCode === 200 && Object.keys(parsed.headers).length === 0) return true
  return false
}

/** Pure header-block helpers, exported for tests and diagnostics. */
export function findHeaderSplit(buffer: Buffer): HeaderSplit | undefined {
  const crlf = buffer.indexOf('\r\n\r\n')
  const lf = buffer.indexOf('\n\n')
  if (crlf === -1 && lf === -1) return undefined
  if (crlf === -1) return { bodyStart: lf + 2 }
  if (lf === -1) return { bodyStart: crlf + 4 }
  return { bodyStart: Math.min(crlf + 4, lf + 2) }
}

export function parseHeaderBlock(text: string): { statusCode: number; headers: http.IncomingHttpHeaders } | undefined {
  const lines = text.split(/\r?\n/)
  let status = -1
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})/.exec(line)
    if (statusMatch !== null && status === -1) {
      status = Number(statusMatch[1])
      continue
    }
    if (status === -1) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (headers[name] === undefined) headers[name] = value
  }
  if (status < 100) return undefined
  // Node re-encodes the body we forward; stale length/TE/encoding breaks the write.
  delete headers['transfer-encoding']
  delete headers['content-encoding']
  delete headers['content-length']
  delete headers['connection']
  return { statusCode: status, headers }
}
