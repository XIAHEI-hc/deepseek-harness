/**
 * End-to-end delivery archival: the runtime bridge snapshots a presented event,
 * the internal capability surface stages it, and the platform worker creates one
 * version.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.delivery.integration
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { archivePresented } from '../../../packages/api/space-bridge/src/archive.ts'
import { createPlatformConfig, type PlatformConfig } from '../src/config.ts'
import type { SyncDatabase } from '../src/storage/database.ts'
import { openSpaceDatabase } from '../src/space/database.ts'
import { openSpaceService, type SpaceService } from '../src/space/service.ts'
import { SpaceRuntimeCapability } from '../src/space/capability.ts'
import { SpaceHttp } from '../src/space/http.ts'
import { createGateway, type GatewayHandle } from '../src/gateway/index.ts'
import { sha256 } from './space.support.ts'
import {
  FakeIdentityService,
  FakeRuntimeManager,
  TEST_PUBLIC_ORIGIN,
  createTestSigner,
  testUser,
} from './gateway.fakes.ts'

/** One running platform plus its workspace root. */
interface Harness {
  readonly url: string
  readonly space: SpaceService
  readonly config: PlatformConfig
  readonly directory: string
  readonly workspace: string
  token(userId: string): string
  close(): Promise<void>
}

const opened: Harness[] = []

/**
 * Start one platform with the internal surface enabled.
 * @returns the running harness.
 */
async function start(): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-delivery-'))
  const workspace = join(directory, 'workspace')
  await mkdir(workspace, { recursive: true })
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
  const space = await openSpaceService({
    config: config.space,
    database,
    secret: 'delivery-test-owner-secret-0123456789abcdef',
    realm: 'test',
  })
  const capability = new SpaceRuntimeCapability('delivery-test-owner-secret-0123456789abcdef')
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
    directory,
    workspace,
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

describe('bridge to platform delivery archival', () => {
  it('archives the presented file, not the other turn files', async () => {
    const harness = await start()
    await writeFile(join(harness.workspace, 'final.zip'), Buffer.from('final-bytes'))
    await writeFile(join(harness.workspace, 'scratch.txt'), Buffer.from('scratch'))
    const outcomes = await archivePresented({
      apiUrl: harness.url,
      capability: harness.token('user-a'),
      maxFileBytes: 1024 * 1024,
      timeoutMs: 5_000,
    }, 'ses-1', 7, harness.workspace, { turn: 1, callId: 'call-1', files: [{ path: 'final.zip' }] })
    expect(outcomes).toEqual([{ index: 0, ok: true }])
    expect(harness.space.assets('user-a', {}, undefined, undefined).items).toHaveLength(0)
    await harness.space.processDeliveries()
    const items = harness.space.assets('user-a', { source: 'delivery' }, undefined, undefined).items
    expect(items).toHaveLength(1)
    expect(items[0]?.name).toBe('final.zip')
    expect(items[0]?.version.sha256).toBe(sha256(Buffer.from('final-bytes')))
  })

  it('archives a chat attachment as one chat-source asset', async () => {
    const harness = await start()
    await harness.space.stageDelivery({ ownerId: 'user-a', sessionId: 'ses-1', seq: 8, itemIndex: 0, name: 'notes.txt', mime: 'text/plain', bytes: Buffer.from('notes'), source: 'chat' })
    await harness.space.processDeliveries()
    const items = harness.space.assets('user-a', { source: 'chat' }, undefined, undefined).items
    expect(items).toHaveLength(1)
    expect(items[0]?.name).toBe('notes.txt')
    expect(items[0]?.version.sha256).toBe(sha256(Buffer.from('notes')))
    const versionId = items[0]?.version.id ?? ''
    harness.space.addSelections('user-a', 'ses-2', [versionId])
    const manifest = harness.space.prepareRunInternal('user-a', { runId: 'run-chat', sessionId: 'ses-2', workspaceId: 'ws-1', generation: 1 })
    expect(manifest.map(row => row.versionId)).toEqual([versionId])
    expect(harness.space.assets('user-a', { source: 'chat' }, undefined, undefined).items).toHaveLength(1)
    expect(harness.space.sessionBindings('user-a', 'ses-2')).toHaveLength(1)
  })

  it('marks a deleted conversation origin while keeping the file downloadable', async () => {
    const harness = await start()
    await harness.space.stageDelivery({ ownerId: 'user-a', sessionId: 'ses-del', seq: 9, itemIndex: 0, name: 'deleted-source.txt', mime: 'text/plain', bytes: Buffer.from('still here'), source: 'chat' })
    await harness.space.processDeliveries()
    const asset = harness.space.assets('user-a', { source: 'chat' }, undefined, undefined).items[0]
    expect(asset).toBeDefined()
    const before = harness.space.origins('user-a', asset?.id ?? '')
    expect(before[0]?.sourceDeleted).toBe(false)
    expect(harness.space.markSessionDeletedInternal('user-a', 'ses-del')).toBe(1)
    const after = harness.space.origins('user-a', asset?.id ?? '')
    expect(after[0]?.sourceDeleted).toBe(true)
    expect(harness.space.restoreSessionInternal('user-a', 'ses-del')).toBe(1)
    expect(harness.space.origins('user-a', asset?.id ?? '')[0]?.sourceDeleted).toBe(false)
    const bytes = await harness.space.readVersionBytes('user-a', asset?.version.id ?? '')
    expect(Buffer.from(bytes.bytes).toString()).toBe('still here')
  })

  it('creates one version for a replayed event', async () => {
    const harness = await start()
    await writeFile(join(harness.workspace, 'once.zip'), Buffer.from('once'))
    const target = { apiUrl: harness.url, capability: harness.token('user-a'), maxFileBytes: 1024 * 1024, timeoutMs: 5_000 }
    const event = { turn: 1, callId: 'call-1', files: [{ path: 'once.zip' }] }
    await archivePresented(target, 'ses-1', 3, harness.workspace, event)
    await archivePresented(target, 'ses-1', 3, harness.workspace, event)
    await harness.space.processDeliveries()
    await harness.space.processDeliveries()
    expect(harness.space.assets('user-a', { source: 'delivery' }, undefined, undefined).items).toHaveLength(1)
    expect(harness.space.capabilities('user-a').quota.usedBytes).toBe(4)
  })

  it('archives the snapshot even after the source file changes', async () => {
    const harness = await start()
    const path = join(harness.workspace, 'report.zip')
    await writeFile(path, Buffer.from('delivery-time'))
    await archivePresented({
      apiUrl: harness.url,
      capability: harness.token('user-a'),
      maxFileBytes: 1024 * 1024,
      timeoutMs: 5_000,
    }, 'ses-1', 2, harness.workspace, { turn: 1, callId: 'call-1', files: [{ path: 'report.zip' }] })
    await writeFile(path, Buffer.from('overwritten-later'))
    await harness.space.processDeliveries()
    const item = harness.space.assets('user-a', {}, undefined, undefined).items[0]
    expect(item).toBeDefined()
    const download = await harness.space.download({ ownerId: 'user-a', sessionId: 'check', requestId: 'req' }, item?.version.id ?? '')
    const chunks: Buffer[] = []
    for await (const chunk of download.stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
    expect(Buffer.concat(chunks).toString()).toBe('delivery-time')
  })

  it('reports a failed staging request without creating an asset', async () => {
    const harness = await start()
    await writeFile(join(harness.workspace, 'denied.zip'), Buffer.from('denied'))
    const outcomes = await archivePresented({
      apiUrl: 'http://127.0.0.1:1',
      capability: harness.token('user-a'),
      maxFileBytes: 1024 * 1024,
      timeoutMs: 500,
    }, 'ses-1', 2, harness.workspace, { turn: 1, callId: 'call-1', files: [{ path: 'denied.zip' }] })
    expect(outcomes[0]?.ok).toBe(false)
    expect(harness.space.assets('user-a', {}, undefined, undefined).items).toHaveLength(0)
  })

  it('keeps snapshots readable for the failure path', async () => {
    const harness = await start()
    await writeFile(join(harness.workspace, 'retry.zip'), Buffer.from('retry'))
    await archivePresented({
      apiUrl: harness.url,
      capability: harness.token('user-a'),
      maxFileBytes: 1024 * 1024,
      timeoutMs: 5_000,
    }, 'ses-1', 4, harness.workspace, { turn: 1, callId: 'call-1', files: [{ path: 'retry.zip' }] })
    expect(harness.space.deliveryStatus('user-a', 'ses-1', 4, 0)?.state).toBe('pending')
    const status = harness.space.deliveryStatus('user-a', 'ses-1', 4, 0)
    expect(status?.eventKey).toBeDefined()
    const snapshot = harness.space.blobs.snapshotPath(status?.eventKey ?? '')
    expect((await readFile(snapshot)).toString()).toBe('retry')
  })
})
