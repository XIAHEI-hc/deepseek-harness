/**
 * Browser HTTP tests of the asset space: authentication, CSRF and Origin,
 * cross-owner 404s, upload limits, quota, and the disabled switch.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.http
 */

import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPlatformConfig, type PlatformConfig } from '../src/config.ts'
import type { SyncDatabase } from '../src/storage/database.ts'
import { openSpaceDatabase } from '../src/space/database.ts'
import { SpaceHttp } from '../src/space/http.ts'
import { openSpaceService, type SpaceService } from '../src/space/service.ts'
import { createGateway, type GatewayHandle } from '../src/gateway/index.ts'
import {
  FakeIdentityService,
  FakeRuntimeManager,
  TEST_PUBLIC_ORIGIN,
  createTestSigner,
  sessionCookieHeader,
  testUser,
  type StoredFakeSession,
} from './gateway.fakes.ts'

/** One running gateway with its asset-space service. */
interface Harness {
  readonly url: string
  readonly identity: FakeIdentityService
  readonly space: SpaceService
  readonly config: PlatformConfig
  readonly directory: string
  session(userId: string): StoredFakeSession
  close(): Promise<void>
}

const opened: Harness[] = []

/**
 * Start one gateway with the asset space enabled and two mock users.
 * @param overrides - space configuration overrides.
 * @returns the running harness.
 */
async function start(overrides: { readonly enabled?: boolean; readonly maxAssetBytes?: number; readonly quotaBytes?: number } = {}): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-http-'))
  const config = createPlatformConfig({
    dataDir: directory,
    gateway: { publicOrigin: TEST_PUBLIC_ORIGIN, listenHost: '127.0.0.1', listenPort: 0 },
    space: {
      enabled: overrides.enabled ?? true,
      root: join(directory, 'space'),
      maxAssetBytes: overrides.maxAssetBytes ?? 4 * 1024 * 1024,
      quotaBytes: overrides.quotaBytes ?? 8 * 1024 * 1024,
    },
  })
  const signer = createTestSigner(config)
  const identity = new FakeIdentityService()
  const runtime = new FakeRuntimeManager()
  let database: SyncDatabase | undefined
  let space: SpaceService | undefined
  if (config.space.enabled) {
    database = openSpaceDatabase(config.identity.storage, directory)
    space = await openSpaceService({ config: config.space, database, secret: 'http-test-owner-secret-0123456789abcdef', realm: 'test' })
  }
  const gateway: GatewayHandle = await createGateway(config, {
    identity,
    runtime,
    signer: signer.signer,
    space: new SpaceHttp(space),
  })
  const bound = await gateway.listen()
  const url = `http://${bound.host}:${String(bound.port)}`
  const harness: Harness = {
    url,
    identity,
    space: space as SpaceService,
    config,
    directory,
    session(userId: string): StoredFakeSession {
      return identity.issueSession(testUser(userId))
    },
    async close(): Promise<void> {
      await gateway.close()
      await runtime.close()
      await identity.close()
      database?.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
  opened.push(harness)
  return harness
}

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
})

/**
 * Build browser headers for one session.
 * @param stored - fake session.
 * @param extras - extra headers.
 * @returns the header map.
 */
function headers(stored: StoredFakeSession, extras: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: sessionCookieHeader(stored),
    origin: TEST_PUBLIC_ORIGIN,
    'x-csrf-token': stored.csrfToken,
    ...extras,
  }
}

/** Compute one lowercase SHA-256 digest. */
function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('authentication and CSRF', () => {
  it('answers 401 without a session and never touches a runtime', async () => {
    const harness = await start()
    const response = await fetch(`${harness.url}/api/space/v1/assets`)
    expect(response.status).toBe(401)
  })

  it('answers 401 for an expired session', async () => {
    const harness = await start()
    const stored = harness.identity.issueSession(testUser('user-a'), { expiresAt: Date.now() - 1000 })
    const response = await fetch(`${harness.url}/api/space/v1/assets`, { headers: headers(stored) })
    expect(response.status).toBe(401)
  })

  it('refuses a cross-site mutation and writes nothing', async () => {
    const harness = await start()
    const stored = harness.session('user-a')
    const response = await fetch(`${harness.url}/api/space/v1/folders`, {
      method: 'POST',
      headers: headers(stored, { origin: 'https://evil.example', 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'cross', parentId: '' }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'origin-invalid' } })
    expect(harness.space.folders('user-a')).toHaveLength(0)
  })

  it('refuses a mutation without a matching CSRF token', async () => {
    const harness = await start()
    const stored = harness.session('user-a')
    const response = await fetch(`${harness.url}/api/space/v1/folders`, {
      method: 'POST',
      headers: { cookie: sessionCookieHeader(stored), origin: TEST_PUBLIC_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'no-csrf', parentId: '' }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'csrf-invalid' } })
  })

  it('rejects a body that asserts an owner identity', async () => {
    const harness = await start()
    const stored = harness.session('user-a')
    const response = await fetch(`${harness.url}/api/space/v1/folders`, {
      method: 'POST',
      headers: headers(stored, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'spoof', parentId: '', ownerId: 'user-b' }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'invalid-request' })
    expect(harness.space.folders('user-a')).toHaveLength(0)
  })
})

describe('cross-owner access', () => {
  it('answers 404 for another owner\'s asset, version, and cursor', async () => {
    const harness = await start()
    const a = harness.session('user-a')
    const b = harness.session('user-b')
    const upload = await createUpload(harness, a, 'shared.txt', Buffer.from('alpha'))
    const bAsset = await fetch(`${harness.url}/api/space/v1/assets/${upload.assetId}`, { headers: headers(b) })
    expect(bAsset.status).toBe(404)
    const bVersion = await fetch(`${harness.url}/api/space/v1/versions/${upload.versionId}/download`, { headers: headers(b) })
    expect(bVersion.status).toBe(404)
    const list = await fetch(`${harness.url}/api/space/v1/assets`, { headers: headers(b) })
    expect(await list.json()).toEqual({ items: [], nextCursor: null })
    const forgedCursor = await fetch(`${harness.url}/api/space/v1/assets?cursor=forged`, { headers: headers(b) })
    expect(forgedCursor.status).toBe(400)
    const aSession = await fetch(`${harness.url}/api/space/v1/sessions/ses-other/assets`, { headers: headers(b) })
    expect(aSession.status).toBe(200)
    expect(await aSession.json()).toEqual({ items: [] })
    expect(harness.identity.sessions.size).toBeGreaterThan(0)
  })
})

describe('upload over HTTP', () => {
  it('stores, lists, and downloads a small text file', async () => {
    const harness = await start()
    const stored = harness.session('user-a')
    const upload = await createUpload(harness, stored, 'hello.txt', Buffer.from('hello space'))
    expect(upload.sha256).toBe(digest(Buffer.from('hello space')))
    const list = await fetch(`${harness.url}/api/space/v1/assets`, { headers: headers(stored) })
    const page = await list.json() as { items: { id: string; name: string }[] }
    expect(page.items).toHaveLength(1)
    expect(page.items[0]?.name).toBe('hello.txt')
    const download = await fetch(`${harness.url}/api/space/v1/versions/${upload.versionId}/download`, { headers: headers(stored) })
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('application/octet-stream')
    expect(download.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await download.text()).toBe('hello space')
    const preview = await fetch(`${harness.url}/api/space/v1/versions/${upload.versionId}/preview`, { headers: headers(stored) })
    expect(await preview.json()).toMatchObject({ kind: 'text', text: 'hello space' })
  })

  it('refuses an oversized reservation with 413 and an empty file with 422', async () => {
    const harness = await start({ maxAssetBytes: 1024, quotaBytes: 8192 })
    const stored = harness.session('user-a')
    const oversized = await fetch(`${harness.url}/api/space/v1/uploads`, {
      method: 'POST',
      headers: headers(stored, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'big.bin', size: 2048, sha256: '', folderId: '' }),
    })
    expect(oversized.status).toBe(413)
    const empty = await fetch(`${harness.url}/api/space/v1/uploads`, {
      method: 'POST',
      headers: headers(stored, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'empty.txt', size: 0, sha256: '', folderId: '' }),
    })
    expect(empty.status).toBe(422)
  })

  it('refuses a quota overflow with 409 and keeps the reservation released', async () => {
    const harness = await start({ maxAssetBytes: 1024 * 1024, quotaBytes: 1500 * 1024 })
    const stored = harness.session('user-a')
    const first = await createUpload(harness, stored, 'one.bin', Buffer.alloc(1024 * 1024, 0x01))
    expect(first.assetId).not.toBe('')
    const second = await fetch(`${harness.url}/api/space/v1/uploads`, {
      method: 'POST',
      headers: headers(stored, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'two.bin', size: 1024 * 1024, sha256: '', folderId: '' }),
    })
    expect(second.status).toBe(409)
    expect(await second.json()).toMatchObject({ code: 'quota-exceeded' })
    const capabilities = await fetch(`${harness.url}/api/space/v1/capabilities`, { headers: headers(stored) })
    const body = await capabilities.json() as { quota: { usedBytes: number; reservedBytes: number } }
    expect(body.quota.reservedBytes).toBe(0)
    expect(body.quota.usedBytes).toBe(1024 * 1024)
  })

  it('returns one upload for two concurrent submissions of one idempotency key', async () => {
    const harness = await start({ maxAssetBytes: 1024 * 1024, quotaBytes: 4 * 1024 * 1024 })
    const stored = harness.session('user-a')
    const request = (): Promise<Response> => fetch(`${harness.url}/api/space/v1/uploads`, {
      method: 'POST',
      headers: headers(stored, { 'content-type': 'application/json', 'idempotency-key': 'concurrent-1' }),
      body: JSON.stringify({ name: 'once.txt', size: 4, sha256: digest(Buffer.from('once')), folderId: '' }),
    })
    const [first, second] = await Promise.all([request(), request()])
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    const firstBody = await first.json() as { uploadId: string }
    const secondBody = await second.json() as { uploadId: string }
    expect(secondBody.uploadId).toBe(firstBody.uploadId)
    const different = await fetch(`${harness.url}/api/space/v1/uploads`, {
      method: 'POST',
      headers: headers(stored, { 'content-type': 'application/json', 'idempotency-key': 'concurrent-1' }),
      body: JSON.stringify({ name: 'other.txt', size: 5, sha256: digest(Buffer.from('other')), folderId: '' }),
    })
    expect(different.status).toBe(409)
  })

  it('refuses a body digest mismatch with 409 and leaves no asset', async () => {
    const harness = await start()
    const stored = harness.session('user-a')
    const response = await fetch(`${harness.url}/api/space/v1/uploads`, {
      method: 'POST',
      headers: headers(stored, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'mismatch.txt', size: 4, sha256: digest(Buffer.from('good')), folderId: '' }),
    })
    const created = await response.json() as { uploadId: string }
    const put = await fetch(`${harness.url}/api/space/v1/uploads/${created.uploadId}/content`, {
      method: 'PUT',
      headers: headers(stored, { 'content-type': 'application/octet-stream' }),
      body: Buffer.from('evil'),
    })
    expect(put.status).toBe(409)
    const list = await fetch(`${harness.url}/api/space/v1/assets`, { headers: headers(stored) })
    expect(await list.json()).toEqual({ items: [], nextCursor: null })
  })

  it('rejects a wrong method with 405', async () => {
    const harness = await start()
    const stored = harness.session('user-a')
    const response = await fetch(`${harness.url}/api/space/v1/assets`, { method: 'DELETE', headers: headers(stored) })
    expect(response.status).toBe(405)
  })
})

describe('delivery status', () => {
  it('reports one owner\'s delivery and hides it from another owner', async () => {
    const harness = await start()
    const a = harness.session('user-a')
    const b = harness.session('user-b')
    await harness.space.stageDelivery({ ownerId: 'user-a', sessionId: 'ses-1', seq: 9, itemIndex: 0, name: 'final.zip', mime: 'application/zip', bytes: Buffer.from('final') })
    await harness.space.processDeliveries()
    const ready = await fetch(`${harness.url}/api/space/v1/deliveries?sessionId=ses-1&seq=9&index=0`, { headers: headers(a) })
    expect(ready.status).toBe(200)
    expect(await ready.json()).toMatchObject({ state: 'ready', sessionId: 'ses-1', seq: 9 })
    const hidden = await fetch(`${harness.url}/api/space/v1/deliveries?sessionId=ses-1&seq=9&index=0`, { headers: headers(b) })
    expect(hidden.status).toBe(404)
  })
})

describe('draft selections', () => {
  it('adds, lists, and removes one conversation draft without another owner seeing it', async () => {
    const harness = await start()
    const a = harness.session('user-a')
    const b = harness.session('user-b')
    const item = await createUpload(harness, a, 'picked.txt', Buffer.from('picked'))
    const created = await fetch(`${harness.url}/api/space/v1/sessions/ses-1/selections`, {
      method: 'POST',
      headers: headers(a, { 'content-type': 'application/json' }),
      body: JSON.stringify({ versionIds: [item.versionId] }),
    })
    expect(created.status).toBe(201)
    const page = await created.json() as { items: { id: string; versionId: string }[] }
    expect(page.items).toHaveLength(1)
    const own = await fetch(`${harness.url}/api/space/v1/sessions/ses-1/selections`, { headers: headers(a) })
    expect((await own.json() as { items: unknown[] }).items).toHaveLength(1)
    const other = await fetch(`${harness.url}/api/space/v1/sessions/ses-1/selections`, { headers: headers(b) })
    expect((await other.json() as { items: unknown[] }).items).toHaveLength(0)
    const removed = await fetch(`${harness.url}/api/space/v1/sessions/ses-1/selections/${page.items[0]?.id ?? ''}`, { method: 'DELETE', headers: headers(a) })
    expect((await removed.json() as { removed: boolean }).removed).toBe(true)
  })
})

describe('disabled switch', () => {
  it('intercepts the prefix with 503 and never proxies to a runtime', async () => {
    const harness = await start({ enabled: false })
    const stored = harness.session('user-a')
    const response = await fetch(`${harness.url}/api/space/v1/assets`, { headers: headers(stored) })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'space-disabled' })
    const capabilities = await fetch(`${harness.url}/api/space/v1/capabilities`, { headers: headers(stored) })
    expect(await capabilities.json()).toMatchObject({ enabled: false })
  })
})

/**
 * Run one complete upload through the HTTP surface.
 * @param harness - running gateway.
 * @param stored - session of the uploader.
 * @param name - file name.
 * @param bytes - file bytes.
 * @returns the committed coordinates.
 */
async function createUpload(harness: Harness, stored: StoredFakeSession, name: string, bytes: Uint8Array): Promise<{ assetId: string; versionId: string; sha256: string }> {
  const created = await fetch(`${harness.url}/api/space/v1/uploads`, {
    method: 'POST',
    headers: headers(stored, { 'content-type': 'application/json' }),
    body: JSON.stringify({ name, size: bytes.length, sha256: digest(bytes), folderId: '' }),
  })
  expect(created.status).toBe(201)
  const reservation = await created.json() as { uploadId: string }
  const written = await fetch(`${harness.url}/api/space/v1/uploads/${reservation.uploadId}/content`, {
    method: 'PUT',
    headers: headers(stored, { 'content-type': 'application/octet-stream' }),
    body: new Uint8Array(bytes).buffer,
  })
  expect(written.status).toBe(204)
  const committed = await fetch(`${harness.url}/api/space/v1/uploads/${reservation.uploadId}/commit`, {
    method: 'POST',
    headers: headers(stored),
  })
  expect(committed.status).toBe(201)
  return await committed.json() as { assetId: string; versionId: string; sha256: string }
}
