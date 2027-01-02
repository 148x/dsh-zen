/** Read-only OpenCode OAuth credential lookup for the Zen free gateway. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type ZenCredentialErrorCode = 'ZEN_AUTH_MISSING' | 'ZEN_AUTH_INVALID' | 'ZEN_AUTH_EXPIRED'

export class ZenCredentialError extends Error {
  readonly code: ZenCredentialErrorCode

  constructor(code: ZenCredentialErrorCode, message: string) {
    super(message)
    this.name = 'ZenCredentialError'
    this.code = code
  }
}

export interface OpenCodeCredential {
  readonly accessToken: string
  readonly orgId: string
  readonly credentialId: string
  readonly expiresAt: number
  readonly accountId?: string
}

export interface CredentialLookupOptions {
  /** Override the OpenCode SQLite path. DSH_ZEN_OPENCODE_DB is the env override. */
  readonly dbPath?: string
  readonly now?: number
  readonly env?: NodeJS.ProcessEnv
  readonly home?: string
}

const DEFAULT_OPENCODE_DB = 'opencode.db'

/** Resolve the OpenCode state database path without touching disk. */
export function resolveOpenCodeDbPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const explicit = env.DSH_ZEN_OPENCODE_DB?.trim()
  if (explicit) return explicit
  const dataHome = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share')
  return join(dataHome, 'opencode', DEFAULT_OPENCODE_DB)
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseCredentialValue(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    return recordOf(JSON.parse(raw))
  } catch {
    return undefined
  }
}

/**
 * Load the active OpenCode OAuth credential from the local OpenCode DB.
 * The database is opened read-only; tokens are never logged or written.
 */
export function loadOpenCodeCredential(options: CredentialLookupOptions = {}): OpenCodeCredential {
  const env = options.env ?? process.env
  const dbPath = options.dbPath ?? resolveOpenCodeDbPath(env, options.home)
  const now = options.now ?? Date.now()
  let db: DatabaseSync | undefined
  try {
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
    } catch {
      throw new ZenCredentialError(
        'ZEN_AUTH_MISSING',
        `OpenCode credential database not found or unreadable at ${dbPath}. Sign in with OpenCode first or set DSH_ZEN_OPENCODE_DB.`,
      )
    }
    let row: Record<string, unknown> | undefined
    try {
      const statement = db.prepare(
        `SELECT id, value FROM credential
         WHERE integration_id = 'opencode' AND active = 1
         ORDER BY time_updated DESC LIMIT 1`,
      )
      const candidate = statement.get() as Record<string, unknown> | undefined
      row = candidate
    } catch {
      throw new ZenCredentialError(
        'ZEN_AUTH_INVALID',
        `Could not read the OpenCode credential table in ${dbPath}. Check that the file is a valid OpenCode database.`,
      )
    }
    if (row === undefined) {
      throw new ZenCredentialError(
        'ZEN_AUTH_MISSING',
        'No active OpenCode credential. Run OpenCode sign-in before using OpenCode Zen free models.',
      )
    }
    const parsed = parseCredentialValue(row.value)
    if (parsed === undefined || parsed.type !== 'oauth') {
      throw new ZenCredentialError(
        'ZEN_AUTH_INVALID',
        'Active OpenCode credential is not a valid OAuth credential. Re-authenticate with OpenCode.',
      )
    }
    const accessToken = typeof parsed.access === 'string' ? parsed.access.trim() : ''
    if (accessToken.length === 0) {
      throw new ZenCredentialError(
        'ZEN_AUTH_INVALID',
        'Active OpenCode OAuth credential does not contain an access token. Re-authenticate with OpenCode.',
      )
    }
    const metadata = recordOf(parsed.metadata)
    const orgId = typeof metadata?.orgID === 'string' ? metadata.orgID.trim() : ''
    if (orgId.length === 0) {
      throw new ZenCredentialError(
        'ZEN_AUTH_INVALID',
        'Active OpenCode OAuth credential does not contain an organization id. Re-authenticate with OpenCode.',
      )
    }
    const expiresAt = typeof parsed.expires === 'number' && Number.isFinite(parsed.expires) ? parsed.expires : 0
    if (expiresAt > 0 && expiresAt <= now) {
      throw new ZenCredentialError(
        'ZEN_AUTH_EXPIRED',
        `OpenCode OAuth credential expired at ${new Date(expiresAt).toISOString()}. Re-authenticate with OpenCode.`,
      )
    }
    const accountId = typeof metadata?.accountID === 'string' && metadata.accountID.length > 0
      ? metadata.accountID
      : undefined
    return {
      accessToken,
      orgId,
      credentialId: typeof row.id === 'string' ? row.id : 'unknown',
      expiresAt,
      ...(accountId !== undefined ? { accountId } : {}),
    }
  } finally {
    try { db?.close() } catch { /* ignore close failures */ }
  }
}
