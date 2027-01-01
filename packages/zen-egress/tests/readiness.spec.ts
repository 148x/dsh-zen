import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dependencyEnv, missingAssetMessage, resolveAsset, type PinnedAssetID } from '../src/manifest.ts'
import {
  DIRECT_MODE_HINT,
  previewEgressRoute,
  readinessFromSnapshot,
  type ReadinessOptions,
} from '../src/readiness.ts'
import type { EgressSnapshot } from '../src/types.ts'
import { makeTempDir, removeTempDir, setEnv } from './helpers.ts'

const tempDirs: string[] = []
const restores: Array<{ restore(): void }> = []

function tempDir(): string {
  const dir = makeTempDir('dsh-zen-readiness-')
  tempDirs.push(dir)
  return dir
}

function existingFile(dir: string, name: string): string {
  const path = join(dir, name)
  writeFileSync(path, '#!/bin/sh\n')
  return path
}

function expectedMissing(id: PinnedAssetID): string {
  return resolveAsset(id) ? `Missing ${id === 'tor' ? 'Tor' : id}` : missingAssetMessage(id)
}

function options(root: string, overrides: Partial<ReadinessOptions> = {}): ReadinessOptions {
  return {
    root,
    warpProtocol: 'masque',
    autoRotate: true,
    maxRotationsPerHour: 30,
    ...overrides,
  }
}

function warpReady(overrides: Partial<EgressSnapshot> = {}): EgressSnapshot {
  return {
    mode: 'warp',
    phase: 'ready',
    exitIp: '198.51.100.20',
    verifiedAt: 1_700_000_000_000,
    warp: { httpUrl: 'http://127.0.0.1:41000' },
    ...overrides,
  }
}

function torReady(overrides: Partial<EgressSnapshot> = {}): EgressSnapshot {
  return {
    mode: 'tor',
    phase: 'active',
    exitIp: '203.0.113.30',
    verifiedAt: 1_700_000_000_000,
    tor: { httpUrl: 'http://127.0.0.1:42000', socksUrl: 'socks5://127.0.0.1:42001' },
    ...overrides,
  }
}

beforeEach(() => {
  for (const name of Object.keys(dependencyEnv) as PinnedAssetID[]) {
    restores.push(setEnv(dependencyEnv[name], undefined))
  }
})

afterEach(() => {
  for (const restore of restores.splice(0)) restore.restore()
  for (const dir of tempDirs.splice(0)) removeTempDir(dir)
})

function item(readiness: ReturnType<typeof readinessFromSnapshot>, id: string) {
  return readiness.items.find(entry => entry.id === id)
}

describe('readinessFromSnapshot', () => {
  it('treats direct mode as ready with only the mode item', () => {
    const root = tempDir()
    const readiness = readinessFromSnapshot({ mode: 'direct', phase: 'off' }, options(root))
    expect(readiness).toEqual({
      ready: true,
      mode: 'direct',
      items: [{
        id: 'mode',
        ok: true,
        label: 'Mode selected',
        detail: 'Direct — no tunnel',
        hint: DIRECT_MODE_HINT,
      }],
    })
  })

  it('reports missing MASQUE, WireGuard, and Tor dependencies honestly', () => {
    const root = tempDir()
    const masque = readinessFromSnapshot({ mode: 'warp', phase: 'starting' }, options(root))
    expect(masque.ready).toBe(false)
    expect(item(masque, 'mode')).toEqual({ id: 'mode', ok: true, label: 'Mode selected', detail: 'WARP' })
    const masqueDeps = item(masque, 'dependencies')
    expect(masqueDeps).toMatchObject({
      id: 'dependencies',
      ok: false,
      label: 'Dependencies',
      detail: expectedMissing('usque'),
      hint: 'Start the tunnel from dsh-zen settings to install pinned helpers.',
      fix: 'setup',
    })

    const wireguard = readinessFromSnapshot(
      { mode: 'warp', phase: 'starting' },
      options(root, { warpProtocol: 'wireguard' }),
    )
    const wireguardDeps = item(wireguard, 'dependencies')
    expect(wireguardDeps?.ok).toBe(false)
    expect(wireguardDeps?.detail).toContain(expectedMissing('wireproxy'))
    expect(wireguardDeps?.detail).toContain(expectedMissing('wgcf'))

    const tor = readinessFromSnapshot({ mode: 'tor', phase: 'starting' }, options(root))
    expect(tor.ready).toBe(false)
    expect(item(tor, 'mode')).toEqual({ id: 'mode', ok: true, label: 'Mode selected', detail: 'Tor' })
    expect(item(tor, 'dependencies')).toMatchObject({
      id: 'dependencies',
      ok: false,
      detail: expectedMissing('tor'),
      fix: 'setup',
    })
  })

  it('accepts installed dependency overrides and reports them by label', () => {
    const root = tempDir()
    const binDir = tempDir()
    restores.push(setEnv('DSH_ZEN_USQUE_BIN', existingFile(binDir, 'usque')))
    const masque = readinessFromSnapshot(warpReady(), options(root))
    expect(masque.ready).toBe(true)
    expect(item(masque, 'dependencies')).toEqual({
      id: 'dependencies',
      ok: true,
      label: 'Dependencies',
      detail: 'usque installed',
    })

    restores.push(setEnv('DSH_ZEN_WIREPROXY_BIN', existingFile(binDir, 'wireproxy')))
    restores.push(setEnv('DSH_ZEN_WGCF_BIN', existingFile(binDir, 'wgcf')))
    const wireguard = readinessFromSnapshot(
      warpReady({ phase: 'active' }),
      options(root, { warpProtocol: 'wireguard' }),
    )
    expect(item(wireguard, 'dependencies')?.detail).toBe('wireproxy, wgcf installed')
    expect(wireguard.ready).toBe(true)

    restores.push(setEnv('DSH_ZEN_TOR_BIN', existingFile(binDir, 'tor')))
    const tor = readinessFromSnapshot(torReady(), options(root))
    expect(item(tor, 'dependencies')).toEqual({
      id: 'dependencies',
      ok: true,
      label: 'Dependencies',
      detail: 'Tor installed',
    })
    expect(tor.ready).toBe(true)
  })

  it('ignores empty or missing dependency override paths', () => {
    const root = tempDir()
    const binDir = tempDir()
    restores.push(setEnv('DSH_ZEN_USQUE_BIN', '   '))
    restores.push(setEnv('DSH_ZEN_TOR_BIN', join(binDir, 'missing-binary')))
    const readiness = readinessFromSnapshot(warpReady(), options(root))
    expect(item(readiness, 'dependencies')?.ok).toBe(false)
    expect(item(readiness, 'dependencies')?.detail).toBe(expectedMissing('usque'))
  })

  it('describes tunnel phase, error, and readiness transitions', () => {
    const root = tempDir()
    const binDir = tempDir()
    restores.push(setEnv('DSH_ZEN_USQUE_BIN', existingFile(binDir, 'usque')))

    const starting = readinessFromSnapshot({ mode: 'warp', phase: 'starting' }, options(root))
    expect(item(starting, 'tunnel')).toMatchObject({
      ok: false,
      label: 'WARP tunnel',
      detail: 'starting',
      hint: 'Start the tunnel from dsh-zen settings.',
      fix: 'setup',
    })

    const failed = readinessFromSnapshot(
      { mode: 'warp', phase: 'failed', step: 'install-usque', error: 'download failed' },
      options(root),
    )
    expect(item(failed, 'tunnel')).toEqual({
      id: 'tunnel',
      ok: false,
      label: 'WARP tunnel',
      detail: 'failed — install-usque',
      hint: 'download failed',
      fix: 'setup',
    })

    const ready = readinessFromSnapshot(warpReady(), options(root))
    expect(item(ready, 'tunnel')).toEqual({
      id: 'tunnel',
      ok: true,
      label: 'WARP tunnel',
      detail: 'Ready',
    })
    expect(ready.ready).toBe(true)

    const tor = readinessFromSnapshot(torReady(), options(root))
    expect(item(tor, 'tunnel')).toEqual({
      id: 'tunnel',
      ok: true,
      label: 'Tor tunnel',
      detail: 'Ready',
    })
  })

  it('requires both an exit IP and a verification timestamp', () => {
    const root = tempDir()
    const binDir = tempDir()
    restores.push(setEnv('DSH_ZEN_USQUE_BIN', existingFile(binDir, 'usque')))
    restores.push(setEnv('DSH_ZEN_TOR_BIN', existingFile(binDir, 'tor')))

    const unverified = readinessFromSnapshot(warpReady({ exitIp: undefined }), options(root))
    expect(item(unverified, 'verified')).toEqual({
      id: 'verified',
      ok: false,
      label: 'Exit verified',
      detail: 'No verified exit IP yet',
      hint: 'Run a connection test.',
      fix: 'test',
    })
    expect(unverified.ready).toBe(false)

    const noTimestamp = readinessFromSnapshot(
      torReady({ verifiedAt: undefined }),
      options(root),
    )
    expect(item(noTimestamp, 'verified')?.ok).toBe(false)

    const warpVerified = readinessFromSnapshot(warpReady(), options(root))
    expect(item(warpVerified, 'verified')).toEqual({
      id: 'verified',
      ok: true,
      label: 'Exit verified',
      detail: '198.51.100.20 · WARP on',
    })

    const torVerified = readinessFromSnapshot(torReady(), options(root))
    expect(item(torVerified, 'verified')).toEqual({
      id: 'verified',
      ok: true,
      label: 'Exit verified',
      detail: '203.0.113.30 · Tor circuit',
    })
  })

  it('formats auto-rotate settings and retry-after-rotation suffix', () => {
    const root = tempDir()
    const off = readinessFromSnapshot(
      { mode: 'direct', phase: 'off' },
      options(root, { autoRotate: false }),
    )
    expect(item(off, 'autoRotate')).toBeUndefined()

    const warp = readinessFromSnapshot(
      warpReady(),
      options(root, { autoRotate: false }),
    )
    expect(item(warp, 'autoRotate')).toEqual({
      id: 'autoRotate',
      ok: true,
      label: 'Auto-rotate',
      detail: 'Off',
    })

    const withRetry = readinessFromSnapshot(
      warpReady(),
      options(root, { autoRotate: true, maxRotationsPerHour: 12, autoContinue: true }),
    )
    expect(item(withRetry, 'autoRotate')?.detail).toBe('On · 12/hour cap · retries once after rotation')

    const withoutRetry = readinessFromSnapshot(
      torReady(),
      options(root, { autoRotate: true, maxRotationsPerHour: 12, autoContinue: false }),
    )
    expect(item(withoutRetry, 'autoRotate')?.detail).toBe('On · 12/hour cap')
  })
})

describe('previewEgressRoute', () => {
  it('rejects invalid URLs and unsupported protocols with mode readiness', () => {
    const invalid = previewEgressRoute('not a url', warpReady())
    expect(invalid).toEqual({
      ok: false,
      url: 'not a url',
      mode: 'warp',
      ready: true,
      error: 'Enter a valid http(s) URL.',
    })

    const ftp = previewEgressRoute('ftp://example.com/file', { mode: 'warp', phase: 'starting' })
    expect(ftp).toEqual({
      ok: false,
      url: 'ftp://example.com/file',
      host: 'example.com',
      mode: 'warp',
      ready: false,
      error: 'Only http and https URLs can be previewed.',
    })
  })

  it('previews Direct mode and preserves host/route details', () => {
    const preview = previewEgressRoute('https://opencode.ai/zen/v1?x=1', { mode: 'direct', phase: 'off' })
    expect(preview).toEqual({
      ok: true,
      url: 'https://opencode.ai/zen/v1?x=1',
      host: 'opencode.ai',
      mode: 'direct',
      route: 'direct',
      reason: 'selected',
      needsTunnel: false,
      transport: 'Direct connection',
      ready: true,
    })
  })

  it('keeps loopback and private hosts direct in tunnel modes', () => {
    for (const [target, reason] of [
      ['http://127.0.0.1:8080/', 'loopback'],
      ['http://localhost:8080/', 'loopback'],
      ['http://192.168.1.5/', 'private'],
      ['http://printer.local/', 'private'],
    ] as const) {
      const preview = previewEgressRoute(target, warpReady())
      expect(preview, target).toMatchObject({
        ok: true,
        mode: 'warp',
        route: 'direct',
        reason,
        needsTunnel: false,
        transport: 'Direct connection',
        ready: true,
      })
      expect(preview.error).toBeUndefined()
    }
  })

  it('previews WARP proxy transport, redacting endpoint credentials', () => {
    const snapshot = warpReady({
      warp: { httpUrl: 'http://user:secret@127.0.0.1:41000' },
    })
    const preview = previewEgressRoute('https://example.com/v1', snapshot)
    expect(preview).toEqual({
      ok: true,
      url: 'https://example.com/v1',
      host: 'example.com',
      mode: 'warp',
      route: 'warp',
      reason: 'selected',
      needsTunnel: true,
      transport: 'WARP proxy http://***:***@127.0.0.1:41000/',
      ready: true,
    })
    expect(JSON.stringify(preview)).not.toContain('secret')
    expect(JSON.stringify(preview)).not.toContain('user:')
  })

  it('rejects plain HTTP URLs when WARP is the selected route', () => {
    const preview = previewEgressRoute('http://example.com/plain', warpReady())
    expect(preview).toEqual({
      ok: false,
      url: 'http://example.com/plain',
      host: 'example.com',
      mode: 'warp',
      route: 'warp',
      reason: 'selected',
      needsTunnel: true,
      ready: true,
      error: 'Plain HTTP URLs cannot use WARP; the WARP proxy only carries HTTPS CONNECT.',
    })
  })

  it('previews Tor only for opencode hosts and leaves other hosts direct', () => {
    const tor = previewEgressRoute('https://api.opencode.ai/zen/v1', torReady())
    expect(tor).toEqual({
      ok: true,
      url: 'https://api.opencode.ai/zen/v1',
      host: 'api.opencode.ai',
      mode: 'tor',
      route: 'tor',
      reason: 'tor-host',
      needsTunnel: true,
      transport: 'Tor SOCKS5 + HTTP bridge http://127.0.0.1:42000/',
      ready: true,
    })
    expect(previewEgressRoute('https://example.com/', torReady())).toEqual({
      ok: true,
      url: 'https://example.com/',
      host: 'example.com',
      mode: 'tor',
      route: 'direct',
      reason: 'not-tor-host',
      needsTunnel: false,
      transport: 'Direct connection',
      ready: true,
    })
    const plain = previewEgressRoute('http://opencode.ai/zen', torReady())
    expect(plain.ok).toBe(true)
    expect(plain.route).toBe('tor')
    expect(plain.transport).toContain('Tor SOCKS5 + HTTP bridge')
  })

  it('redacts Tor endpoint credentials', () => {
    const preview = previewEgressRoute(
      'https://opencode.ai/zen/v1',
      torReady({ tor: { httpUrl: 'http://alice:token@127.0.0.1:42000', socksUrl: 'socks5://127.0.0.1:42001' } }),
    )
    expect(preview.transport).toBe('Tor SOCKS5 + HTTP bridge http://***:***@127.0.0.1:42000/')
    expect(preview.transport).not.toContain('alice')
    expect(preview.transport).not.toContain('token')
  })

  it('reports not-ready WARP and Tor snapshots with actionable errors', () => {
    const warpStarting = previewEgressRoute(
      'https://example.com/',
      { mode: 'warp', phase: 'starting', step: 'start' },
    )
    expect(warpStarting).toEqual({
      ok: false,
      url: 'https://example.com/',
      host: 'example.com',
      mode: 'warp',
      route: 'warp',
      reason: 'not-ready',
      needsTunnel: true,
      ready: false,
      error: 'WARP is not ready: start. Open Network settings or switch to Direct.',
    })
    expect(warpStarting.transport).toBeUndefined()

    const torFailed = previewEgressRoute(
      'https://opencode.ai/',
      { mode: 'tor', phase: 'failed', step: 'bootstrap', error: 'timed out' },
    )
    expect(torFailed).toEqual({
      ok: false,
      url: 'https://opencode.ai/',
      host: 'opencode.ai',
      mode: 'tor',
      route: 'tor',
      reason: 'not-ready',
      needsTunnel: true,
      ready: false,
      error: 'Tor is not ready: bootstrap: timed out. Open Network settings or switch to Direct.',
    })

    // Plain HTTP WARP surfaces the transport restriction even while not ready.
    const plainNotReady = previewEgressRoute(
      'http://example.com/',
      { mode: 'warp', phase: 'failed', step: 'start' },
    )
    expect(plainNotReady.ok).toBe(false)
    expect(plainNotReady.error).toBe(
      'Plain HTTP URLs cannot use WARP; the WARP proxy only carries HTTPS CONNECT.',
    )
  })

  it('reports missing proxy endpoints on otherwise-ready snapshots', () => {
    const warp = previewEgressRoute('https://example.com/', { mode: 'warp', phase: 'ready' })
    expect(warp).toEqual({
      ok: false,
      url: 'https://example.com/',
      host: 'example.com',
      mode: 'warp',
      route: 'warp',
      reason: 'selected',
      needsTunnel: true,
      ready: true,
      error: 'WARP is not ready: WARP proxy endpoint is missing. Open Network settings or switch to Direct.',
    })

    const tor = previewEgressRoute('https://opencode.ai/', {
      mode: 'tor',
      phase: 'ready',
      tor: { httpUrl: undefined, socksUrl: 'socks5://127.0.0.1:1' } as never,
    })
    expect(tor.ok).toBe(false)
    expect(tor.error).toBe(
      'Tor is not ready: Tor HTTP bridge endpoint is missing. Open Network settings or switch to Direct.',
    )
  })

  it('accepts a URL-like snapshot with active phase as ready', () => {
    const preview = previewEgressRoute('https://example.com/', warpReady({ phase: 'active' }))
    expect(preview.ready).toBe(true)
    expect(preview.ok).toBe(true)
  })
})
