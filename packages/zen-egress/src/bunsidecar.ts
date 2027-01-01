/** Bun fetch sidecar transport: the runtime TLS fingerprint the free-pool gate accepts. */
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname as pathDirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type http from 'node:http'
import { withoutProxyEnv } from './env.js'
import { TunnelError } from './types.js'
import { findHeaderSplit, isPreambleBlock, parseHeaderBlock } from './impersonate.js'

export type BunStream = PassThrough & {
  statusCode: number
  headers: http.IncomingHttpHeaders
  complete: boolean
}

export interface BunRequestOptions {
  readonly bunBinary: string
  readonly scriptPath: string
  readonly target: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: Buffer
  /** HTTP proxy URL (Bun fetch rejects socks) — our bridge, with creds = circuit tag. */
  readonly proxyUrl?: string
  readonly signal?: AbortSignal
  readonly connectTimeoutMs?: number
  readonly log?: (line: string) => void
}

export interface BunResponse {
  readonly statusCode: number
  readonly headers: Record<string, string>
  readonly stream: BunStream
}

export const BUN_SIDECAR_SCRIPT = `// dsh-zen bun fetch sidecar: one HTTP(S) request per invocation.
// argv[2] = JSON spec {url, method, headers, proxy}; request body on stdin.
// stdout = response head (status line + headers) then body, like curl -i.
const spec = JSON.parse(Bun.argv[2])
const body = await new Response(Bun.stdin.stream()).text()
const init = {
  method: spec.method,
  headers: spec.headers,
  redirect: 'manual',
  ...(spec.proxy ? { proxy: spec.proxy } : {}),
  ...(body.length > 0 ? { body } : {}),
}
try {
  const res = await fetch(spec.url, init)
  const head = []
  head.push('HTTP/1.1 ' + res.status + ' ' + (res.statusText || '') + '\\r\\n')
  res.headers.forEach((v, k) => {
    const l = k.toLowerCase()
    if (l === 'transfer-encoding' || l === 'content-encoding' || l === 'content-length' || l === 'connection') return
    head.push(k + ': ' + v + '\\r\\n')
  })
  head.push('\\r\\n')
  await Bun.write(Bun.stdout, head.join(''))
  await Bun.write(Bun.stdout, res)
} catch (error) {
  await Bun.write(Bun.stderr, 'sidecar error: ' + (error?.message ?? String(error)) + '\\n')
  process.exit(1)
}
`

export function ensureSidecarScript(dataDir: string): string {
  const dir = join(dataDir, 'deps', 'bun')
  mkdirSync(dir, { recursive: true })
  const script = join(dir, 'bun-proxy.mjs')
  writeFileSync(script, BUN_SIDECAR_SCRIPT, { mode: 0o755 })
  return script
}

export async function bunHttpRequest(options: BunRequestOptions): Promise<BunResponse> {
  const spec: Record<string, unknown> = {
    url: options.target,
    method: options.method,
    headers: options.headers,
    ...(options.proxyUrl !== undefined ? { proxy: options.proxyUrl } : {}),
  }
  let child: ChildProcess
  try {
    child = spawn(options.bunBinary, [options.scriptPath, JSON.stringify(spec)], {
      env: withoutProxyEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new TunnelError('BUN_SIDECAR', `Could not start bun sidecar: ${error instanceof Error ? error.message : String(error)}`)
  }
  const started = Date.now()
  options.log?.(`spawn target=${options.target} method=${options.method} proxy=${options.proxyUrl !== undefined} body=${options.body?.length ?? 0}B`)
  const aborted = (): void => { child.kill('SIGKILL') }
  options.signal?.addEventListener('abort', aborted, { once: true })
  if (options.signal?.aborted) aborted()

  if (options.body && options.body.length > 0 && child.stdin) child.stdin.end(options.body)
  else child.stdin?.end()

  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    if (stderr.length < 4_000) stderr += chunk
  })

  const headerDone = new Promise<BunStream>((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let resolved = false
    const fail = (error: TunnelError): void => {
      options.signal?.removeEventListener('abort', aborted)
      reject(error)
    }
    child.once('error', error => fail(new TunnelError('BUN_SIDECAR', `bun sidecar failed: ${error.message}`)))
    child.once('exit', () => {
      if (!resolved) {
        fail(new TunnelError('BUN_SIDECAR', `bun sidecar exited before responding${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`))
      }
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (resolved) return
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const split = findHeaderSplit(buffer)
        if (split === undefined) return
        const blockText = buffer.subarray(0, split.bodyStart).toString('utf8')
        const parsed = parseHeaderBlock(blockText)
        if (parsed === undefined) return
        if (isPreambleBlock(parsed, blockText)) {
          buffer = buffer.subarray(split.bodyStart)
          continue
        }
        resolved = true
        options.signal?.removeEventListener('abort', aborted)
        options.log?.(`response status=${parsed.statusCode} headers=${Object.keys(parsed.headers).length} firstBody=${buffer.length - split.bodyStart}B elapsed=${Date.now() - started}ms`)
        const stream: BunStream = Object.assign(new PassThrough(), {
          statusCode: parsed.statusCode,
          headers: parsed.headers,
          complete: false,
        })
        if (split.bodyStart < buffer.length) stream.write(buffer.subarray(split.bodyStart))
        child.stdout?.removeAllListeners()
        child.stdout?.pipe(stream)
        resolve(stream)
        return
      }
    })
  })

  const stream = await headerDone
  child.stderr = null
  return { statusCode: stream.statusCode, headers: stream.headers as Record<string, string>, stream }
}

/** Kept out of hot paths: diagnostics want the script path, nothing else. */
export function sidecarDiag(dataDir: string, line: string): void {
  try {
    const file = join(dataDir, 'deps', 'bun', 'sidecar.log')
    mkdirSync(pathDirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch { /* diagnostics must not break requests */ }
}
