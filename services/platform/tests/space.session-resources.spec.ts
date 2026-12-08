/**
 * Conversation resources aggregation tests.
 *
 * The read-only projection groups trusted archival rows per owner and
 * conversation: formal deliveries are outputs; chat uploads, explicit session
 * bindings, and prepared run manifests are sources; unconsumed selections are
 * drafts. These cases pin the role rules, event deduplication, fixed versions,
 * draft promotion, prepared-not-read evidence, dual roles, and keyset paging.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.session-resources
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SpaceService } from '../src/space/service.ts'
import { encodeSessionResourceCursor } from '../src/space/session-resources.ts'
import { actor, openTestSpace, upload, type TestSpace } from './space.support.ts'

/** One opened space with a registered conversation scope. */
async function space(): Promise<TestSpace> {
  return openTestSpace()
}

/**
 * Stage and archive one event through the durable delivery outbox.
 * @param test - opened space.
 * @param input - conversation, coordinates, source role, name, and bytes.
 */
async function archive(test: TestSpace, input: {
  readonly sessionId: string
  readonly seq: number
  readonly itemIndex?: number
  readonly name: string
  readonly bytes: Uint8Array
  readonly source: 'chat' | 'delivery'
}): Promise<void> {
  await test.service.stageDelivery({
    ownerId: 'user-a',
    sessionId: input.sessionId,
    seq: input.seq,
    itemIndex: input.itemIndex ?? 0,
    name: input.name,
    mime: 'application/zip',
    bytes: input.bytes,
    source: input.source,
  })
  await drain(test.service)
}

/**
 * Run archival passes until no due row remains.
 * @param service - opened service.
 */
async function drain(service: SpaceService): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    const result = await service.processDeliveries()
    if (result.processed === 0 && result.requeued === 0 && result.failed === 0) return
  }
  throw new Error('outbox did not drain')
}

/**
 * Read the complete default resources view for one conversation.
 * @param test - opened space.
 * @param sessionId - conversation id.
 * @returns the view.
 */
async function viewOf(test: TestSpace, sessionId = 'ses-1') {
  return test.service.sessionResources(actor('user-a'), sessionId, { role: 'all', limit: 50 })
}

describe('conversation resources aggregation', () => {
  it('lists a chat upload as a source and not as an output', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 1, name: 'A.zip', source: 'chat', bytes: Buffer.from('chat-a') })
    const view = await viewOf(test)
    expect(view.outputs.items).toHaveLength(0)
    expect(view.sources.items).toHaveLength(1)
    const item = view.sources.items[0]
    expect(item).toMatchObject({ role: 'source', kind: 'chat', name: 'A.zip', status: 'ready' })
    expect(item?.versionId).not.toBeNull()
    expect(item?.evidence?.map(evidence => evidence.kind)).toEqual(['uploaded'])
    expect(item?.origin).toMatchObject({ sessionId: 'ses-1', eventSeq: 1, itemIndex: 0 })
    expect(item?.actions.download).toBe(true)
    expect(item?.actions.preview).toBe(false)
    expect(view.counts).toEqual({ outputs: 0, sources: 1, draftSources: 0 })
  })

  it('lists a formal delivery as an output and not as a source', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 2, name: 'B.zip', source: 'delivery', bytes: Buffer.from('delivery-b') })
    const view = await viewOf(test)
    expect(view.sources.items).toHaveLength(0)
    expect(view.outputs.items).toHaveLength(1)
    const item = view.outputs.items[0]
    expect(item).toMatchObject({ role: 'output', kind: 'delivery', name: 'B.zip', status: 'ready' })
    expect(item?.actions.locate).toBe(true)
    expect(item?.origin).toMatchObject({ sessionId: 'ses-1', eventSeq: 2 })
    expect(view.counts).toEqual({ outputs: 1, sources: 0, draftSources: 0 })
  })

  it('does not list an intermediate library asset that no event associated', async () => {
    const test = await space()
    await upload(test.service, 'user-a', 'scratch.txt', Buffer.from('workspace scratch'))
    const empty = await viewOf(test)
    expect(empty.outputs.items).toHaveLength(0)
    expect(empty.sources.items).toHaveLength(0)
    expect(empty.draftSources.items).toHaveLength(0)
  })

  it('keeps two same-name publications as independent events and versions', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 10, name: 'same.zip', source: 'delivery', bytes: Buffer.from('first') })
    await archive(test, { sessionId: 'ses-1', seq: 11, name: 'same.zip', source: 'delivery', bytes: Buffer.from('second') })
    const view = await viewOf(test)
    expect(view.outputs.items).toHaveLength(2)
    const [first, second] = view.outputs.items
    expect(first?.name).toBe('same.zip')
    expect(second?.name).toBe('same.zip')
    expect(first?.resourceId).not.toBe(second?.resourceId)
    expect(first?.versionId).not.toBe(second?.versionId)
    expect(first?.sha256).not.toBe(second?.sha256)
  })

  it('keeps one row when the same archival event is replayed', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 20, name: 'once.zip', source: 'delivery', bytes: Buffer.from('once') })
    const replay = await test.service.stageDelivery({
      ownerId: 'user-a', sessionId: 'ses-1', seq: 20, itemIndex: 0, name: 'once.zip', mime: 'application/zip',
      bytes: Buffer.from('once'), source: 'delivery',
    })
    expect(replay.created).toBe(false)
    await drain(test.service)
    const view = await viewOf(test)
    expect(view.outputs.items).toHaveLength(1)
    expect(view.counts.outputs).toBe(1)
  })

  it('keeps the archived fixed version after the asset latest pointer moves', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 30, name: 'fixed.zip', source: 'delivery', bytes: Buffer.from('v1-bytes') })
    const before = (await viewOf(test)).outputs.items[0]
    if (before?.assetId === null || before?.assetId === undefined || before.versionId === null) throw new Error('missing archived output')
    await upload(test.service, 'user-a', 'fixed.zip', Buffer.from('v2-bytes'), { assetId: before.assetId, baseVersionId: before.versionId })
    const after = (await viewOf(test)).outputs.items[0]
    expect(after?.versionId).toBe(before.versionId)
    expect(after?.sha256).toBe(before.sha256)
  })

  it('reports selections as drafts until a run consumes them', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'draft.zip', Buffer.from('draft'))
    test.service.addSelections('user-a', 'ses-1', [item.versionId])
    const drafted = await viewOf(test)
    expect(drafted.sources.items).toHaveLength(0)
    expect(drafted.draftSources.items).toHaveLength(1)
    expect(drafted.draftSources.items[0]).toMatchObject({ kind: 'selection', status: 'pending', versionId: item.versionId })
    expect(drafted.counts).toEqual({ outputs: 0, sources: 0, draftSources: 1 })
    test.service.prepareRunInternal('user-a', { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    const promoted = await viewOf(test)
    expect(promoted.draftSources.items).toHaveLength(0)
    expect(promoted.sources.items).toHaveLength(1)
    expect(promoted.sources.items[0]?.evidence?.map(evidence => evidence.kind)).toEqual(['submitted', 'prepared'])
    expect(promoted.counts).toEqual({ outputs: 0, sources: 1, draftSources: 0 })
  })

  it('reports a project run input as prepared and never as read', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'project.zip', Buffer.from('project'))
    await test.service.bindProject(actor('user-a'), 'proj-1', item.assetId, item.versionId)
    const before = await viewOf(test, 'ses-2')
    expect(before.sources.items).toHaveLength(0)
    test.service.prepareRunInternal('user-a', { runId: 'run-p', sessionId: 'ses-2', workspaceId: 'ws-1', generation: 1, projectId: 'proj-1' })
    const after = await viewOf(test, 'ses-2')
    expect(after.sources.items).toHaveLength(1)
    const source = after.sources.items[0]
    expect(source).toMatchObject({ kind: 'project-prepared', versionId: item.versionId })
    expect(source?.evidence).toHaveLength(1)
    expect(source?.evidence?.[0]).toMatchObject({ kind: 'prepared', runId: 'run-p' })
    expect(source?.evidence?.some(evidence => evidence.kind === 'read')).toBe(false)
    expect(source?.actions.detach).toBe(false)
  })

  it('lists one version as both an output and a source after explicit reuse', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 40, name: 'dual.zip', source: 'delivery', bytes: Buffer.from('dual') })
    const output = (await viewOf(test)).outputs.items[0]
    if (output?.assetId === null || output?.assetId === undefined || output.versionId === null) throw new Error('missing archived output')
    await test.service.bindSession(actor('user-a'), 'ses-1', output.assetId, output.versionId)
    const view = await viewOf(test)
    expect(view.outputs.items).toHaveLength(1)
    expect(view.sources.items).toHaveLength(1)
    expect(view.sources.items[0]?.versionId).toBe(output.versionId)
    expect(view.sources.items[0]?.evidence?.map(evidence => evidence.kind)).toEqual(['submitted'])
  })

  it('pages 120 sources without duplicates or gaps and searches by index', async () => {
    const test = await space()
    for (let index = 0; index < 120; index += 1) {
      await test.service.stageDelivery({
        ownerId: 'user-a', sessionId: 'ses-1', seq: index, itemIndex: 0,
        name: `page-${String(index).padStart(3, '0')}.zip`, mime: 'application/zip',
        bytes: Buffer.from(`page-${String(index)}`), source: 'chat',
      })
    }
    await drain(test.service)
    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 3; page += 1) {
      const view: Awaited<ReturnType<SpaceService['sessionResources']>> = await test.service.sessionResources(actor('user-a'), 'ses-1', {
        role: 'source',
        limit: 50,
        ...(cursor === undefined ? {} : { sourceCursor: cursor }),
      })
      expect(view.counts.sources).toBe(120)
      for (const item of view.sources.items) seen.push(item.resourceId)
      cursor = view.sources.nextCursor ?? undefined
    }
    expect(seen).toHaveLength(120)
    expect(new Set(seen).size).toBe(120)
    expect(cursor).toBeUndefined()
    const plan = test.service.sessionResourceQueryPlan('user-a', 'ses-1')
    for (const role of [plan.outputs, plan.sources, plan.drafts]) {
      for (const detail of role) {
        for (const table of ['space_outbox', 'space_bindings', 'space_run_inputs', 'space_selections', 'space_assets']) {
          if (detail.includes(`SCAN ${table}`)) throw new Error(`full scan of ${table}: ${detail}`)
        }
      }
    }
  })

  it('refuses a cursor minted for another owner or conversation', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 50, name: 'one.zip', source: 'chat', bytes: Buffer.from('one') })
    await archive(test, { sessionId: 'ses-1', seq: 51, name: 'two.zip', source: 'chat', bytes: Buffer.from('two') })
    const first = await test.service.sessionResources(actor('user-a'), 'ses-1', { role: 'source', limit: 1 })
    const cursor = first.sources.nextCursor
    if (cursor === null) throw new Error('missing cursor')
    await expect(test.service.sessionResources(actor('user-a'), 'ses-2', { role: 'source', limit: 1, sourceCursor: cursor }))
      .rejects.toMatchObject({ code: 'invalid-request' })
    const forged = encodeSessionResourceCursor({ ownerId: 'user-b', sessionId: 'ses-1', role: 'source', createdAt: '2026-01-01T00:00:00.000Z', key: 'ver_x' })
    await expect(test.service.sessionResources(actor('user-a'), 'ses-1', { role: 'source', limit: 1, sourceCursor: forged }))
      .rejects.toMatchObject({ code: 'invalid-request' })
  })
})

describe('conversation grant revocation', () => {
  it('revokes every grant of one fixed version while keeping the archived output', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 1, name: 'granted.zip', source: 'delivery', bytes: Buffer.from('granted') })
    const before = await viewOf(test)
    const output = before.outputs.items[0]
    if (output?.versionId === null || output?.versionId === undefined) throw new Error('missing output version')
    await test.service.bindSession(actor('user-a'), 'ses-1', output.assetId ?? '', output.versionId)
    expect((await viewOf(test)).sources.items).toHaveLength(1)
    const revoked = await test.service.revokeSessionVersion(actor('user-a'), 'ses-1', output.versionId)
    expect(revoked).toEqual({ revoked: 1, projectGrants: 0 })
    const after = await viewOf(test)
    expect(after.sources.items).toHaveLength(0)
    expect(after.outputs.items).toHaveLength(1)
    expect(after.outputs.items[0]?.versionId).toBe(output.versionId)
    await expect(test.service.revokeSessionVersion(actor('user-a'), 'ses-1', output.versionId)).rejects.toMatchObject({ code: 'not-found' })
    await expect(test.service.revokeSessionVersion(actor('user-b'), 'ses-1', output.versionId)).rejects.toMatchObject({ code: 'not-found' })
  })
})

describe('conversation resource history', () => {
  it('marks a trashed archived version unavailable and restores it without replacing bytes', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 3, name: 'kept.zip', source: 'delivery', bytes: Buffer.from('kept') })
    const before = await viewOf(test)
    const output = before.outputs.items[0]
    if (output?.assetId === null || output?.assetId === undefined) throw new Error('missing asset')
    await test.service.trashAsset(actor('user-a'), output.assetId, { detach: true })
    const trashed = await viewOf(test)
    expect(trashed.outputs.items[0]?.status).toBe('unavailable')
    expect(trashed.outputs.items[0]?.versionId).toBe(output.versionId)
    await test.service.restoreAsset(actor('user-a'), output.assetId)
    await test.service.bindSession(actor('user-a'), 'ses-1', output.assetId, output.versionId ?? '')
    const restored = await viewOf(test)
    expect(restored.outputs.items[0]?.status).toBe('ready')
    expect(restored.sources.items[0]?.status).toBe('ready')
    const stored = await test.service.readVersionBytes('user-a', output.versionId ?? '')
    expect(Buffer.from(stored.bytes).toString()).toBe('kept')
  })

  it('keeps the index after the transient staging snapshot is gone and separates conversation boundaries', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 7, name: 'one.zip', source: 'delivery', bytes: Buffer.from('one') })
    await archive(test, { sessionId: 'ses-2', seq: 7, name: 'two.zip', source: 'delivery', bytes: Buffer.from('two') })
    const first = await viewOf(test, 'ses-1')
    const second = await viewOf(test, 'ses-2')
    expect(first.outputs.items.map(item => item.name)).toEqual(['one.zip'])
    expect(second.outputs.items.map(item => item.name)).toEqual(['two.zip'])
    const snapshots = await readdir(join(test.directory, 'space', 'snapshots'), { withFileTypes: true }).catch(() => [])
    expect(snapshots.filter(entry => entry.isFile())).toHaveLength(0)
    expect(first.outputs.items[0]?.versionId).not.toBe(second.outputs.items[0]?.versionId)
  })
})

describe('fork resource inheritance', () => {
  it('copies only the fixed versions inside the cut and is idempotent', async () => {
    const test = await space()
    await archive(test, { sessionId: 'ses-1', seq: 1, name: 'before.zip', source: 'delivery', bytes: Buffer.from('before') })
    await archive(test, { sessionId: 'ses-1', seq: 3, name: 'after.zip', source: 'delivery', bytes: Buffer.from('after') })
    const parent = await viewOf(test, 'ses-1')
    const before = parent.outputs.items.find(item => item.name === 'before.zip')
    const after = parent.outputs.items.find(item => item.name === 'after.zip')
    if (before?.versionId === null || before?.versionId === undefined || after?.versionId === null || after?.versionId === undefined) throw new Error('missing outputs')
    await test.service.bindSession(actor('user-a'), 'ses-1', before.assetId ?? '', before.versionId)
    const inherited = await test.service.inheritSessionResources('user-a', 'ses-fork', 'ses-1', 2)
    expect(inherited).toEqual({ outputs: 1, sources: 1, bindings: 1 })
    const child = await viewOf(test, 'ses-fork')
    expect(child.outputs.items.map(item => item.name)).toEqual(['before.zip'])
    expect(child.outputs.items[0]?.versionId).toBe(before.versionId)
    expect(child.outputs.items[0]?.sha256).toBe(before.sha256)
    expect(child.sources.items.map(item => item.versionId)).toEqual([before.versionId])
    expect(child.outputs.items.some(item => item.versionId === after.versionId)).toBe(false)
    const stored = await test.service.readVersionBytes('user-a', child.outputs.items[0]?.versionId ?? '')
    expect(Buffer.from(stored.bytes).toString()).toBe('before')
    const again = await test.service.inheritSessionResources('user-a', 'ses-fork', 'ses-1', 2)
    expect(again).toEqual({ outputs: 0, sources: 0, bindings: 0 })
    expect((await viewOf(test, 'ses-fork')).counts.outputs).toBe(1)
    expect((await viewOf(test, 'ses-1')).counts.outputs).toBe(2)
  })
})
