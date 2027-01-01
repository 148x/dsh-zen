/** Managed curl-impersonate transport: browser-grade TLS for managed hosts. */
import { spawn, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { withoutProxyEnv } from './env.js'
import { TunnelError } from './types.js'

/** Modern Chrome client hello; a target present in the pinned curl-impersonate build. */
export const IMPERSONATE_TARGET = 'chrome151'

export interface ImpersonateRequestOptions {
  readonly binary: string
  readonly target: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: Buffer
  readonly proxyUrl?: string
  readonly impersonateTarget?: string
  readonly connectTimeoutMs?: number
  readonly signal?: AbortSignal
}

export interface ImpersonateResponse {
  readonly statusCode: number
  readonly headers: Record<string, string>
  readonly stream: http.IncomingMessage
}

/**
 * One request through curl-impersonate. Response shape mirrors
 * proxyHttpRequest so the gateway can stream it like any upstream. The
 * impersonation applies to the outbound TLS to the target; the proxy hop stays
 * a plain local HTTP CONNECT into the tunnel bridge.
 */
export async function impersonateHttpRequest(options: ImpersonateRequestOptions): Promise<ImpersonateResponse> {
  const args = [
    '-sS', '--no-buffer', '-i',
    '--impersonate', options.impersonateTarget ?? IMPERSONATE_TARGET,
    '--connect-timeout', String(Math.max(1, Math.round((options.connectTimeoutMs ?? 30_000) / 1000))),
  ]
  if (options.proxyUrl) args.push('--proxy', options.proxyUrl)
  if (options.method !== 'GET' && options.method !== 'HEAD') args.push('-X', options.method)
  for (const [name, value] of Object.entries(options.headers)) {
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'content-length' || lower === 'transfer-encoding') continue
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

  const headerDone = new Promise<http.IncomingMessage>((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let resolvedHeaderBlock = false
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
      const split = findHeaderSplit(buffer)
      if (split === undefined) return
      const parsed = parseHeaderBlock(buffer.subarray(0, split.bodyStart).toString('utf8'))
      if (parsed === undefined) return
      if (parsed.statusCode < 200) {
        // 1xx interim: drop it and keep parsing the real header block.
        buffer = buffer.subarray(split.bodyStart)
        return
      }
      resolvedHeaderBlock = true
      options.signal?.removeEventListener('abort', aborted)
      const stream = new PassThrough() as http.IncomingMessage
      ;(stream as unknown as { statusCode: number }).statusCode = parsed.statusCode
      ;(stream as unknown as { headers: Record<string, string> }).headers = parsed.headers
      ;(stream as unknown as { complete: boolean }).complete = false
      if (split.bodyStart < buffer.length) stream.write(buffer.subarray(split.bodyStart))
      child.stdout?.removeAllListeners()
      child.stdout?.pipe(stream)
      resolve(stream)
    })
  })

  const stream = await headerDone
  child.stderr = null
  return {
    statusCode: (stream as unknown as { statusCode: number }).statusCode,
    headers: (stream as unknown as { headers: Record<string, string> }).headers,
    stream,
  }
}

interface HeaderSplit {
  readonly bodyStart: number
}

function findHeaderSplit(buffer: Buffer): HeaderSplit | undefined {
  const crlf = buffer.indexOf('\r\n\r\n')
  const lf = buffer.indexOf('\n\n')
  if (crlf === -1 && lf === -1) return undefined
  if (crlf === -1) return { bodyStart: lf + 2 }
  if (lf === -1) return { bodyStart: crlf + 4 }
  return { bodyStart: Math.min(crlf + 4, lf + 2) }
}

function parseHeaderBlock(text: string): { statusCode: number; headers: Record<string, string> } | undefined {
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
  // Node re-encodes the body we forward; a stale length or TE breaks the write.
  delete headers['transfer-encoding']
  return { statusCode: status, headers }
}
