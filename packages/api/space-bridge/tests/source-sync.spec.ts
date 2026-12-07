/** Workspace archive events update the archived-file origin state. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { installSourceArchiveSync } from '../src/source-sync.ts'

const target = { apiUrl: 'http://platform:8080', capability: 'runtime-token', maxFileBytes: 1024, timeoutMs: 2_000 }

describe('source archive sync', () => {
  it('marks the origin deleted after archival and cleared when unarchiving', async () => {
    const calls: { url: string; method: string | undefined }[] = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method })
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const ctx = new Context()
    installSourceArchiveSync(ctx, target, fetchImpl)
    await ctx.parallel('workspace/session-archived', { sessionId: brandString<SessionId>('ses-1') })
    await ctx.parallel('workspace/session-unarchiving', { sessionId: brandString<SessionId>('ses-1') })
    await vi.waitFor(() => { expect(calls).toHaveLength(2) })
    expect(calls[0]?.url).toBe('http://platform:8080/api/space/internal/sessions/ses-1/deleted')
    expect(calls[1]?.url).toBe('http://platform:8080/api/space/internal/sessions/ses-1/restored')
    expect(calls.every(call => call.method === 'POST')).toBe(true)
  })

  it('does not reject archiving when the platform call fails', async () => {
    const ctx = new Context()
    installSourceArchiveSync(ctx, target, (async () => Promise.reject(new Error('offline'))) as typeof fetch)
    await expect(ctx.parallel('workspace/session-archived', { sessionId: brandString<SessionId>('ses-2') })).resolves.toBeUndefined()
  })
})
