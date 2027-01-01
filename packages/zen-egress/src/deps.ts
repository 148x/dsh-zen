/** Pinned dependency resolver, downloader, SHA-256 verifier, and safe extractor. */
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gunzipSync, inflateRawSync } from 'node:zlib'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { dependencyEnv, missingAssetMessage, resolveAsset, type EgressAsset, type PinnedAssetID } from './manifest.js'

export type InstallResult =
  | { readonly ok: true; readonly path: string; readonly asset: EgressAsset; readonly installed: boolean; readonly attemptedUrls: readonly string[] }
  | { readonly ok: false; readonly error: string; readonly asset?: EgressAsset; readonly attemptedUrls: readonly string[] }

export interface InstallOptions {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly root: string
  readonly attempts?: number
  readonly retryDelayMs?: number
  readonly mirrors?: readonly string[]
  readonly sleep?: (ms: number) => Promise<void>
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function managedRoot(root: string): string {
  return join(root, 'deps')
}
export function managedPath(id: PinnedAssetID, version: string, root: string): string {
  return join(managedRoot(root), id, version)
}

interface Marker { id?: string; version?: string; sha256?: string; binarySha256?: string }

function readMarker(dir: string): Marker | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Marker
  } catch {
    return undefined
  }
}

export function installedAssetBinary(id: PinnedAssetID, asset: EgressAsset, root: string): string | undefined {
  const dir = managedPath(id, asset.version, root)
  const binary = join(dir, asset.binary)
  if (!existsSync(binary)) return undefined
  const marker = readMarker(dir)
  if (!marker || marker.id !== id || marker.version !== asset.version || marker.sha256 !== asset.sha256) return undefined
  if (marker.binarySha256 !== undefined) {
    try {
      if (sha256(readFileSync(binary)) !== marker.binarySha256) return undefined
    } catch {
      return undefined
    }
  }
  return binary
}

/** Resolve an override environment variable or installed managed binary. */
export function findDependency(id: PinnedAssetID, root: string): string | undefined {
  const override = process.env[dependencyEnv[id]]
  if (override && override.trim()) {
    try {
      if (statSync(override).isFile()) return override
    } catch {
      /* ignore */
    }
  }
  const asset = resolveAsset(id)
  if (!asset) return undefined
  return installedAssetBinary(id, asset, root)
}

function parseOctal(buffer: Buffer): number {
  const raw = buffer.toString('ascii').replace(/\0.*$/, '').trim()
  return /^[0-7]+$/.test(raw) ? Number.parseInt(raw, 8) : 0
}
function parseString(buffer: Buffer): string {
  const end = buffer.indexOf(0)
  return buffer.subarray(0, end === -1 ? buffer.length : end).toString('utf8')
}
function safePath(input: string): string {
  if (!input || input.includes('\0')) throw new Error('archive entry has an invalid path')
  if (input.startsWith('/') || input.startsWith('\\') || /^[A-Za-z]:/.test(input)) throw new Error(`archive entry is absolute: ${input}`)
  const clean: string[] = []
  for (const part of input.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') throw new Error(`archive entry escapes target: ${input}`)
    clean.push(part)
  }
  if (clean.length === 0) throw new Error('archive entry has no file name')
  return clean.join('/')
}

export interface ArchiveEntry { readonly path: string; readonly data: Buffer }

export function extractTarGz(data: Buffer): ArchiveEntry[] {
  const tar = gunzipSync(data)
  const entries: ArchiveEntry[] = []
  let offset = 0
  let longName: string | undefined
  let paxPath: string | undefined
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const name = parseString(header.subarray(0, 100))
    const prefix = parseString(header.subarray(345, 500))
    const size = parseOctal(header.subarray(124, 136))
    const type = String.fromCharCode(header[156] || 0x30)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) throw new Error('archive entry is truncated')
    const body = Buffer.from(tar.subarray(dataStart, dataEnd))
    offset = dataStart + Math.ceil(size / 512) * 512
    if (type === 'L') { longName = parseString(body); continue }
    if (type === 'x') {
      for (const line of body.toString('utf8').split('\n')) {
        const space = line.indexOf(' ')
        if (space > 0 && line.slice(space + 1).startsWith('path=')) paxPath = line.slice(space + 1 + 5)
      }
      continue
    }
    if (type === 'g' || type === '0' && false) continue
    if (type !== '0' && type !== '\0') {
      longName = undefined
      paxPath = undefined
      continue
    }
    const fullName = paxPath ?? (longName ?? (prefix ? `${prefix}/${name}` : name))
    entries.push({ path: safePath(fullName), data: body })
    longName = undefined
    paxPath = undefined
  }
  return entries
}

export function extractZip(data: Buffer): ArchiveEntry[] {
  let eocd = -1
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('invalid zip archive')
  const count = data.readUInt16LE(eocd + 10)
  let offset = data.readUInt32LE(eocd + 16)
  const entries: ArchiveEntry[] = []
  for (let index = 0; index < count; index++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) throw new Error('invalid zip central directory')
    const method = data.readUInt16LE(offset + 10)
    const compressedSize = data.readUInt32LE(offset + 20)
    const uncompressedSize = data.readUInt32LE(offset + 24)
    const nameLength = data.readUInt16LE(offset + 28)
    const extraLength = data.readUInt16LE(offset + 30)
    const commentLength = data.readUInt16LE(offset + 32)
    const localOffset = data.readUInt32LE(offset + 42)
    const rawName = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    offset += 46 + nameLength + extraLength + commentLength
    if (rawName.endsWith('/')) continue
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('invalid zip local header')
    const localNameLength = data.readUInt16LE(localOffset + 26)
    const localExtraLength = data.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > data.length) throw new Error('archive entry is truncated')
    const compressed = data.subarray(dataStart, dataEnd)
    const body = method === 0 ? Buffer.from(compressed) : method === 8 ? inflateRawSync(compressed) : (() => { throw new Error(`unsupported zip method ${method}`) })()
    if (body.length !== uncompressedSize) throw new Error('archive entry size mismatch')
    entries.push({ path: safePath(rawName), data: body })
  }
  return entries
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() })
}

async function download(asset: EgressAsset, url: string, options: InstallOptions): Promise<Buffer> {
  const fetcher = options.fetch ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 120_000)
  timer.unref?.()
  try {
    const response = await fetcher(url, { signal: controller.signal, redirect: 'follow', headers: { 'user-agent': 'dsh-zen' } })
    if (!response.ok) throw new Error(`download failed with HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const actual = sha256(bytes)
    if (actual !== asset.sha256) throw new Error(`SHA256 mismatch (expected ${asset.sha256}, got ${actual})`)
    return bytes
  } finally {
    clearTimeout(timer)
  }
}

function candidateUrls(asset: EgressAsset, options: InstallOptions): string[] {
  const envMirrors = (process.env.DSH_ZEN_DEPS_MIRROR_URLS ?? '').split(/[\n,]/).map(v => v.trim()).filter(Boolean)
  const urls = [asset.url]
  for (const raw of [...(options.mirrors ?? envMirrors)].slice(0, 3)) {
    const base = raw.trim()
    if (!base) continue
    const expanded = base.includes('{url}') ? base.replaceAll('{url}', asset.url) : `${base.replace(/\/+$/, '')}/${asset.url}`
    if (/^https?:\/\//i.test(expanded) && !urls.includes(expanded)) urls.push(expanded)
  }
  return urls
}

/** Download, verify, extract, and atomically install a pinned asset. */
export async function installDependency(id: PinnedAssetID, options: InstallOptions): Promise<InstallResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const asset = resolveAsset(id, platform, arch)
  if (!asset) return { ok: false, error: missingAssetMessage(id, platform, arch), attemptedUrls: [] }
  const root = options.root
  const existing = installedAssetBinary(id, asset, root)
  if (existing) return { ok: true, path: existing, asset, installed: false, attemptedUrls: [] }

  const parent = join(managedRoot(root), id)
  const target = managedPath(id, asset.version, root)
  const attemptedUrls: string[] = []
  await mkdir(parent, { recursive: true })
  const lockFile = join(parent, '.install.lock')
  try {
    return await withFileLock(lockFile, async () => {
      const raced = installedAssetBinary(id, asset, root)
      if (raced) return { ok: true as const, path: raced, asset, installed: false, attemptedUrls }
      const urls = candidateUrls(asset, options)
      const attempts = Math.max(1, Math.min(5, Math.floor(options.attempts ?? 2)))
      const retryDelay = Math.max(0, options.retryDelayMs ?? 250)
      const sleeper = options.sleep ?? defaultSleep
      let bytes: Buffer | undefined
      let lastError: unknown
      for (let round = 0; round < attempts && !bytes; round++) {
        for (const url of urls) {
          if (!attemptedUrls.includes(url)) attemptedUrls.push(url)
          try { bytes = await download(asset, url, options); break } catch (error) { lastError = error }
        }
        if (!bytes && round < attempts - 1) await sleeper(retryDelay * 2 ** round)
      }
      if (!bytes) throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'download failed'))
      const staging = join(parent, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
      try {
        mkdirSync(staging, { recursive: true })
        const binaryName = asset.binary
        if (asset.archive === 'file') {
          writeFileSync(join(staging, binaryName), bytes, { mode: 0o755 })
        } else {
          const entries = asset.archive === 'tar.gz' ? extractTarGz(bytes) : extractZip(bytes)
          const binary = entries.find(entry => entry.path.split('/').at(-1) === binaryName)
          if (!binary) throw new Error(`${binaryName} not found in archive`)
          const torFiles = new Set(['lyrebird', 'lyrebird.exe', 'conjure-client', 'conjure-client.exe', 'pt_config.json', 'geoip', 'geoip6'])
          for (const entry of entries) {
            const base = entry.path.split('/').at(-1) ?? ''
            const keep = base === binaryName
              || (id === 'tor' && torFiles.has(base))
              || ((id === 'wireproxy' || id === 'usque') && /^(LICENSE|README)/i.test(base))
              || (id === 'impersonate' && base === 'LICENSE')
            if (!keep) continue
            writeFileSync(join(staging, base), entry.data)
            if (base === binaryName || /^(lyrebird|conjure-client)(\.exe)?$/.test(base)) chmodSync(join(staging, base), 0o755)
          }
        }
        if (!existsSync(join(staging, binaryName))) throw new Error(`${binaryName} missing after extraction`)
        const binarySha256 = sha256(readFileSync(join(staging, binaryName)))
        writeFileSync(join(staging, 'manifest.json'), JSON.stringify({
          id: asset.id, name: asset.name, version: asset.version, sha256: asset.sha256,
          binarySha256, url: asset.url, installedAt: new Date().toISOString(),
        }, null, 2))
        rmSync(target, { recursive: true, force: true })
        renameSync(staging, target)
        return { ok: true as const, path: join(target, binaryName), asset, installed: true, attemptedUrls }
      } catch (error) {
        rmSync(staging, { recursive: true, force: true })
        throw error
      }
    }, { waitMs: 120_000 })
  } catch (error) {
    return {
      ok: false,
      error: `Could not install ${asset.name} ${asset.version}: ${error instanceof Error ? error.message : String(error)}`,
      asset,
      attemptedUrls,
    }
  }
}

/** Resolve or install an asset, invoking the installing callback around the work. */
export async function ensureDependency(
  id: PinnedAssetID,
  options: InstallOptions & { onInstalling?: (info: { id: string; name: string; version: string } | undefined) => void },
): Promise<InstallResult> {
  const existing = findDependency(id, options.root)
  const asset = resolveAsset(id, options.platform, options.arch)
  if (existing && asset) return { ok: true, path: existing, asset, installed: false, attemptedUrls: [] }
  if (!asset) return { ok: false, error: missingAssetMessage(id, options.platform, options.arch), attemptedUrls: [] }
  options.onInstalling?.({ id: asset.id, name: asset.name, version: asset.version })
  try {
    return await installDependency(id, options)
  } finally {
    options.onInstalling?.(undefined)
  }
}

export { dirname }
