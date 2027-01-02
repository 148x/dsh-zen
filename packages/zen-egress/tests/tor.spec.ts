import { PassThrough, type Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { TorHttpBridge, sessionCircuitUser } from '../src/tor.ts'

describe('Tor per-session circuit identity', () => {
  it('derives stable normalized circuit users per session and epoch', () => {
    const first = sessionCircuitUser('session/a one', 0)
    const second = sessionCircuitUser('sessionaone', 0)
    const other = sessionCircuitUser('session-b', 0)
    const nextEpoch = sessionCircuitUser('session/a one', 1)
    expect(first).toBeDefined()
    expect(first).toBe(second)
    expect(first).toMatch(/^zs0[0-9a-f]{20}$/)
    expect(first).not.toBe(other)
    expect(nextEpoch).not.toBe(first)
    expect(sessionCircuitUser(undefined)).toBeUndefined()
    expect(sessionCircuitUser('///')).toBeUndefined()
  })
})

describe('TorHttpBridge rotation epochs', () => {
  it('advances only the targeted session epoch and drops only its streams', () => {
    const bridge = new TorHttpBridge(1)
    const internals = bridge as unknown as {
      epochFor(tag?: string): number
      trackStream(socket: Duplex, tag: string | undefined): void
    }
    expect(internals.epochFor('a')).toBe(0)
    expect(bridge.prepareSessionRotation('a')).toBe(true)
    expect(bridge.prepareSessionRotation('///')).toBe(false)
    expect(internals.epochFor('a')).toBe(1)
    expect(internals.epochFor('b')).toBe(0)
    expect(internals.epochFor(undefined)).toBe(0)

    const aStream = new PassThrough()
    const bStream = new PassThrough()
    const defaultStream = new PassThrough()
    internals.trackStream(aStream, 'a')
    internals.trackStream(bStream, 'b')
    internals.trackStream(defaultStream, undefined)

    bridge.prepareSessionRotation('a')
    expect(internals.epochFor('a')).toBe(2)
    expect(internals.epochFor('b')).toBe(0)
    expect(aStream.destroyed).toBe(true)
    expect(bStream.destroyed).toBe(false)
    expect(defaultStream.destroyed).toBe(false)

    bridge.prepareGlobalRotation('zen42')
    expect(internals.epochFor(undefined)).toBe(1)
    expect(internals.epochFor('a')).toBe(3)
    expect(internals.epochFor('b')).toBe(1)
    expect(bStream.destroyed).toBe(true)
    expect(defaultStream.destroyed).toBe(true)
  })

  it('drops all remaining default and session streams on close', async () => {
    const bridge = new TorHttpBridge(1)
    const internals = bridge as unknown as {
      trackStream(socket: Duplex, tag: string | undefined): void
    }
    const stream = new PassThrough()
    internals.trackStream(stream, 'session-a')
    await bridge.close()
    expect(stream.destroyed).toBe(true)
  })
})
