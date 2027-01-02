import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ZenCredentialError,
  loadOpenCodeCredential,
  resolveOpenCodeDbPath,
} from '../src/credential.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-zen-egress-cred-'))
  dirs.push(dir)
  return join(dir, 'opencode.db')
}

function createRow(dbPath: string, id: string, active: number, value: string): void {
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
    insert.run(id, 'opencode', active, 1, value)
  } finally {
    db.close()
  }
}

describe('egress credential loader', () => {
  it('resolves the database override and environment data home', () => {
    expect(resolveOpenCodeDbPath({ DSH_ZEN_OPENCODE_DB: '/tmp/test.db' })).toBe('/tmp/test.db')
    expect(resolveOpenCodeDbPath({ XDG_DATA_HOME: '/xdg' }, '/home/u')).toBe('/xdg/opencode/opencode.db')
    expect(resolveOpenCodeDbPath({}, '/home/u')).toBe('/home/u/.local/share/opencode/opencode.db')
  })

  it('reads the active OAuth credential and reports auth errors', () => {
    const dbPath = tempDb()
    createRow(dbPath, 'cred_1', 1, JSON.stringify({
      type: 'oauth',
      access: 'token-1',
      expires: 1_800_000_000_000,
      metadata: { orgID: 'org_1' },
    }))
    expect(loadOpenCodeCredential({ dbPath, now: 1_700_000_000_000 })).toEqual({
      accessToken: 'token-1',
      orgId: 'org_1',
      credentialId: 'cred_1',
      expiresAt: 1_800_000_000_000,
    })
    let missing: unknown
    try {
      loadOpenCodeCredential({ dbPath: join(dbPath, 'missing.db'), now: 1_700_000_000_000 })
    } catch (error) {
      missing = error
    }
    expect(missing).toBeInstanceOf(ZenCredentialError)
    expect((missing as ZenCredentialError).code).toBe('ZEN_AUTH_MISSING')
    let expired: unknown
    try {
      loadOpenCodeCredential({ dbPath, now: 1_900_000_000_000 })
    } catch (error) {
      expired = error
    }
    expect(expired).toBeInstanceOf(ZenCredentialError)
    expect((expired as ZenCredentialError).code).toBe('ZEN_AUTH_EXPIRED')
  })
})
