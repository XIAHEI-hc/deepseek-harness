/** Chat attachment staging by durable reference. */
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { archiveChatFiles, type ChatFileRef } from '../src/chat.ts'

const target = { apiUrl: 'http://platform:8080', capability: 'runtime-token', maxFileBytes: 1024, timeoutMs: 2_000 }
const files: ChatFileRef[] = [
  { attachmentId: brandString<AttachmentId>('att-1'), name: 'notes.txt', bytes: 5 },
  { attachmentId: brandString<AttachmentId>('att-2'), name: 'image.png', bytes: 6 },
]

describe('chat attachment staging', () => {
  it('stages every durable file reference under the message coordinates', async () => {
    const calls: { url: string; body?: ArrayBuffer | null }[] = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: init?.body instanceof ArrayBuffer ? init.body : null })
      return new Response('{}', { status: 201 })
    }) as typeof fetch
    const outcomes = await archiveChatFiles(target, 'ses-1', 6, files, ref => (async function* stream(): AsyncGenerator<Uint8Array> {
      yield Buffer.from(ref.name === 'notes.txt' ? 'hello' : 'images')
    })(), fetchImpl)
    expect(outcomes).toEqual([{ index: 0, ok: true }, { index: 1, ok: true }])
    expect(calls).toHaveLength(2)
    const first = new URL(calls[0]?.url ?? '')
    expect(first.searchParams.get('sessionId')).toBe('ses-1')
    expect(first.searchParams.get('seq')).toBe('6')
    expect(first.searchParams.get('index')).toBe('0')
    expect(first.searchParams.get('name')).toBe('notes.txt')
    expect(first.searchParams.get('mime')).toBe('text/plain')
    expect(new URL(calls[1]?.url ?? '').searchParams.get('mime')).toBe('image/png')
  })

  it('reports one oversized file without stopping the others', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 201 })) as typeof fetch
    const outcomes = await archiveChatFiles(target, 'ses-1', 6, files, ref => (async function* stream(): AsyncGenerator<Uint8Array> {
      yield Buffer.alloc(ref.name === 'notes.txt' ? 2048 : 4, 0x61)
    })(), fetchImpl)
    expect(outcomes[0]?.ok).toBe(false)
    expect(outcomes[1]?.ok).toBe(true)
  })
})
