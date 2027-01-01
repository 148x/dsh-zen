/** Bounded child-process supervisor with capped logs and parent-exit cleanup. */
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

export type SupervisorKind = 'warp' | 'masque' | 'tor'

export interface SupervisorSpec {
  readonly kind: SupervisorKind
  readonly binary: string
  readonly args: readonly string[]
  readonly configPath: string
  readonly pidFile: string
  readonly logPath: string
  readonly env: Record<string, string>
}

export interface PidRecord {
  readonly childPid: number
  readonly kind: SupervisorKind
  readonly command: string
  readonly configPath: string
}

const MAX_LOG_BYTES = 128 * 1024
const children = new Map<number, ManagedChild>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const child of children.values()) child.killNow()
  })
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function readPidRecord(file: string): PidRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<PidRecord>
    if (typeof value.childPid !== 'number') return undefined
    return {
      childPid: value.childPid,
      kind: value.kind ?? 'warp',
      command: typeof value.command === 'string' ? value.command : '',
      configPath: typeof value.configPath === 'string' ? value.configPath : '',
    }
  } catch {
    return undefined
  }
}

export function tailLogLines(file: string, lines = 5): string[] {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean).slice(-lines)
  } catch {
    return []
  }
}

export class ManagedChild {
  readonly pid: number | undefined
  private readonly child: ChildProcess
  private exited = false
  private exitPromise: Promise<void>
  private logFd: number

  constructor(readonly spec: SupervisorSpec) {
    installExitHook()
    mkdirSync(dirname(spec.pidFile), { recursive: true })
    rmSync(spec.logPath, { force: true })
    this.logFd = openSync(spec.logPath, 'a', 0o600)
    this.child = spawn(spec.binary, [...spec.args], {
      env: spec.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.pid = this.child.pid
    const append = (chunk: Buffer): void => {
      try {
        if (statSync(spec.logPath).size > MAX_LOG_BYTES) return
        writeSync(this.logFd, chunk)
      } catch { /* ignore logging failure */ }
    }
    this.child.stdout?.on('data', append)
    this.child.stderr?.on('data', append)
    this.exitPromise = new Promise(resolve => {
      this.child.once('exit', () => {
        this.exited = true
        try { closeSync(this.logFd) } catch { /* ignore */ }
        rmSync(spec.pidFile, { force: true })
        children.delete(this.pid ?? -1)
        resolve()
      })
      this.child.once('error', () => { /* exit will follow */ })
    })
    if (this.pid !== undefined) {
      children.set(this.pid, this)
      try {
        writeFileSyncMode(spec.pidFile, JSON.stringify({
          childPid: this.pid, kind: spec.kind,
          command: [spec.binary, ...spec.args].join(' '), configPath: spec.configPath,
        } satisfies PidRecord))
      } catch { /* ignore */ }
    }
  }

  isAlive(): boolean { return !this.exited && isPidAlive(this.pid ?? 0) }
  logText(): string {
    try { return readFileSync(this.spec.logPath, 'utf8') } catch { return '' }
  }
  async stop(timeoutMs = 5_000): Promise<void> {
    if (this.exited) return
    await this.signal('SIGTERM')
    const settled = await Promise.race([
      this.exitPromise.then(() => true),
      new Promise<boolean>(resolve => { const t = setTimeout(() => resolve(false), timeoutMs); t.unref?.() }),
    ])
    if (!settled) {
      await this.signal('SIGKILL')
      this.killNow()
      await Promise.race([this.exitPromise, new Promise(resolve => { const t = setTimeout(resolve, 1_000); t.unref?.() })])
    }
  }
  killNow(): void {
    if (this.exited || this.pid === undefined) return
    try {
      if (process.platform !== 'win32') process.kill(-this.pid, 'SIGKILL')
      else this.child.kill('SIGKILL')
    } catch {
      try { this.child.kill('SIGKILL') } catch { /* ignore */ }
    }
  }
  private async signal(sig: NodeJS.Signals): Promise<void> {
    if (this.pid === undefined) return
    try {
      if (process.platform !== 'win32') process.kill(-this.pid, sig)
      else this.child.kill(sig)
    } catch { /* process already gone */ }
  }
}

function writeFileSyncMode(file: string, content: string): void {
  const fd = openSync(file, 'w', 0o600)
  try { writeSync(fd, content) } finally { closeSync(fd) }
}

/** Spawn a supervised child. */
export function spawnSupervised(spec: SupervisorSpec): ManagedChild {
  const child = new ManagedChild(spec)
  if (child.pid === undefined) throw new Error(`${spec.kind} process failed to spawn`)
  return child
}

/** Stop a previous supervised process recorded in a pid file. */
export async function stopSupervisedPid(pidFile: string): Promise<void> {
  const record = readPidRecord(pidFile)
  if (!record) {
    rmSync(pidFile, { force: true })
    return
  }
  const managed = children.get(record.childPid)
  if (managed) {
    await managed.stop()
    return
  }
  if (!isPidAlive(record.childPid)) {
    rmSync(pidFile, { force: true })
    return
  }
  try {
    if (process.platform !== 'win32') process.kill(-record.childPid, 'SIGTERM')
    else process.kill(record.childPid, 'SIGTERM')
  } catch {
    try { process.kill(record.childPid, 'SIGTERM') } catch { /* ignore */ }
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && isPidAlive(record.childPid)) {
    await new Promise(resolve => { const t = setTimeout(resolve, 100); t.unref?.() })
  }
  if (isPidAlive(record.childPid)) {
    try { process.kill(record.childPid, 'SIGKILL') } catch { /* ignore */ }
  }
  rmSync(pidFile, { force: true })
}
