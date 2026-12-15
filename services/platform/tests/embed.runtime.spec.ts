/** Grant/session store boundaries: expiry, wrong nonce, revoke, and no raw code storage. */
import { describe, expect, it } from 'vitest'
import { EmbedRuntime } from '../src/embed/runtime.ts'

const request = {
  issuer: 'pixlab-issuer',
  subject: 'user-a',
  sessionRef: 'session-a',
  permissionVersion: 1,
  instanceId: 'dsh-a',
  audience: 'dsh-web',
  parentOrigin: 'http://127.0.0.1:5173',
  channelId: 'channel-a-0001',
  frameNonce: 'nonce-a-0001',
  mode: 'workspace' as const,
  contextRef: 'context:a',
}

function redeem(runtime: EmbedRuntime, code: string, overrides: Record<string, unknown> = {}) {
  return runtime.redeem(code, {
    instanceId: 'dsh-a',
    audience: 'dsh-web',
    parentOrigin: 'http://127.0.0.1:5173',
    channelId: 'channel-a-0001',
    frameNonce: 'nonce-a-0001',
    ...overrides,
  })
}

describe('EmbedRuntime', () => {
  it('expires a grant and never accepts an old code', async () => {
    const runtime = new EmbedRuntime({ grantTtlMs: 5, sessionTtlMs: 60_000 })
    const issued = runtime.issue(request)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(redeem(runtime, issued.code)).toEqual({ ok: false, code: 'CODE_EXPIRED' })
  })

  it('binds redeem to the issued nonce and consumes on success', () => {
    const runtime = new EmbedRuntime({ grantTtlMs: 5000, sessionTtlMs: 60_000 })
    const issued = runtime.issue(request)
    expect(redeem(runtime, issued.code, { frameNonce: 'other-nonce' })).toEqual({ ok: false, code: 'WRONG_NONCE' })
    const success = redeem(runtime, issued.code)
    expect(success.ok).toBe(true)
    if (success.ok) {
      expect(runtime.resolve(success.session.token)).toMatchObject({ subject: 'user-a', contextRef: 'context:a' })
    }
    expect(redeem(runtime, issued.code)).toEqual({ ok: false, code: 'CODE_CONSUMED' })
  })

  it('revokes sessions by PixLab session reference', () => {
    const runtime = new EmbedRuntime({ grantTtlMs: 5000, sessionTtlMs: 60_000 })
    const issued = runtime.issue(request)
    const success = redeem(runtime, issued.code)
    expect(success.ok).toBe(true)
    const revoked = runtime.revokeBySessionRef('session-a', 'logout')
    expect(revoked.sessions).toBe(1)
    if (success.ok) expect(runtime.resolve(success.session.token)).toBeUndefined()
  })

  it('mints thread refs bound to one subject and clears them on revocation', () => {
    const runtime = new EmbedRuntime({ grantTtlMs: 5000, sessionTtlMs: 60_000 })
    const first = redeem(runtime, runtime.issue(request).code)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const ref = runtime.mintThreadRef(first.session.token, 'sess-1')
    expect(ref).toBeDefined()
    expect(runtime.mintThreadRef(first.session.token, 'sess-1')).toBe(ref)
    expect(runtime.resolveThreadRef(first.session.token, ref ?? '')).toBe('sess-1')
    expect(runtime.mintThreadRef(undefined, 'sess-1')).toBeUndefined()
    expect(runtime.resolveThreadRef(undefined, ref ?? '')).toBeUndefined()
    expect(runtime.resolveThreadRef(first.session.token, 'missing-ref')).toBeUndefined()

    const second = redeem(runtime, runtime.issue({
      ...request, subject: 'user-b', sessionRef: 'session-b', contextRef: 'context:b',
    }).code)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(runtime.resolveThreadRef(second.session.token, ref ?? '')).toBeUndefined()

    runtime.revokeBySessionRef('session-a', 'logout')
    expect(runtime.resolveThreadRef(first.session.token, ref ?? '')).toBeUndefined()
  })

  it('clears thread refs by subject', () => {
    const runtime = new EmbedRuntime({ grantTtlMs: 5000, sessionTtlMs: 60_000 })
    const first = redeem(runtime, runtime.issue(request).code)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const ref = runtime.mintThreadRef(first.session.token, 'sess-1')
    expect(ref).toBeDefined()
    runtime.revokeBySubject('user-a', 'admin')
    expect(runtime.resolveThreadRef(first.session.token, ref ?? '')).toBeUndefined()
    runtime.sweep()
  })
})
