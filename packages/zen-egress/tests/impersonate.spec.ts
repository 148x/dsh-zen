import { describe, expect, it } from 'vitest'
import { findHeaderSplit, isPreambleBlock, parseHeaderBlock } from '../src/impersonate.ts'

describe('impersonate header parsing', () => {
  it('parses an HTTP/2 status line and headers', () => {
    const parsed = parseHeaderBlock('HTTP/2 200\r\ncontent-type: text/event-stream\r\nx-a: 1\r\n\r\n')
    expect(parsed?.statusCode).toBe(200)
    expect(parsed?.headers['content-type']).toBe('text/event-stream')
  })

  it('marks the proxy CONNECT preamble as a preamble', () => {
    const block = 'HTTP/1.1 200 Connection Established\r\n\r\n'
    const parsed = parseHeaderBlock(block)
    expect(parsed?.statusCode).toBe(200)
    expect(isPreambleBlock(parsed!, block)).toBe(true)
  })

  it('marks interim 1xx blocks as preambles', () => {
    const block = 'HTTP/1.1 100 Continue\r\n\r\n'
    const parsed = parseHeaderBlock(block)
    expect(parsed?.statusCode).toBe(100)
    expect(isPreambleBlock(parsed!, block)).toBe(true)
  })

  it('does not mark a real 200 response as a preamble', () => {
    const block = 'HTTP/2 200\r\ncontent-type: text/event-stream\r\n\r\n'
    const parsed = parseHeaderBlock(block)
    expect(parsed?.statusCode).toBe(200)
    expect(isPreambleBlock(parsed!, block)).toBe(false)
  })

  it('finds CRLF and LF-only header splits', () => {
    expect(findHeaderSplit(Buffer.from('HTTP/2 200\r\na: b\r\n\r\nBODY'))?.bodyStart).toBe(21)
    expect(findHeaderSplit(Buffer.from('HTTP/2 200\na: b\n\nBODY'))?.bodyStart).toBe(17)
    expect(findHeaderSplit(Buffer.from('HTTP/2 200\r\na: b\r\n'))).toBeUndefined()
  })

  it('drops transfer-encoding from parsed headers', () => {
    const parsed = parseHeaderBlock('HTTP/1.1 200\r\ntransfer-encoding: chunked\r\ncontent-type: application/json\r\n\r\n')
    expect(parsed?.headers['transfer-encoding']).toBeUndefined()
    expect(parsed?.headers['content-type']).toBe('application/json')
  })
})
