/** Shared process and loopback port helpers. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'

export interface RunResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly error?: string
}

export function runProcess(
  binary: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; cwd?: string } = { env: {} },
): Promise<RunResult> {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const child = spawn(binary, [...args], {
      env: options.env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    const trim = (): void => { stdout = stdout.slice(-64 * 1024); stderr = stderr.slice(-64 * 1024) }
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); trim() })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); trim() })
    const finish = (code: number | null, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, timedOut, ...(error ? { error } : {}) })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }, options.timeoutMs ?? 45_000)
    timer.unref?.()
    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish(null, 'cancelled')
    }
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', (error: Error) => finish(null, error.message))
    child.once('close', (code: number | null) => finish(code))
  })
}

export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() })
}
