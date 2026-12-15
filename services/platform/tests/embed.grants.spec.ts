/** Private grant issue, atomic redeem, revocation, and public control isolation. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PlatformConfig } from '../src/config.ts'
import { createEmbedControl, type EmbedControlHandle } from '../src/embed/control.ts'
import { createEmbedRuntime, type EmbedRuntime } from '../src/embed/runtime.ts'
import {
  FakeIdentityService,
  FakeRuntimeManager,
  TEST_PUBLIC_ORIGIN,
  createGatewayTestConfig,
  createTestSigner,
  removeGatewayTestConfig,
  startTestGateway,
  type RunningTestGateway,
  type TestSigner,
} from './gateway.fakes.ts'

const PARENT = 'http://127.0.0.1:5173'
const SECRET = 'control-secret-0123456789abcdef0123456789abcdef'

let config: PlatformConfig
let identity: FakeIdentityService
let runtimeManager: FakeRuntimeManager
let signer: TestSigner
let gateway: RunningTestGateway
let embed: EmbedRuntime
let control: EmbedControlHandle
let controlUrl: string

function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    issuer: config.embed.issuer,
    subject: 'user-a',
    sessionRef: 'pixlab-session-a',
    permissionVersion: 1,
    instanceId: config.embed.instanceId,
    audience: config.gateway.audience,
    parentOrigin: PARENT,
    channelId: 'channel-a-0001',
    frameNonce: 'nonce-a-0001',
    mode: 'workspace',
    contextRef: 'context-a',
    ...overrides,
  })
}

async function issue(overrides: Record<string, unknown> = {}): Promise<{ code: string; grantRef: string }> {
  const response = await fetch(`${controlUrl}/embed-control/v1/grants`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: grantBody(overrides),
  })
  expect(response.status).toBe(200)
  return await response.json() as { code: string; grantRef: string }
}

async function redeem(code: string, overrides: Record<string, unknown> = {}): Promise<Response> {
  return await fetch(`${gateway.url}/api/embed/v1/redeem`, {
    method: 'POST',
    headers: { origin: TEST_PUBLIC_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({
      code,
      channelId: 'channel-a-0001',
      frameNonce: 'nonce-a-0001',
      parentOrigin: PARENT,
      ...overrides,
    }),
  })
}

beforeEach(async () => {
  const base = createGatewayTestConfig()
  config = {
    ...base,
    embed: {
      ...base.embed,
      enabled: true,
      instanceId: 'dsh-a',
      issuer: 'pixlab-issuer',
      parentOrigins: [PARENT],
      controlHost: '127.0.0.1',
      controlPort: 0,
      controlSecret: SECRET,
      grantTtlMs: 5000,
      sessionTtlMs: 60_000,
      maxMessageBytes: 16 * 1024,
      handshakeTimeoutMs: 10_000,
      sessionCookieName: 'dsh_embed_session',
    },
  }
  embed = createEmbedRuntime(config.embed)
  control = createEmbedControl(config.embed, embed, { audience: config.gateway.audience })
  const bound = await control.listen()
  controlUrl = `http://${bound.host}:${String(bound.port)}`
  identity = new FakeIdentityService()
  runtimeManager = new FakeRuntimeManager()
  signer = createTestSigner(config)
  gateway = await startTestGateway(config, {
    identity, runtime: runtimeManager, signer: signer.signer, embed,
  })
})

afterEach(async () => {
  await gateway.close()
  await control.close()
  removeGatewayTestConfig(config)
})

describe('embed grants', () => {
  it('issues on the private listener and redeems exactly once with an HttpOnly cookie', async () => {
    const granted = await issue()
    const response = await redeem(granted.code)
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie') ?? ''
    expect(cookie).toContain('dsh_embed_session=')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    const body = await response.json() as Record<string, unknown>
    expect(body.recovery).toBeDefined()
    expect(JSON.stringify(body)).not.toContain(granted.code)
    expect(await (await redeem(granted.code)).status).toBe(409)
  })

  it('rejects wrong instance, audience, parent origin, channel, and nonce at issue/redeem', async () => {
    const granted = await issue()
    expect((await redeem(granted.code, { channelId: 'other-channel-0001' })).status).toBe(403)
    expect((await redeem(granted.code, { frameNonce: 'other-nonce-0001' })).status).toBe(403)
    expect((await redeem(granted.code, { parentOrigin: 'http://127.0.0.1:9999' })).status).toBe(403)
    const malformed = await fetch(`${controlUrl}/embed-control/v1/grants`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: grantBody({ instanceId: 'other-instance' }),
    })
    expect(malformed.status).toBe(422)
    const unauthorized = await fetch(`${controlUrl}/embed-control/v1/grants`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: grantBody(),
    })
    expect(unauthorized.status).toBe(401)
  })

  it('lets exactly one of ten concurrent redemptions succeed', async () => {
    const granted = await issue()
    const results = await Promise.all(Array.from({ length: 10 }, async () => await redeem(granted.code)))
    expect(results.filter((response) => response.status === 200)).toHaveLength(1)
    expect(results.filter((response) => response.status === 409)).toHaveLength(9)
  })

  it('revokes the bound session and closes the SSE stream within 30 seconds', async () => {
    const granted = await issue()
    const response = await redeem(granted.code)
    const cookie = response.headers.get('set-cookie') ?? ''
    const token = /dsh_embed_session=([^;]+)/u.exec(cookie)?.[1] ?? ''
    const status = await fetch(`${gateway.url}/api/embed/v1/status`, { headers: { cookie: `dsh_embed_session=${token}` } })
    expect(status.status).toBe(200)
    const events = await fetch(`${gateway.url}/api/embed/v1/events`, { headers: { cookie: `dsh_embed_session=${token}` } })
    expect(events.status).toBe(200)
    const reader = events.body?.getReader()
    expect(reader).toBeDefined()
    const first = await reader?.read()
    expect(new TextDecoder().decode(first?.value)).toContain('event: ready')
    const revoke = await fetch(`${controlUrl}/embed-control/v1/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionRef: 'pixlab-session-a', reason: 'pixlab-logout' }),
    })
    expect(revoke.status).toBe(200)
    expect(await (await fetch(`${gateway.url}/api/embed/v1/status`, {
      headers: { cookie: `dsh_embed_session=${token}` },
    })).status).toBe(401)
    let sawClose = false
    for (let attempt = 0; attempt < 5 && !sawClose; attempt += 1) {
      const chunk = await Promise.race([
        reader?.read(),
        new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => setTimeout(() => resolve({ done: false }), 1000)),
      ])
      if (chunk?.done === true) sawClose = true
      else if (chunk?.value !== undefined && new TextDecoder().decode(chunk.value).includes('event: revoked')) sawClose = true
    }
    expect(sawClose).toBe(true)
    const dead = await fetch(`${gateway.url}/api/embed/v1/status`, { headers: { cookie: 'dsh_embed_session=bad' } })
    expect(dead.status).toBe(401)
  })

  it('mints and resolves opaque refs only for the embed subject', async () => {
    const first = await redeem((await issue({ contextRef: 'context-a' })).code)
    expect(first.status).toBe(200)
    const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const post = async (path: string, body: unknown, cookieHeader: string, origin = TEST_PUBLIC_ORIGIN): Promise<Response> => {
      const headers: Record<string, string> = { origin, 'content-type': 'application/json' }
      if (cookieHeader !== '') headers.cookie = cookieHeader
      return await fetch(`${gateway.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
    }
    const minted = await post('/api/embed/v1/refs', { kind: 'thread', sessionId: 'sess-1' }, cookie)
    expect(minted.status).toBe(200)
    const mintedBody = await minted.json() as { ok: boolean; ref: string }
    expect(mintedBody.ok).toBe(true)
    expect(mintedBody.ref.length).toBeGreaterThan(16)
    const reused = await post('/api/embed/v1/refs', { kind: 'thread', sessionId: 'sess-1' }, cookie)
    expect(await reused.json()).toMatchObject({ ok: true, ref: mintedBody.ref })
    expect((await post('/api/embed/v1/resolve', { threadRef: mintedBody.ref }, cookie)).status).toBe(200)
    expect(await (await post('/api/embed/v1/resolve', { threadRef: mintedBody.ref }, cookie)).json())
      .toEqual({ ok: true, kind: 'thread', sessionId: 'sess-1' })
    expect(await (await post('/api/embed/v1/resolve', { contextRef: 'context-a' }, cookie)).json())
      .toEqual({ ok: true, kind: 'context' })
    expect((await post('/api/embed/v1/resolve', { contextRef: 'context-b' }, cookie)).status).toBe(404)
    expect((await post('/api/embed/v1/resolve', { threadRef: 'unknown-ref-0000' }, cookie)).status).toBe(404)
    expect((await post('/api/embed/v1/resolve', {}, cookie)).status).toBe(422)
    expect((await post('/api/embed/v1/refs', { kind: 'context', sessionId: 'sess-1' }, cookie)).status).toBe(422)
    expect((await post('/api/embed/v1/refs', { kind: 'thread', sessionId: '' }, cookie)).status).toBe(422)
    expect((await post('/api/embed/v1/refs', { kind: 'thread', sessionId: 's' }, '')).status).toBe(401)
    expect((await post('/api/embed/v1/refs', { kind: 'thread', sessionId: 's' }, cookie, 'http://elsewhere.test')).status).toBe(403)
    expect((await fetch(`${gateway.url}/api/embed/v1/refs`, { headers: { cookie } })).status).toBe(405)

    const second = await redeem((await issue({
      subject: 'user-b', sessionRef: 'pixlab-session-b', contextRef: 'context-b',
    })).code)
    expect(second.status).toBe(200)
    const cookieB = (second.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    expect((await post('/api/embed/v1/resolve', { threadRef: mintedBody.ref }, cookieB)).status).toBe(404)
    expect((await post('/api/embed/v1/resolve', { contextRef: 'context-a' }, cookieB)).status).toBe(404)

    embed.revokeBySubject('user-a', 'test-revoke')
    expect((await post('/api/embed/v1/resolve', { threadRef: mintedBody.ref }, cookie)).status).toBe(401)
  })

  it('never exposes the private control prefix on the public gateway', async () => {
    const response = await fetch(`${gateway.url}/embed-control/v1/grants`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: grantBody(),
    })
    expect(response.status).toBe(404)
  })
})
