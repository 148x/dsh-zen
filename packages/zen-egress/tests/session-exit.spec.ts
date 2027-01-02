import { describe, expect, it } from 'vitest'
import { LatestTorSessionTracker } from '../src/session-exit.ts'

describe('LatestTorSessionTracker', () => {
  it('tracks only normalized session tags from Tor requests', () => {
    const tracker = new LatestTorSessionTracker()
    expect(tracker.current()).toBeUndefined()
    expect(tracker.noteRequest('warp', 'session-warp')).toBeUndefined()
    expect(tracker.noteRequest('direct', 'session-direct')).toBeUndefined()
    expect(tracker.noteRequest('tor', undefined)).toBeUndefined()
    expect(tracker.noteRequest('tor', '   ')).toBeUndefined()
    expect(tracker.current()).toBeUndefined()

    expect(tracker.noteRequest('tor', 'session tag/one!')).toBe('sessiontagone')
    expect(tracker.current()).toBe('sessiontagone')

    // Untagged and non-Tor traffic must not replace the latest tagged exit.
    expect(tracker.noteRequest('warp', 'session-warp')).toBe('sessiontagone')
    expect(tracker.noteRequest('tor', undefined)).toBe('sessiontagone')
    expect(tracker.current()).toBe('sessiontagone')
  })

  it('replaces the current tag and clears it explicitly', () => {
    const tracker = new LatestTorSessionTracker()
    const long = 'a'.repeat(80)
    expect(tracker.noteRequest('tor', 'session-1')).toBe('session-1')
    expect(tracker.noteRequest('tor', long)).toBe('a'.repeat(48))
    expect(tracker.current()).toBe('a'.repeat(48))
    tracker.clear()
    expect(tracker.current()).toBeUndefined()
  })
})
