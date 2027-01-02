import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ZenCredentialError,
  loadOpenCodeCredential,
  resolveOpenCodeDbPath,
  type OpenCodeCredential,
} from '../src/credentials.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-zen-cred-'))
  dirs.push(dir)
  return join(dir, 'opencode.db')
}

function createCredentialTable(dbPath: string, rows: Array<{
  id: string
  integrationId?: string
  active: number
  timeUpdated?: number
  value: string
}>): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`CREATE TABLE credential (
      id TEXT PRIMARY KEY,
      integration_id TEXT NOT NULL,
      active INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      value TEXT NOT NULL
    )`)
    const insert = db.prepare(
      'INSERT INTO credential (id, integration_id, active, time_updated, value) VALUES (?, ?, ?, ?, ?)',
    )
    for (const row of rows) {
      insert.run(row.id, row.integrationId ?? 'opencode', row.active, row.timeUpdated ?? 1, row.value)
    }
  } finally {
    db.close()
  }
}

function oauthValue(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'oauth',
    access: 'access-token',
    expires: 1_800_000_000_000,
    metadata: { orgID: 'org_123', accountID: 'acct_1' },
    ...overrides,
  })
}

describe('OpenCode credential path resolution', () => {
  it('honors the explicit database override and XDG data home', () => {
    expect(resolveOpenCodeDbPath({ DSH_ZEN_OPENCODE_DB: ' /custom/opencode.db ' })).toBe('/custom/opencode.db')
    expect(resolveOpenCodeDbPath({ XDG_DATA_HOME: '/data' }, '/home/user')).toBe('/data/opencode/opencode.db')
    expect(resolveOpenCodeDbPath({}, '/home/user')).toBe('/home/user/.local/share/opencode/opencode.db')
  })
})

describe('loadOpenCodeCredential', () => {
  it('loads the active OpenCode OAuth row read-only', () => {
    const dbPath = tempDb()
    createCredentialTable(dbPath, [
      { id: 'inactive', active: 0, timeUpdated: 10, value: oauthValue({ access: 'old-token' }) },
      { id: 'other', integrationId: 'other', active: 1, timeUpdated: 20, value: oauthValue({ access: 'other-token' }) },
      { id: 'active', active: 1, timeUpdated: 30, value: oauthValue() },
    ])
    const credential = loadOpenCodeCredential({ dbPath, now: 1_700_000_000_000 })
    expect(credential).toEqual<OpenCodeCredential>({
      accessToken: 'access-token',
      orgId: 'org_123',
      credentialId: 'active',
      expiresAt: 1_800_000_000_000,
      accountId: 'acct_1',
    })
  })

  it('chooses the newest active row and tolerates optional account metadata', () => {
    const dbPath = tempDb()
    createCredentialTable(dbPath, [
      { id: 'older', active: 1, timeUpdated: 10, value: oauthValue({ access: 'older-token' }) },
      {
        id: 'newer', active: 1, timeUpdated: 20,
        value: oauthValue({ access: 'newer-token', metadata: { orgID: 'org_new' } }),
      },
    ])
    expect(loadOpenCodeCredential({ dbPath, now: 1_700_000_000_000 })).toEqual({
      accessToken: 'newer-token',
      orgId: 'org_new',
      credentialId: 'newer',
      expiresAt: 1_800_000_000_000,
    })
  })

  it('reports missing, invalid, and expired credentials with stable codes', () => {
    expect(() => loadOpenCodeCredential({ dbPath: join(tempDb(), 'absent.db') }))
      .toThrowError(ZenCredentialError)
    try {
      loadOpenCodeCredential({ dbPath: join(tempDb(), 'absent.db') })
    } catch (error) {
      expect((error as ZenCredentialError).code).toBe('ZEN_AUTH_MISSING')
    }

    const missing = tempDb()
    createCredentialTable(missing, [{ id: 'inactive', active: 0, value: oauthValue() }])
    try {
      loadOpenCodeCredential({ dbPath: missing, now: 1_700_000_000_000 })
    } catch (error) {
      expect((error as ZenCredentialError).code).toBe('ZEN_AUTH_MISSING')
    }

    const invalid = tempDb()
    createCredentialTable(invalid, [{ id: 'active', active: 1, value: '{"type":"api","key":"x"}' }])
    try {
      loadOpenCodeCredential({ dbPath: invalid, now: 1_700_000_000_000 })
    } catch (error) {
      expect((error as ZenCredentialError).code).toBe('ZEN_AUTH_INVALID')
    }

    const noOrg = tempDb()
    createCredentialTable(noOrg, [{ id: 'active', active: 1, value: oauthValue({ metadata: {} }) }])
    try {
      loadOpenCodeCredential({ dbPath: noOrg, now: 1_700_000_000_000 })
    } catch (error) {
      expect((error as ZenCredentialError).code).toBe('ZEN_AUTH_INVALID')
    }

    const expired = tempDb()
    createCredentialTable(expired, [{ id: 'active', active: 1, value: oauthValue({ expires: 1_000 }) }])
    try {
      loadOpenCodeCredential({ dbPath: expired, now: 2_000 })
    } catch (error) {
      expect((error as ZenCredentialError).code).toBe('ZEN_AUTH_EXPIRED')
    }

    const badSchema = tempDb()
    const db = new DatabaseSync(badSchema)
    db.exec('CREATE TABLE unrelated (id TEXT)')
    db.close()
    try {
      loadOpenCodeCredential({ dbPath: badSchema, now: 1_700_000_000_000 })
    } catch (error) {
      expect((error as ZenCredentialError).code).toBe('ZEN_AUTH_INVALID')
    }
  })
})
