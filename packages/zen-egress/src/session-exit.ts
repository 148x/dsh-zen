/** Track the most recent normalized Tor session tag for exit consistency. */
import { normalizeSessionTag } from './transport.js'
import type { EgressMode } from './types.js'

export class LatestTorSessionTracker {
  private tag: string | undefined

  /** Note a gateway request; only tagged Tor traffic updates the current tag. */
  noteRequest(route: EgressMode, sessionId: string | undefined): string | undefined {
    if (route !== 'tor') return this.tag
    const normalized = normalizeSessionTag(sessionId)
    if (normalized === undefined) return this.tag
    this.tag = normalized
    return this.tag
  }

  current(): string | undefined {
    return this.tag
  }

  clear(): void {
    this.tag = undefined
  }
}
