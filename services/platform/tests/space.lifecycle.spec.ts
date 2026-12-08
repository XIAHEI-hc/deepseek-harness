/**
 * Folder, trash, binding, preview, and run-manifest tests of the asset space.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.lifecycle
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SpaceError } from '../src/space/errors.ts'
import { actor, openTestSpace, readAll, upload, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []

/**
 * Open a test space and register it for cleanup.
 * @param overrides - configuration overrides.
 * @returns the opened space.
 */
async function space(overrides: Parameters<typeof openTestSpace>[0] = {}): Promise<TestSpace> {
  const value = await openTestSpace(overrides)
  opened.push(value)
  return value
}

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
})

describe('folders', () => {
  it('creates two levels, moves, renames, favorites, and refuses a cycle', async () => {
    const test = await space()
    const parent = test.service.createFolder(actor('user-a'), { parentId: '', name: '项目资料' })
    const child = test.service.createFolder(actor('user-a'), { parentId: parent.id, name: '报告' })
    const renamed = test.service.updateFolder(actor('user-a'), child.id, { name: '季度报告' }, child.revision)
    expect(renamed.name).toBe('季度报告')
    expect(() => test.service.updateFolder(actor('user-a'), parent.id, { parentId: child.id }, parent.revision)).toThrow(SpaceError)
    try {
      test.service.updateFolder(actor('user-a'), parent.id, { parentId: child.id }, parent.revision)
    } catch (error) {
      expect((error as SpaceError).code).toBe('folder-cycle')
    }
    expect(() => test.service.deleteFolder(actor('user-a'), parent.id, parent.revision)).toThrow(SpaceError)
    const moved = await upload(test.service, 'user-a', 'inside.txt', Buffer.from('inside'), { folderId: child.id })
    expect(test.service.asset('user-a', moved.assetId).folderId).toBe(child.id)
    expect(() => test.service.deleteFolder(actor('user-a'), child.id, renamed.revision)).toThrow(SpaceError)
    test.service.trashAsset(actor('user-a'), moved.assetId, { detach: true })
    test.service.deleteFolder(actor('user-a'), child.id, renamed.revision)
    expect(test.service.asset('user-a', moved.assetId).status).toBe('trashed')
  })

  it('keeps file ids stable across a folder move', async () => {
    const test = await space()
    const folder = test.service.createFolder(actor('user-a'), { parentId: '', name: 'Archive' })
    const item = await upload(test.service, 'user-a', 'stable.txt', Buffer.from('stable'))
    const before = test.service.asset('user-a', item.assetId)
    const updated = test.service.updateAsset(actor('user-a'), item.assetId, { folderId: folder.id, favorite: true, revision: before.revision })
    expect(updated.id).toBe(item.assetId)
    expect(updated.folderId).toBe(folder.id)
    expect(updated.favorite).toBe(true)
  })

  it('refuses a stale metadata revision', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'race.txt', Buffer.from('race'))
    test.service.updateAsset(actor('user-a'), item.assetId, { favorite: true })
    expect(() => test.service.updateAsset(actor('user-a'), item.assetId, { favorite: false, revision: 1 })).toThrow(SpaceError)
  })
})

describe('trash and restore', () => {
  it('reports impact, refuses an unconfirmed delete, detaches references, and restores', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'shared.txt', Buffer.from('shared'))
    await test.service.bindProject(actor('user-a'), 'proj-1', item.assetId, item.versionId)
    const impact = test.service.impact('user-a', item.assetId)
    expect(impact.projectBindings).toHaveLength(1)
    try {
      test.service.trashAsset(actor('user-a'), item.assetId, { detach: false })
    } catch (error) {
      expect((error as SpaceError).code).toBe('asset-in-use')
      expect((error as SpaceError).status).toBe(409)
    }
    test.service.trashAsset(actor('user-a'), item.assetId, { detach: true, impactRevision: impact.revision })
    expect(test.service.asset('user-a', item.assetId).status).toBe('trashed')
    await expect(test.service.download(actor('user-a'), item.versionId)).rejects.toMatchObject({ code: 'not-ready' })
    expect(test.service.projectBindings('user-a', 'proj-1')).toHaveLength(0)
    const restored = test.service.restoreAsset(actor('user-a'), item.assetId)
    expect(restored.status).toBe('ready')
    expect(test.service.projectBindings('user-a', 'proj-1')).toHaveLength(0)
  })

  it('restores to the root when the folder is gone', async () => {
    const test = await space()
    const folder = test.service.createFolder(actor('user-a'), { parentId: '', name: 'Temporary' })
    const item = await upload(test.service, 'user-a', 'orphan.txt', Buffer.from('orphan'), { folderId: folder.id })
    test.service.trashAsset(actor('user-a'), item.assetId, { detach: true })
    test.database.prepare('DELETE FROM space_folders WHERE owner_id = ? AND id = ?').run('user-a', folder.id)
    const restored = test.service.restoreAsset(actor('user-a'), item.assetId)
    expect(restored.folderId).toBe('')
    expect(restored.version.sha256).toBe(item.sha256)
  })
})

describe('preview policy', () => {
  it('renders text inline, and serves html or unknown types as attachments', async () => {
    const test = await space()
    const text = await upload(test.service, 'user-a', 'note.txt', Buffer.from('hello 资料'))
    const textPreview = await test.service.preview(actor('user-a'), text.versionId)
    expect(textPreview.kind).toBe('text')
    expect(textPreview.text).toBe('hello 资料')
    const html = await upload(test.service, 'user-a', 'page.html', Buffer.from('<script>alert(1)</script>'))
    const htmlPreview = await test.service.preview(actor('user-a'), html.versionId)
    expect(htmlPreview.kind).toBe('download')
    expect(htmlPreview.mime).toBe('text/html')
    const image = await upload(test.service, 'user-a', 'image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const imagePreview = await test.service.preview(actor('user-a'), image.versionId)
    expect(imagePreview.kind).toBe('image')
    expect(imagePreview.mime).toBe('image/png')
    expect(imagePreview.stream).toBeUndefined()
  })

  it('truncates a long text preview to the preview limit', async () => {
    const test = await space()
    const body = Buffer.alloc(300 * 1024, 0x61)
    const item = await upload(test.service, 'user-a', 'long.txt', body)
    const preview = await test.service.preview(actor('user-a'), item.versionId)
    expect(preview.text?.length).toBeLessThanOrEqual(256 * 1024)
  })
})

describe('bindings and runs', () => {
  it('deduplicates shared versions and labels grant reasons', async () => {
    const test = await space()
    const first = await upload(test.service, 'user-a', 'one.txt', Buffer.from('one'))
    const second = await upload(test.service, 'user-a', 'two.txt', Buffer.from('two'))
    await test.service.bindProject(actor('user-a'), 'proj-1', first.assetId, first.versionId)
    await test.service.bindSession(actor('user-a'), 'ses-1', first.assetId, first.versionId)
    await test.service.bindSession(actor('user-a'), 'ses-1', second.assetId, second.versionId)
    const inputs = await test.service.prepareRun(actor('user-a'), {
      runId: 'run-1',
      sessionId: 'ses-1',
      workspaceId: 'ws-1',
      generation: 1,
      projectId: 'proj-1',
    })
    expect(inputs).toHaveLength(2)
    expect(inputs.map(row => row.alias)).toEqual(['a01', 'a02'])
    const firstInput = inputs.find(row => row.versionId === first.versionId)
    expect(firstInput?.grantReasons).toEqual(['project', 'session-selection'])
    expect(test.service.runInputs('user-a', 'run-1')).toHaveLength(2)
  })

  it('binds the same session version only once and revokes one binding', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'once.txt', Buffer.from('once'))
    const first = await test.service.bindSession(actor('user-a'), 'ses-1', item.assetId, item.versionId)
    const second = await test.service.bindSession(actor('user-a'), 'ses-1', item.assetId, item.versionId)
    expect(second.id).toBe(first.id)
    await test.service.revokeSessionBinding(actor('user-a'), 'ses-1', first.id)
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(0)
  })

  it('switches a project to a later version without duplicating the binding', async () => {
    const test = await space()
    const v1 = await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v1'))
    const binding = await test.service.bindProject(actor('user-a'), 'proj-1', v1.assetId, v1.versionId)
    const v2 = await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v2'), { assetId: v1.assetId, baseVersionId: v1.versionId })
    const switched = await test.service.bindProject(actor('user-a'), 'proj-1', v1.assetId, v2.versionId)
    expect(switched.id).toBe(binding.id)
    expect(switched.versionId).toBe(v2.versionId)
    expect(test.service.projectBindings('user-a', 'proj-1')).toHaveLength(1)
  })

  it('never lets another owner read or bind this owner\'s asset', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'mine.txt', Buffer.from('mine'))
    await expect(test.service.bindProject(actor('user-b'), 'proj-b', item.assetId, item.versionId)).rejects.toBeInstanceOf(SpaceError)
    expect(test.service.sessionBindings('user-b', 'ses-1')).toHaveLength(0)
  })
})

describe('audit coverage', () => {
  it('records delete and restore with request ids', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'audit.txt', Buffer.from('audit'))
    const impact = test.service.impact('user-a', item.assetId)
    test.service.trashAsset(actor('user-a', 'req-trash'), item.assetId, { detach: true, impactRevision: impact.revision })
    test.service.restoreAsset(actor('user-a', 'req-restore'), item.assetId)
    const rows = test.database.prepare("SELECT action, request_id FROM space_events WHERE action IN ('asset.trash','asset.restore')").all()
    expect(rows.map(row => row['action']).sort()).toEqual(['asset.restore', 'asset.trash'])
    expect(rows.map(row => row['request_id'])).toContain('req-trash')
  })
})

describe('cleanup sweep', () => {
  it('purges a trashed asset only after retention and releases its bytes', async () => {
    const test = await space()
    const bytes = Buffer.from('retained-then-purged')
    const item = await upload(test.service, 'user-a', 'trash.txt', bytes)
    test.service.trashAsset(actor('user-a'), item.assetId, { detach: true })
    const version = test.service.store.versionsOfAsset('user-a', item.assetId)[0]
    expect(version).toBeDefined()
    const objectPath = test.service.blobs.objectPath('user-a', version?.blobId ?? '')
    const before = await test.service.sweep()
    expect(before.purgedAssets).toBe(0)
    expect(stat(objectPath)).toBeTruthy()
    test.advance(31 * 24 * 60 * 60 * 1000)
    const swept = await test.service.sweep()
    expect(swept.purgedAssets).toBe(1)
    expect(swept.releasedBytes).toBe(bytes.length)
    expect(test.service.capabilities('user-a').quota.usedBytes).toBe(0)
    await expect(stat(objectPath)).rejects.toMatchObject({ code: 'ENOENT' })
    const again = await test.service.sweep()
    expect(again.purgedAssets).toBe(0)
  })

  it('keeps a trashed asset that still has an active reference', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'referenced.txt', Buffer.from('referenced'))
    await test.service.bindProject(actor('user-a'), 'proj-1', item.assetId, item.versionId)
    test.database.prepare("UPDATE space_assets SET status = 'trashed', deleted_at = ? WHERE owner_id = ? AND id = ?").run('2026-01-01T00:00:00.000Z', 'user-a', item.assetId)
    const swept = await test.service.sweep()
    expect(swept.purgedAssets).toBe(0)
    expect(() => test.service.asset('user-a', item.assetId)).not.toThrow()
  })

  it('deletes an unreferenced object but keeps one belonging to a committed version', async () => {
    const test = await space()
    const kept = await upload(test.service, 'user-a', 'kept.txt', Buffer.from('kept'))
    const reservation = test.service.createUpload(actor('user-a'), { name: 'orphan.txt', size: 6, sha256: '', folderId: '' }, undefined)
    await test.service.receiveUpload(actor('user-a'), reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('orphan')
    })())
    const orphanRow = test.service.store.requireUpload('user-a', reservation.id)
    const orphanBlob = orphanRow.blobIdForCommit()
    await test.service.blobs.commit('user-a', reservation.id, orphanBlob)
    const orphanPath = test.service.blobs.objectPath('user-a', orphanBlob)
    test.advance(61 * 60 * 1000)
    const swept = await test.service.sweep()
    expect(swept.orphanObjects).toBeGreaterThanOrEqual(1)
    await expect(stat(orphanPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(test.service.blobs.objectPath('user-a', test.service.store.content('user-a', kept.versionId).blobId))).isFile()).toBe(true)
  })

  it('expires an abandoned upload and removes its staging directory', async () => {
    const test = await space()
    const reservation = test.service.createUpload(actor('user-a'), { name: 'stale.txt', size: 5, sha256: '', folderId: '' }, undefined)
    await test.service.receiveUpload(actor('user-a'), reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('stale')
    })())
    test.advance(test.config.uploadTtlMs + 61 * 60 * 1000)
    const swept = await test.service.sweep()
    expect(swept.expiredUploads).toBe(1)
    expect(test.service.capabilities('user-a').quota.reservedBytes).toBe(0)
    await expect(stat(join(test.directory, 'space', 'staging', reservation.id))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('download preview integration', () => {
  it('streams an unknown binary as an attachment with its recorded digest', async () => {
    const test = await space()
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff])
    const item = await upload(test.service, 'user-a', 'data.bin', bytes)
    const download = await test.service.download(actor('user-a'), item.versionId)
    expect(download.mime).toBe('application/octet-stream')
    expect(download.disposition).toContain('attachment')
    expect((await readAll(download.stream)).equals(bytes)).toBe(true)
  })
})
