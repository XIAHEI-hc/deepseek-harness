/**
 * Internal asset-space surface: runtime capability authentication, delivery
 * staging, session binding, and run authorization.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.internal
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPlatformConfig, type PlatformConfig } from '../src/config.ts'
import type { SyncDatabase } from '../src/storage/database.ts'
import { openSpaceDatabase } from '../src/space/database.ts'
import { openSpaceService, type SpaceService } from '../src/space/service.ts'
import { SpaceRuntimeCapability } from '../src/space/capability.ts'
import { SpaceHttp } from '../src/space/http.ts'
import { createGateway, type GatewayHandle } from '../src/gateway/index.ts'
import { FakeScopeResolver, upload } from './space.support.ts'
import {
  FakeIdentityService,
  FakeRuntimeManager,
  TEST_PUBLIC_ORIGIN,
  createTestSigner,
  testUser,
} from './gateway.fakes.ts'

/** One running internal-surface harness. */
interface Harness {
  readonly url: string
  readonly space: SpaceService
  readonly config: PlatformConfig
  readonly directory: string
  readonly identity: FakeIdentityService
  token(userId: string): string
  close(): Promise<void>
}

const opened: Harness[] = []

/**
 * Start one gateway with the asset space and runtime capability enabled.
 * @returns the running harness.
 */
async function start(): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-internal-'))
  const config = createPlatformConfig({
    dataDir: directory,
    gateway: { publicOrigin: TEST_PUBLIC_ORIGIN, listenHost: '127.0.0.1', listenPort: 0 },
    space: { enabled: true, root: join(directory, 'space'), maxAssetBytes: 4 * 1024 * 1024, quotaBytes: 8 * 1024 * 1024 },
  })
  const signer = createTestSigner(config)
  const identity = new FakeIdentityService()
  identity.issueSession(testUser('user-a'))
  identity.issueSession(testUser('user-b'))
  const runtime = new FakeRuntimeManager()
  const database: SyncDatabase = openSpaceDatabase(config.identity.storage, directory)
  const resolver = new FakeScopeResolver()
  const space = await openSpaceService({
    config: config.space,
    database,
    secret: 'internal-test-owner-secret-0123456789abcdef',
    realm: 'test',
    scopeResolver: resolver,
  })
  const capability = new SpaceRuntimeCapability('internal-test-owner-secret-0123456789abcdef')
  const gateway: GatewayHandle = await createGateway(config, {
    identity,
    runtime,
    signer: signer.signer,
    space: new SpaceHttp(space),
    spaceCapability: capability,
  })
  const bound = await gateway.listen()
  const harness: Harness = {
    url: `http://${bound.host}:${String(bound.port)}`,
    space,
    config,
    identity,
    directory,
    token(userId: string): string {
      return capability.mint(testUser(userId), 1)
    },
    async close(): Promise<void> {
      await gateway.close()
      await runtime.close()
      await identity.close()
      database.close()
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
 * Call one internal route with a capability token.
 * @param harness - running harness.
 * @param path - path after `/api/space/internal`.
 * @param init - fetch options.
 * @param token - bearer token, or empty for anonymous.
 * @returns the response.
 */
function internal(harness: Harness, path: string, init: RequestInit = {}, token = ''): Promise<Response> {
  return fetch(`${harness.url}/api/space/internal${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), ...(token === '' ? {} : { authorization: `Bearer ${token}` }) },
  })
}

describe('internal capability authentication', () => {
  it('refuses a missing or forged token', async () => {
    const harness = await start()
    expect((await internal(harness, '/deliveries?sessionId=ses-1&seq=1&index=0')).status).toBe(401)
    expect((await internal(harness, '/deliveries?sessionId=ses-1&seq=1&index=0', {}, 'forged-token')).status).toBe(401)
    const other = new SpaceRuntimeCapability('another-secret-0123456789abcdefghijklmnop')
    expect((await internal(harness, '/deliveries?sessionId=ses-1&seq=1&index=0', {}, other.mint(testUser('user-a'), 1))).status).toBe(401)
  })

  it('rejects a capability token after its browser sessions are revoked', async () => {
    const harness = await start()
    const token = harness.token('user-a')
    expect((await internal(harness, '/deliveries/stage?sessionId=ses-1&seq=1&index=0&name=a.zip&mime=application/zip', { method: 'POST', body: new Uint8Array([1, 2, 3]).buffer }, token)).status).toBe(201)
    for (const stored of harness.identity.sessions.values()) {
      if (stored.session.user.id === 'user-a') harness.identity.revoke(stored.token)
    }
    expect((await internal(harness, '/deliveries/stage?sessionId=ses-1&seq=2&index=0&name=b.zip&mime=application/zip', { method: 'POST', body: new Uint8Array([1, 2, 3]).buffer }, token)).status).toBe(401)
  })

  it('derives the owner from the token, not the request body', async () => {
    const harness = await start()
    const response = await internal(harness, '/runs/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1, ownerId: 'user-b' }),
    }, harness.token('user-a'))
    expect(response.status).toBe(400)
  })
})

describe('delivery archival over the internal surface', () => {
  it('stages bytes for the token owner and reports one ready asset', async () => {
    const harness = await start()
    const bytes = Buffer.from('internal-delivery')
    const staged = await internal(harness, '/deliveries/stage?sessionId=ses-1&seq=4&index=0&name=report.zip&mime=application/zip', {
      method: 'POST',
      body: new Uint8Array(bytes).buffer,
    }, harness.token('user-a'))
    expect(staged.status).toBe(201)
    const pending = await internal(harness, '/deliveries?sessionId=ses-1&seq=4&index=0', {}, harness.token('user-a'))
    expect(await pending.json()).toMatchObject({ state: 'pending' })
    await harness.space.processDeliveries()
    const ready = await internal(harness, '/deliveries?sessionId=ses-1&seq=4&index=0', {}, harness.token('user-a'))
    const body = await ready.json() as { state: string; assetId: string }
    expect(body.state).toBe('ready')
    expect(harness.space.asset('user-a', body.assetId).source).toBe('delivery')
    const other = await internal(harness, '/deliveries?sessionId=ses-1&seq=4&index=0', {}, harness.token('user-b'))
    expect(other.status).toBe(404)
  })
})

describe('version content over the internal surface', () => {
  it('serves bytes only to the token owner', async () => {
    const harness = await start()
    const item = await upload(harness.space, 'user-a', 'bytes.txt', Buffer.from('internal-bytes'))
    const own = await internal(harness, `/versions/${item.versionId}/content`, {}, harness.token('user-a'))
    expect(own.status).toBe(200)
    expect(own.headers.get('x-content-sha256')).toBe(item.sha256)
    expect(await own.text()).toBe('internal-bytes')
    const other = await internal(harness, `/versions/${item.versionId}/content`, {}, harness.token('user-b'))
    expect(other.status).toBe(404)
  })
})

describe('run manifest over the internal surface', () => {
  it('binds one session version and prepares and authorizes a run', async () => {
    const harness = await start()
    const upload = await harness.space.createUpload({ ownerId: 'user-a', sessionId: 'browser', requestId: 'req' }, { name: 'run.txt', size: 3, sha256: '', folderId: '' }, undefined)
    await harness.space.receiveUpload({ ownerId: 'user-a', sessionId: 'browser', requestId: 'req' }, upload.id, (async function* stream(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('run')
    })())
    const committed = await harness.space.commitUpload({ ownerId: 'user-a', sessionId: 'browser', requestId: 'req' }, upload.id, undefined)
    const binding = await internal(harness, '/sessions/ses-1/assets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: committed.assetId, versionId: committed.versionId }),
    }, harness.token('user-a'))
    expect(binding.status).toBe(201)
    const prepared = await internal(harness, '/runs/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 }),
    }, harness.token('user-a'))
    expect(prepared.status).toBe(201)
    const manifest = await prepared.json() as { items: { alias: string; versionId: string }[] }
    expect(manifest.items).toHaveLength(1)
    expect(manifest.items[0]?.versionId).toBe(committed.versionId)
    const authorized = await internal(harness, '/runs/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'run-1', generation: 1 }),
    }, harness.token('user-a'))
    expect(authorized.status).toBe(200)
    const forged = await internal(harness, '/runs/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'run-2', sessionId: 'ses-1', workspaceId: 'ws-2', generation: 1 }),
    }, harness.token('user-a'))
    // The capability identifies the per-user runtime as the trusted host for its own
    // workspaces; browser-side workspace forgery is rejected by SpacePolicy instead.
    expect(forged.status).toBe(201)
  })
})
