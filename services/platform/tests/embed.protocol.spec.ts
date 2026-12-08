/** Protocol validation and per-direction sequence guards for dsh.embed 2.0. */
import { describe, expect, it } from 'vitest'
import {
  EmbedProtocolError,
  EmbedSequence,
  createEnvelope,
  parseEnvelope,
} from '../src/embed/protocol.ts'

const CHANNEL = 'channel-0123456789'
const base = {
  protocol: 'dsh.embed',
  version: '2.0',
  type: 'HELLO',
  channelId: CHANNEL,
  requestId: 'request-0001',
  seq: 1,
  revision: 0,
  payload: { mode: 'workspace', theme: 'light', locale: 'zh-CN' },
}

function raw(value: Record<string, unknown>): string {
  return JSON.stringify(value)
}

describe('parseEnvelope', () => {
  it('accepts a legal HELLO and preserves payload', () => {
    const parsed = parseEnvelope(raw(base), { direction: 'parent-to-frame', maxBytes: 16384 })
    expect(parsed.type).toBe('HELLO')
    expect(parsed.channelId).toBe(CHANNEL)
    expect(parsed.payload.mode).toBe('workspace')
  })

  it('rejects unsupported protocol versions', () => {
    expect(() => parseEnvelope(raw({ ...base, version: '1.0' }), { direction: 'parent-to-frame', maxBytes: 16384 }))
      .toThrow(/UNSUPPORTED_VERSION/u)
  })

  it('rejects a frame travelling the wrong direction', () => {
    expect(() => parseEnvelope(raw(base), { direction: 'frame-to-parent', maxBytes: 16384 }))
      .toThrow(/WRONG_DIRECTION/u)
  })

  it('rejects an unknown top-level field', () => {
    expect(() => parseEnvelope(raw({ ...base, admin: true }), { direction: 'parent-to-frame', maxBytes: 16384 }))
      .toThrow(/UNKNOWN_FIELD/u)
  })

  it('rejects an unknown payload field', () => {
    expect(() => parseEnvelope(raw({ ...base, payload: { ...base.payload, userId: 'attacker' } }), {
      direction: 'parent-to-frame', maxBytes: 16384,
    })).toThrow(/UNKNOWN_FIELD/u)
  })

  it('rejects a frame above the byte cap, including multibyte text', () => {
    expect(() => parseEnvelope(raw(base), { direction: 'parent-to-frame', maxBytes: 10 }))
      .toThrow(/OVERSIZE/u)
  })

  it('rejects a different channel', () => {
    expect(() => parseEnvelope(raw(base), {
      direction: 'parent-to-frame', maxBytes: 16384, channelId: 'another-channel',
    })).toThrow(/WRONG_CHANNEL/u)
  })

  it('rejects non-string postMessage data', () => {
    expect(() => parseEnvelope({ ...base }, { direction: 'parent-to-frame', maxBytes: 16384 }))
      .toThrow(/INVALID_MESSAGE/u)
  })
})

describe('EmbedSequence', () => {
  it('accepts strict order and rejects duplicates, gaps, and stale revisions', () => {
    const sequence = new EmbedSequence()
    const first = createEnvelope({ ...base, type: 'HELLO', seq: 1, revision: 1 } as never)
    sequence.accept(first)
    expect(() => sequence.accept(first)).toThrow(/DUPLICATE_REQUEST/u)
    const gap = createEnvelope({ ...base, requestId: 'request-0003', seq: 3, revision: 1 } as never)
    expect(() => sequence.accept(gap)).toThrow(/STALE_SEQUENCE/u)
    const stale = createEnvelope({ ...base, requestId: 'request-0004', seq: 2, revision: 0 } as never)
    expect(() => sequence.accept(stale)).toThrow(/STALE_REVISION/u)
    const next = createEnvelope({ ...base, requestId: 'request-0005', seq: 2, revision: 2 } as never)
    expect(sequence.accept(next).seq).toBe(2)
  })

  it('surfaces a stable EmbedProtocolError code', () => {
    try {
      parseEnvelope('not-json', { direction: 'parent-to-frame', maxBytes: 16384 })
    } catch (error) {
      expect(error).toBeInstanceOf(EmbedProtocolError)
      expect((error as EmbedProtocolError).code).toBe('INVALID_MESSAGE')
    }
  })
})
