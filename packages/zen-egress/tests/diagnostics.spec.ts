import { describe, expect, it } from 'vitest'
import {
  buildDiagnosticsJson,
  buildDiagnosticsReport,
  redactSnapshot,
  type DiagnosticsInput,
} from '../src/diagnostics.ts'
import type { EgressReadiness } from '../src/readiness.ts'
import type {
  BurnedIpEntry,
  EgressSnapshot,
  IpUsageEntry,
  RequestLogEntry,
  RotationHistoryEntry,
} from '../src/types.ts'

const SECRET_ERROR = 'Bearer secret-token-value sk-abcdefgh123456 api_key=topsecret https://alice:pw@proxy.example/x'

function readiness(overrides: Partial<EgressReadiness> = {}): EgressReadiness {
  return {
    ready: false,
    mode: 'warp',
    items: [],
    ...overrides,
  }
}

function fullSnapshot(): EgressSnapshot {
  return {
    mode: 'warp',
    phase: 'failed',
    step: 'start https://step-user:step-pass@proxy.example/step',
    error: SECRET_ERROR,
    retryable: true,
    exitIp: '198.51.100.8',
    verifiedAt: 1_700_000_000_000,
    activeAt: 1_699_999_990_000,
    rotatedAt: 1_699_999_980_000,
    warp: {
      httpUrl: 'http://alice:hunter2@127.0.0.1:41000',
      socksUrl: 'socks5://bob:s3cret@127.0.0.1:41001',
      healthPort: 41002,
      exitIp: '198.51.100.8',
    },
    tor: {
      httpUrl: 'http://carol:torpass@127.0.0.1:42000',
      socksUrl: 'socks5://dave:torsecret@127.0.0.1:42001',
      httpPort: 42000,
      controlPort: 42002,
      exitIp: '203.0.113.9',
    },
  }
}

function rotation(index: number, overrides: Partial<RotationHistoryEntry> = {}): RotationHistoryEntry {
  return {
    at: 1_700_000_000_000 - index * 1_000,
    mode: 'warp',
    status: 'failed',
    ipBefore: '198.51.100.1',
    ipAfter: null,
    step: `step-${index}`,
    error: `rotation failed Bearer token-${index} sk-abcdefgh123${index}`,
    retryAfterMs: 5_000 + index,
    ...overrides,
  }
}

function burned(index: number): BurnedIpEntry {
  return {
    ip: `198.51.${Math.floor(index / 250)}.${(index % 250) + 1}`,
    at: 1_700_000_000_000 - index,
    reason: `reason-${index} Bearer burn-secret-${index}`,
    mode: 'warp',
  }
}

function usage(index: number): IpUsageEntry {
  return {
    ip: `203.0.113.${(index % 250) + 1}`,
    requests: index + 1,
    tokens: (index + 1) * 10,
    firstAt: 1_700_000_000_000 - index * 1_000,
    lastAt: 1_700_000_000_000 - index * 500,
  }
}

function requestLogEntry(index: number): RequestLogEntry {
  return {
    at: 1_700_000_000_000 + index,
    host: `host-${index}.example`,
    route: 'warp',
    reason: 'selected',
    status: 200,
    durationMs: index,
  }
}

describe('redactSnapshot', () => {
  it('preserves minimal snapshots and omits optional fields that were absent', () => {
    const snapshot: EgressSnapshot = { mode: 'direct', phase: 'off' }
    expect(redactSnapshot(snapshot)).toEqual(snapshot)
    expect(redactSnapshot(snapshot)).not.toBe(snapshot)
  })

  it('sanitizes error, step, and both proxy endpoint credential forms', () => {
    const original = fullSnapshot()
    const redacted = redactSnapshot(original)

    expect(redacted.error).toBe('Bearer *** *** api_key=*** https://***@proxy.example/x')
    expect(redacted.error).not.toContain('secret-token-value')
    expect(redacted.error).not.toContain('sk-abcdefgh123456')
    expect(redacted.error).not.toContain('topsecret')
    expect(redacted.error).not.toContain('alice:pw')

    expect(redacted.step).toBe('start https://***@proxy.example/step')
    expect(redacted.warp).toEqual({
      httpUrl: 'http://***:***@127.0.0.1:41000/',
      socksUrl: 'socks5://***:***@127.0.0.1:41001',
      healthPort: 41002,
      exitIp: '198.51.100.8',
    })
    expect(redacted.tor).toEqual({
      httpUrl: 'http://***:***@127.0.0.1:42000/',
      socksUrl: 'socks5://***:***@127.0.0.1:42001',
      httpPort: 42000,
      controlPort: 42002,
      exitIp: '203.0.113.9',
    })

    // Original snapshot is never mutated.
    expect(original.error).toBe(SECRET_ERROR)
    expect(original.warp?.httpUrl).toBe('http://alice:hunter2@127.0.0.1:41000')
    expect(original.tor?.httpUrl).toBe('http://carol:torpass@127.0.0.1:42000')
  })

  it('keeps only the first 100 request log and usage entries', () => {
    const snapshot: EgressSnapshot = {
      mode: 'warp',
      phase: 'ready',
      requestLog: Array.from({ length: 150 }, (_, index) => requestLogEntry(index)),
      ipUsage: Array.from({ length: 150 }, (_, index) => usage(index)),
    }
    const redacted = redactSnapshot(snapshot)
    expect(redacted.requestLog).toHaveLength(100)
    expect(redacted.requestLog?.[0]?.host).toBe('host-0.example')
    expect(redacted.requestLog?.[99]?.host).toBe('host-99.example')
    expect(redacted.ipUsage).toHaveLength(100)
    expect(redacted.ipUsage?.[0]?.ip).toBe('203.0.113.1')
    expect(redacted.ipUsage?.[99]?.ip).toBe('203.0.113.100')
    expect(snapshot.requestLog).toHaveLength(150)
    expect(snapshot.ipUsage).toHaveLength(150)
  })

  it('leaves a snapshot without logs untouched for optional log fields', () => {
    const redacted = redactSnapshot({ mode: 'tor', phase: 'starting' })
    expect(redacted.requestLog).toBeUndefined()
    expect(redacted.ipUsage).toBeUndefined()
  })
})

describe('buildDiagnosticsJson', () => {
  it('renders a minimal structured report with defaults and omitted optional fields', () => {
    const input: DiagnosticsInput = {
      snapshot: { mode: 'direct', phase: 'off' },
      readiness: readiness({ mode: 'direct', ready: true, items: [] }),
      generatedAt: 1_700_000_000_000,
    }
    const text = buildDiagnosticsJson(input)
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(parsed).toEqual({
      generatedAt: 1_700_000_000_000,
      mode: 'direct',
      phase: 'off',
      exitIp: null,
      verifiedAt: null,
      activeAt: null,
      rotatedAt: null,
      readiness: { ready: true, mode: 'direct', items: [] },
      endpoints: {},
      rotations: [],
      burnedIps: [],
      usage: [],
    })
    expect(text).not.toContain('appVersion')
    expect(text).not.toContain('versions')
    expect(text).not.toContain('"step"')
    expect(text).not.toContain('"error"')
  })

  it('defaults generatedAt to the current time and includes app/version data', () => {
    const before = Date.now()
    const parsed = JSON.parse(buildDiagnosticsJson({
      snapshot: { mode: 'direct', phase: 'off' },
      readiness: readiness({ mode: 'direct', ready: true }),
      appVersion: '1.2.3',
      versions: { node: 'v24.0.0', 'dsh-zen-egress': '0.1.0' },
    })) as Record<string, unknown>
    const after = Date.now()
    expect(parsed.generatedAt).toBeGreaterThanOrEqual(before)
    expect(parsed.generatedAt).toBeLessThanOrEqual(after)
    expect(parsed.appVersion).toBe('1.2.3')
    expect(parsed.versions).toEqual({ node: 'v24.0.0', 'dsh-zen-egress': '0.1.0' })
  })

  it('redacts snapshot secrets and endpoints, and bounds history/usage slices', () => {
    const snapshot = fullSnapshot()
    const rotations = Array.from({ length: 25 }, (_, index) => rotation(index))
    const burnedIps = Array.from({ length: 60 }, (_, index) => burned(index))
    const usageList = Array.from({ length: 60 }, (_, index) => usage(index))
    const items = [
      { id: 'mode' as const, ok: true, label: 'Mode selected', detail: 'WARP' },
      { id: 'tunnel' as const, ok: false, label: 'WARP tunnel', detail: 'failed', hint: 'Check settings', fix: 'setup' as const },
    ]
    const input: DiagnosticsInput = {
      snapshot,
      readiness: readiness({ mode: 'warp', ready: false, items }),
      rotations,
      burnedIps,
      usage: usageList,
      generatedAt: 1_700_000_000_123,
      appVersion: '0.1.0',
      versions: { 'warp-protocol': 'masque' },
    }

    const text = buildDiagnosticsJson(input)
    const parsed = JSON.parse(text) as {
      mode: string
      phase: string
      step?: string
      error?: string
      readiness: { items: unknown[] }
      endpoints: Record<string, unknown>
      rotations: Array<Record<string, unknown>>
      burnedIps: Array<Record<string, unknown>>
      usage: Array<Record<string, unknown>>
    }

    expect(parsed.mode).toBe('warp')
    expect(parsed.phase).toBe('failed')
    expect(parsed.error).toBe('Bearer *** *** api_key=*** https://***@proxy.example/x')
    expect(parsed.step).toBe('start https://***@proxy.example/step')
    expect(parsed.endpoints).toEqual({
      warp: {
        httpUrl: 'http://***:***@127.0.0.1:41000/',
        socksUrl: 'socks5://***:***@127.0.0.1:41001',
        healthPort: 41002,
        exitIp: '198.51.100.8',
      },
      tor: {
        httpUrl: 'http://***:***@127.0.0.1:42000/',
        socksUrl: 'socks5://***:***@127.0.0.1:42001',
        httpPort: 42000,
        controlPort: 42002,
        exitIp: '203.0.113.9',
      },
    })
    expect(parsed.rotations).toHaveLength(20)
    expect(parsed.rotations[0]).toMatchObject({
      at: 1_700_000_000_000,
      mode: 'warp',
      status: 'failed',
      ipBefore: '198.51.100.1',
      ipAfter: null,
      step: 'step-0',
      error: 'rotation failed Bearer *** ***',
      retryAfterMs: 5_000,
    })
    expect(parsed.rotations[19]?.step).toBe('step-19')
    expect(parsed.rotations.some(entry => entry.step === 'step-20')).toBe(false)
    expect(parsed.burnedIps).toHaveLength(50)
    expect(parsed.burnedIps[0]).toMatchObject({
      ip: '198.51.0.1', at: 1_700_000_000_000, reason: 'reason-0 Bearer ***', mode: 'warp',
    })
    expect(parsed.usage).toHaveLength(50)
    expect(parsed.usage[0]).toEqual({
      ip: '203.0.113.1', requests: 1, tokens: 10,
      firstAt: 1_700_000_000_000, lastAt: 1_700_000_000_000,
    })

    expect(parsed.readiness.items).toEqual(items)
    for (const secret of [
      'secret-token-value', 'sk-abcdefgh123456', 'topsecret', 'alice:pw', 'hunter2',
      's3cret', 'torpass', 'torsecret', 'token-0', 'burn-secret-0', 'step-pass',
    ]) {
      expect(text).not.toContain(secret)
    }

    // Inputs are not mutated by slicing or redaction.
    expect(snapshot.error).toBe(SECRET_ERROR)
    expect(rotations).toHaveLength(25)
    expect(burnedIps).toHaveLength(60)
    expect(usageList).toHaveLength(60)
    expect(parsed.generatedAt).toBe(1_700_000_000_123)
    expect((parsed as Record<string, unknown>).appVersion).toBe('0.1.0')
  })

  it('omits optional rotation fields when absent', () => {
    const parsed = JSON.parse(buildDiagnosticsJson({
      snapshot: { mode: 'tor', phase: 'ready' },
      readiness: readiness({ mode: 'tor' }),
      rotations: [{ at: 5, mode: 'tor', status: 'rotated', ipBefore: '1.1.1.1', ipAfter: '2.2.2.2' }],
    })) as { rotations: Array<Record<string, unknown>> }
    expect(parsed.rotations[0]).toEqual({
      at: 5,
      mode: 'tor',
      status: 'rotated',
      ipBefore: '1.1.1.1',
      ipAfter: '2.2.2.2',
    })
  })
})

describe('buildDiagnosticsReport', () => {
  it('renders an empty report with never/unverified values and none sections', () => {
    const report = buildDiagnosticsReport({
      snapshot: { mode: 'direct', phase: 'off' },
      readiness: readiness({ mode: 'direct', ready: true, items: [] }),
      generatedAt: Date.UTC(2027, 0, 1, 12, 0, 0),
    })
    expect(report).toBe([
      'dsh-zen diagnostics',
      'generated: 2027-01-01T12:00:00.000Z',
      'mode: direct',
      'phase: off',
      'exit IP: unverified',
      'verified at: never',
      '',
      'Readiness:',
      '',
      'Rotations (0):',
      '- none',
      '',
      'Burned identities (0):',
      '- none',
      '',
      'Per-IP usage (0):',
      '- none',
      '',
    ].join('\n'))
    expect(report.endsWith('\n')).toBe(true)
    expect(report).not.toContain('WARP endpoint:')
    expect(report).not.toContain('Tor SOCKS:')
  })

  it('renders readiness hints, versions, endpoints, histories, and sanitized text', () => {
    const snapshot = fullSnapshot()
    const readinessItems: EgressReadiness['items'] = [
      { id: 'mode', ok: true, label: 'Mode selected', detail: 'WARP' },
      {
        id: 'tunnel',
        ok: false,
        label: 'WARP tunnel',
        detail: 'failed — Bearer detail-secret',
        hint: 'Check https://user:pass@proxy.example/hint',
        fix: 'setup',
      },
    ]
    const rotations = Array.from({ length: 22 }, (_, index) => rotation(index))
    const burnedIps = Array.from({ length: 55 }, (_, index) => burned(index))
    const usageList = Array.from({ length: 55 }, (_, index) => usage(index))
    const report = buildDiagnosticsReport({
      snapshot,
      readiness: readiness({ mode: 'warp', ready: false, items: readinessItems }),
      rotations,
      burnedIps,
      usage: usageList,
      generatedAt: 1_700_000_000_123,
      appVersion: '0.1.0',
      versions: { node: 'v24.1.0', 'warp-protocol': 'masque' },
    })

    expect(report).toContain('dsh-zen diagnostics\n')
    expect(report).toContain('generated: 2023-11-14T22:13:20.123Z\n')
    expect(report).toContain('app: dsh-zen 0.1.0\n')
    expect(report).toContain('version node: v24.1.0\n')
    expect(report).toContain('version warp-protocol: masque\n')
    expect(report).toContain('mode: warp\nphase: failed\n')
    expect(report).toContain('step: start https://***@proxy.example/step\n')
    expect(report).toContain('error: Bearer *** *** api_key=*** https://***@proxy.example/x\n')
    expect(report).toContain('exit IP: 198.51.100.8\n')
    expect(report).toContain('verified at: 2023-11-14T22:13:20.000Z\n')
    expect(report).toContain('last rotation: 2023-11-14T22:13:00.000Z\n')
    expect(report).toContain('- [ok] mode: Mode selected — WARP\n')
    expect(report).toContain('- [missing] tunnel: WARP tunnel — failed — Bearer ***\n')
    expect(report).toContain('  hint: Check https://***@proxy.example/hint\n')
    expect(report).toContain('WARP endpoint: http://***:***@127.0.0.1:41000/\n')
    expect(report).toContain('Tor SOCKS: socks5://***:***@127.0.0.1:42001\n')
    expect(report).toContain('Tor HTTP bridge: http://***:***@127.0.0.1:42000/\n')
    expect(report).toContain('Rotations (20):\n')
    expect(report).toContain('- 2023-11-14T22:13:20.000Z warp failed 198.51.100.1 -> ? step=step-0 error=rotation failed Bearer *** ***\n')
    expect(report).not.toContain('step-20')
    expect(report).toContain('Burned identities (50):\n')
    expect(report).toContain('- 198.51.0.1 since 2023-11-14T22:13:20.000Z (reason-0 Bearer ***)\n')
    expect(report).not.toContain('reason-50')
    expect(report).toContain('Per-IP usage (50):\n')
    expect(report).toContain('- 203.0.113.1: requests=1 tokens=10 last=2023-11-14T22:13:20.000Z\n')
    expect(report).not.toContain('203.0.113.51:')

    for (const secret of [
      'secret-token-value', 'sk-abcdefgh123456', 'topsecret', 'alice:pw', 'hunter2',
      's3cret', 'carol', 'torpass', 'dave', 'torsecret', 'token-0', 'burn-secret-0',
      'step-user', 'step-pass', 'detail-secret', 'user:pass',
    ]) {
      expect(report).not.toContain(secret)
    }
  })

  it('renders only WARP or Tor endpoint lines when one endpoint exists', () => {
    const warpReport = buildDiagnosticsReport({
      snapshot: {
        mode: 'warp',
        phase: 'ready',
        warp: { httpUrl: 'http://localhost:41000' },
      },
      readiness: readiness(),
      generatedAt: 0,
    })
    expect(warpReport).toContain('WARP endpoint: http://localhost:41000/\n')
    expect(warpReport).not.toContain('Tor SOCKS:')
    expect(warpReport).not.toContain('Tor HTTP bridge:')

    const torReport = buildDiagnosticsReport({
      snapshot: {
        mode: 'tor',
        phase: 'ready',
        tor: { httpUrl: 'http://127.0.0.1:42000', socksUrl: 'socks5://127.0.0.1:42001' },
      },
      readiness: readiness({ mode: 'tor' }),
      generatedAt: 0,
    })
    expect(torReport).toContain('Tor SOCKS: socks5://127.0.0.1:42001\n')
    expect(torReport).toContain('Tor HTTP bridge: http://127.0.0.1:42000/\n')
    expect(torReport).not.toContain('WARP endpoint:')
  })

  it('renders rotation error separators and missing fields cleanly', () => {
    const report = buildDiagnosticsReport({
      snapshot: { mode: 'tor', phase: 'ready' },
      readiness: readiness({ mode: 'tor' }),
      generatedAt: 0,
      rotations: [
        { at: 0, mode: 'tor', status: 'rotated', ipBefore: null, ipAfter: '203.0.113.5' },
        {
          at: 1_000, mode: 'tor', status: 'failed', ipBefore: '203.0.113.5', ipAfter: null,
          step: 'setconf', error: 'denied', retryAfterMs: 50,
        },
      ],
    })
    expect(report).toContain('- 1970-01-01T00:00:00.000Z tor rotated ? -> 203.0.113.5\n')
    expect(report).toContain('- 1970-01-01T00:00:01.000Z tor failed 203.0.113.5 -> ? step=setconf error=denied\n')
  })
})
