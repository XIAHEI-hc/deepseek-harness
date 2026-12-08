/**
 * Browser HTTP tests of the conversation resources endpoint and its trusted scope.
 *
 * The gateway authenticates the platform session; the space service resolves the
 * conversation through the injected scope bridge before answering. These cases
 * pin the contract the panel relies on: 401 without a session, 404 for a
 * conversation another owner or another runtime owns, an empty 200 for a valid
 * empty conversation, 503 when the feature is disabled, and a scope-checked
 * binding revocation that refuses another conversation's binding.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.resources
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPlatformConfig, type PlatformConfig } from '../src/config.ts'
import { createGateway, type GatewayHandle } from '../src/gateway/index.ts'
import type { SyncDatabase } from '../src/storage/database.ts'
import { openSpaceDatabase } from '../src/space/database.ts'
import { SpaceHttp } from '../src/space/http.ts'
import { openSpaceService, type SpaceService } from '../src/space/service.ts'
import {
  FakeIdentityService,
  FakeRuntimeManager,
  TEST_PUBLIC_ORIGIN,
  createTestSigner,
  sessionCookieHeader,
  testUser,
  type StoredFakeSession,
} from './gateway.fakes.ts'
import { FakeScopeResolver, actor, upload } from './space.support.ts'

/** One running gateway with its asset-space service and scope bridge. */
interface Harness {
  readonly url: string
  readonly identity: FakeIdentityService
  readonly space: SpaceService
  readonly scopes: FakeScopeResolver
  readonly config: PlatformConfig
  readonly directory: string
  session(userId: string): StoredFakeSession
  close(): Promise<void>
}

const opened: Harness[] = []

/**
 * Start one gateway with the asset space enabled and a scripted scope bridge.
 * @param options - feature switch and scope bridge overrides.
 * @returns the running harness.
 */
async function start(options: { readonly enabled?: boolean; readonly scopes?: FakeScopeResolver } = {}): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-resources-'))
  const config = createPlatformConfig({
    dataDir: directory,
    gateway: { publicOrigin: TEST_PUBLIC_ORIGIN, listenHost: '127.0.0.1', listenPort: 0 },
    space: { enabled: options.enabled ?? true, root: join(directory, 'space') },
  })
  const signer = createTestSigner(config)
  const identity = new FakeIdentityService()
  const runtime = new FakeRuntimeManager()
  const scopes = options.scopes ?? new FakeScopeResolver()
  scopes.strict = true
  let database: SyncDatabase | undefined
  let space: SpaceService | undefined
  if (config.space.enabled) {
    database = openSpaceDatabase(config.identity.storage, directory)
    space = await openSpaceService({
      config: config.space,
      database,
      secret: 'resources-test-secret-0123456789abcdef',
      realm: 'test',
      scopeResolver: scopes,
    })
  }
  const gateway: GatewayHandle = await createGateway(config, {
    identity,
    runtime,
    signer: signer.signer,
    space: new SpaceHttp(space),
  })
  const bound = await gateway.listen()
  const harness: Harness = {
    url: `http://${bound.host}:${String(bound.port)}`,
    identity,
    space: space as SpaceService,
    scopes,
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

/**
 * Register one active conversation scope in the scripted bridge.
 * @param scopes - scripted bridge.
 * @param ownerId - owner id.
 * @param sessionId - conversation id.
 * @param projectId - project id, or null for a personal conversation.
 */
function registerSession(scopes: FakeScopeResolver, ownerId: string, sessionId: string, projectId: string | null = null): void {
  scopes.addSession({ ownerId, sessionId, workspaceId: projectId ?? `ws-${sessionId}`, projectId, generation: 1, state: 'active' })
}

describe('conversation resources authentication', () => {
  it('answers 401 without a platform session and leaks no resource metadata', async () => {
    const harness = await start()
    const response = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/resources`)
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain('outputs')
  })

  it('refuses an unknown conversation and another owner\'s conversation as 404', async () => {
    const harness = await start()
    registerSession(harness.scopes, 'user-a', 'ses-a')
    const b = harness.session('user-b')
    const foreign = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/resources`, { headers: headers(b) })
    expect(foreign.status).toBe(404)
    expect(await foreign.json()).toMatchObject({ code: 'not-found' })
    const unknown = await fetch(`${harness.url}/api/space/v1/sessions/ses-missing/resources`, { headers: headers(harness.session('user-a')) })
    expect(unknown.status).toBe(404)
  })

  it('answers a valid empty conversation with empty pages and zero counts', async () => {
    const harness = await start()
    registerSession(harness.scopes, 'user-a', 'ses-a')
    const response = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/resources`, { headers: headers(harness.session('user-a')) })
    expect(response.status).toBe(200)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({
      sessionId: 'ses-a',
      outputs: { items: [], nextCursor: null },
      sources: { items: [], nextCursor: null },
      draftSources: { items: [], nextCursor: null },
      counts: { outputs: 0, sources: 0, draftSources: 0 },
    })
    const text = JSON.stringify(body)
    for (const forbidden of ['objectPath', 'ownerId', 'owner_id', 'token', 'secret']) expect(text).not.toContain(forbidden)
  })

  it('validates the role and page size instead of clamping them', async () => {
    const harness = await start()
    registerSession(harness.scopes, 'user-a', 'ses-a')
    const stored = harness.session('user-a')
    for (const query of ['role=other', 'limit=0', 'limit=101', 'limit=abc']) {
      const response = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/resources?${query}`, { headers: headers(stored) })
      expect(response.status, query).toBe(400)
    }
    const source = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/resources?role=source&limit=1`, { headers: headers(stored) })
    expect(source.status).toBe(200)
    const write = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/resources`, { method: 'POST', headers: headers(stored, { 'content-type': 'application/json' }), body: '{}' })
    expect(write.status).toBe(405)
  })
})

describe('conversation resources feature switch', () => {
  it('answers 503 with a stable code when the feature is disabled', async () => {
    const harness = await start({ enabled: false })
    registerSession(harness.scopes, 'user-a', 'ses-a')
    const response = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/resources`, { headers: headers(harness.session('user-a')) })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'space-disabled' })
    const capabilities = await fetch(`${harness.url}/api/space/v1/capabilities`, { headers: headers(harness.session('user-a')) })
    expect(await capabilities.json()).toMatchObject({ enabled: false })
  })
})

describe('conversation resources scope enforcement', () => {
  it('refuses a binding that belongs to another conversation and keeps the original binding', async () => {
    const harness = await start()
    registerSession(harness.scopes, 'user-a', 'ses-a')
    registerSession(harness.scopes, 'user-a', 'ses-b')
    const item = await upload(harness.space, 'user-a', 'bound.txt', Buffer.from('bound'))
    const binding = await harness.space.bindSession(actor('user-a'), 'ses-a', item.assetId, item.versionId)
    const wrongScope = await fetch(`${harness.url}/api/space/v1/sessions/ses-b/assets/${binding.id}`, {
      method: 'DELETE',
      headers: headers(harness.session('user-a')),
    })
    expect(wrongScope.status).toBe(404)
    expect(harness.space.sessionBindings('user-a', 'ses-a')).toHaveLength(1)
    const correctScope = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/assets/${binding.id}`, {
      method: 'DELETE',
      headers: headers(harness.session('user-a')),
    })
    expect(correctScope.status).toBe(204)
    expect(harness.space.sessionBindings('user-a', 'ses-a')).toHaveLength(0)
  })

  it('refuses a run manifest whose workspace does not match the resolved conversation', async () => {
    const harness = await start()
    registerSession(harness.scopes, 'user-a', 'ses-a', 'proj-1')
    await expect(harness.space.prepareRun(actor('user-a'), {
      runId: 'run-forged',
      sessionId: 'ses-a',
      workspaceId: 'ws-forged',
      generation: 1,
    })).rejects.toMatchObject({ code: 'scope-mismatch' })
    expect(harness.space.runInputs('user-a', 'run-forged')).toHaveLength(0)
  })

  it('rejects a binding mutation that asserts owner or scope fields in the body', async () => {
    const harness = await start()
    registerSession(harness.scopes, 'user-a', 'ses-a')
    const item = await upload(harness.space, 'user-a', 'guard.txt', Buffer.from('guard'))
    const response = await fetch(`${harness.url}/api/space/v1/sessions/ses-a/assets`, {
      method: 'POST',
      headers: headers(harness.session('user-a'), { 'content-type': 'application/json' }),
      body: JSON.stringify({ assetId: item.assetId, versionId: item.versionId, ownerId: 'user-b' }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'invalid-request' })
    expect(harness.space.sessionBindings('user-a', 'ses-a')).toHaveLength(0)
  })
})
