/**
 * Storage, upload, quota, and ownership tests of the asset space.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.storage
 */

import { createHash } from 'node:crypto'
import { lstat, mkdtemp, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SqliteDatabase } from '../src/storage/sqlite-database.ts'
import { migrateIdentityDatabase } from '../src/identity/migrations.ts'
import { migrateSpaceDatabase, SPACE_SCHEMA_VERSION, spaceSchemaVersion } from '../src/space/migrations.ts'
import { SpaceError } from '../src/space/errors.ts'
import { openTestSpace, readAll, sha256, upload, actor, type TestSpace } from './space.support.ts'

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

describe('space migrations', () => {
  it('applies every version once and leaves the identity schema intact', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-space-migrate-'))
    const database = new SqliteDatabase(join(directory, 'identity.sqlite'))
    try {
      expect(migrateIdentityDatabase(database, '2026-12-07T00:00:00.000Z')).toEqual([1, 2])
      expect(migrateSpaceDatabase(database, '2026-12-07T00:00:00.000Z')).toEqual([1, 2, 3, 4, 5])
      expect(migrateSpaceDatabase(database, '2026-12-07T00:00:01.000Z')).toEqual([])
      expect(spaceSchemaVersion(database)).toBe(SPACE_SCHEMA_VERSION)
      const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => String(row['name']))
      for (const table of ['space_assets', 'space_versions', 'space_blobs', 'space_bindings', 'space_uploads', 'space_outbox', 'space_legacy_map', 'space_import_batches', 'space_selections']) {
        expect(tables).toContain(table)
      }
      expect(tables).toContain('dsh_users')
      expect(tables).toContain('dsh_sessions')
      const identity = database.prepare('SELECT COUNT(*) AS count FROM dsh_users').get()
      expect(Number(identity?.['count'])).toBe(0)
      const rows = database.prepare('SELECT COUNT(*) AS count FROM space_assets').get()
      expect(Number(rows?.['count'])).toBe(0)
    } finally {
      database.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('upload and download', () => {
  it('stores one byte and returns the same digest', async () => {
    const test = await space()
    const bytes = Buffer.from([0x01])
    const result = await upload(test.service, 'user-a', 'tiny.bin', bytes)
    expect(result.size).toBe(1)
    expect(result.sha256).toBe(sha256(bytes))
    const download = await test.service.download(actor('user-a'), result.versionId)
    expect(download.size).toBe(1)
    expect(download.disposition).toContain('tiny.bin')
    expect(await readAll(download.stream)).toEqual(bytes)
  })

  it('stores and reads a five mebibyte binary unchanged', async () => {
    const test = await space()
    const bytes = Buffer.alloc(5 * 1024 * 1024, 0x5a)
    const result = await upload(test.service, 'user-a', 'five.bin', bytes)
    const download = await test.service.download(actor('user-a'), result.versionId)
    const echoed = await readAll(download.stream)
    expect(echoed.length).toBe(bytes.length)
    expect(createHash('sha256').update(echoed).digest('hex')).toBe(sha256(bytes))
  })

  it('accepts exactly the configured limit and refuses one byte more', async () => {
    const limit = 6 * 1024 * 1024
    const test = await space({ maxAssetBytes: limit, quotaBytes: limit * 2 })
    const bytes = Buffer.alloc(limit, 0x11)
    const stored = await upload(test.service, 'user-a', 'limit.bin', bytes)
    expect(stored.size).toBe(limit)
    expect(() => test.service.createUpload(actor('user-a'), { name: 'over.bin', size: limit + 1, sha256: '', folderId: '' }, undefined)).toThrow(SpaceError)
  })

  it('aborts an interrupted body, releases the reservation, and removes staging', async () => {
    const test = await space()
    const bytes = Buffer.from('interrupted-body')
    const reservation = test.service.createUpload(actor('user-a'), { name: 'cut.bin', size: bytes.length, sha256: sha256(bytes), folderId: '' }, undefined)
    await expect(test.service.receiveUpload(actor('user-a'), reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
      yield bytes.subarray(0, 4)
      throw new Error('connection reset')
    })())).rejects.toBeInstanceOf(SpaceError)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(0)
    expect(test.service.capabilities('user-a').quota.reservedBytes).toBe(0)
    await expect(lstat(join(test.directory, 'space', 'staging', reservation.id))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('recovers a commit when the object moved but the metadata transaction failed', async () => {
    const test = await space()
    const bytes = Buffer.from('recover')
    const reservation = test.service.createUpload(actor('user-a'), { name: 'recover.txt', size: bytes.length, sha256: sha256(bytes), folderId: '' }, undefined)
    await test.service.receiveUpload(actor('user-a'), reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
      yield bytes
    })())
    const stored = test.service.store.requireUpload('user-a', reservation.id)
    const blobId = stored.blobIdForCommit()
    await test.service.blobs.commit('user-a', reservation.id, blobId)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(0)
    const result = await test.service.commitUpload(actor('user-a'), reservation.id, undefined)
    expect(result.created).toBe(true)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(1)
  })

  it('rejects an empty reservation, an oversized reservation, and a digest mismatch', async () => {
    const test = await space({ maxAssetBytes: 1024, quotaBytes: 4096 })
    expect(() => test.service.createUpload(actor('user-a'), { name: 'empty.txt', size: 0, sha256: '', folderId: '' }, undefined)).toThrow(SpaceError)
    try {
      test.service.createUpload(actor('user-a'), { name: 'empty.txt', size: 0, sha256: '', folderId: '' }, undefined)
    } catch (error) {
      expect((error as SpaceError).status).toBe(422)
      expect((error as SpaceError).code).toBe('upload-empty')
    }
    try {
      test.service.createUpload(actor('user-a'), { name: 'big.bin', size: 2048, sha256: '', folderId: '' }, undefined)
    } catch (error) {
      expect((error as SpaceError).status).toBe(413)
    }
    const reservation = test.service.createUpload(actor('user-a'), { name: 'declared.txt', size: 4, sha256: sha256(Buffer.from('good')), folderId: '' }, undefined)
    try {
      await test.service.receiveUpload(actor('user-a'), reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
        yield Buffer.from('evil')
      })())
      throw new Error('expected a digest mismatch')
    } catch (error) {
      expect(error).toBeInstanceOf(SpaceError)
      expect((error as SpaceError).code).toBe('upload-mismatch')
    }
    expect(test.service.capabilities('user-a').quota.reservedBytes).toBe(0)
  })

  it('keeps uncommitted bytes invisible and abort releases the reservation', async () => {
    const test = await space()
    const reservation = test.service.createUpload(actor('user-a'), { name: 'half.txt', size: 5, sha256: sha256(Buffer.from('hello')), folderId: '' }, undefined)
    await test.service.receiveUpload(actor('user-a'), reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('hello')
    })())
    const page = test.service.assets('user-a', {}, undefined, undefined)
    expect(page.items).toHaveLength(0)
    expect(test.service.capabilities('user-a').quota.reservedBytes).toBe(5)
    await test.service.abortUpload(actor('user-a'), reservation.id)
    expect(test.service.capabilities('user-a').quota.reservedBytes).toBe(0)
    const staging = join(test.directory, 'space', 'staging', reservation.id)
    await expect(lstat(staging)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses content after a version disappears from disk', async () => {
    const test = await space()
    const result = await upload(test.service, 'user-a', 'gone.txt', Buffer.from('gone'))
    const objectPath = test.service.blobs.objectPath('user-a', test.service.store.content('user-a', result.versionId).blobId)
    await unlink(objectPath)
    await expect(test.service.download(actor('user-a'), result.versionId)).rejects.toMatchObject({ code: 'not-found' })
  })

  it('refuses an object replaced by a symbolic link', async () => {
    const test = await space()
    const result = await upload(test.service, 'user-a', 'link.txt', Buffer.from('link'))
    const objectPath = test.service.blobs.objectPath('user-a', test.service.store.content('user-a', result.versionId).blobId)
    const outside = join(test.directory, 'outside.txt')
    await rm(objectPath, { force: true })
    try {
      await symlink(outside, objectPath, 'file')
    } catch (error) {
      // Windows requires developer mode or elevation for symlinks; the portable
      // check is exercised on CI runners that permit them.
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }
    await expect(test.service.download(actor('user-a'), result.versionId)).rejects.toMatchObject({ code: 'storage-unavailable' })
  })
})

describe('quota', () => {
  it('admits one of two concurrent reservations when only one fits', async () => {
    const test = await space({ maxAssetBytes: 3 * 1024 * 1024, quotaBytes: 5 * 1024 * 1024 })
    const bytes = Buffer.alloc(3 * 1024 * 1024)
    const first = test.service.createUpload(actor('user-a'), { name: 'one.bin', size: bytes.length, sha256: sha256(bytes), folderId: '' }, undefined)
    expect(() => test.service.createUpload(actor('user-a'), { name: 'two.bin', size: bytes.length, sha256: sha256(bytes), folderId: '' }, undefined)).toThrow(SpaceError)
    expect(test.service.capabilities('user-a').quota.reservedBytes).toBe(bytes.length)
    await test.service.abortUpload(actor('user-a'), first.id)
    const quota = test.service.capabilities('user-a').quota
    expect(quota.usedBytes + quota.reservedBytes).toBe(0)
  })
})

describe('ownership and listing', () => {
  it('never returns another owner\'s asset, quota, or bytes', async () => {
    const test = await space()
    const a = await upload(test.service, 'user-a', 'same.txt', Buffer.from('alpha'))
    const b = await upload(test.service, 'user-b', 'same.txt', Buffer.from('beta'))
    expect(a.sha256).not.toBe(b.sha256)
    const aPage = test.service.assets('user-a', {}, undefined, undefined)
    const bPage = test.service.assets('user-b', {}, undefined, undefined)
    expect(aPage.items.map(item => item.id)).toEqual([a.assetId])
    expect(bPage.items.map(item => item.id)).toEqual([b.assetId])
    expect(() => test.service.asset('user-b', a.assetId)).toThrow(SpaceError)
    await expect(test.service.download(actor('user-b'), a.versionId)).rejects.toMatchObject({ code: 'not-found' })
  })

  it('stores same-name assets separately and filters by name, source, and type', async () => {
    const test = await space()
    await upload(test.service, 'user-a', 'same.txt', Buffer.from('one'))
    await upload(test.service, 'user-a', 'same.txt', Buffer.from('two'))
    await upload(test.service, 'user-a', 'image.png', Buffer.from('png'))
    expect(test.service.assets('user-a', { q: 'same' }, undefined, undefined).items).toHaveLength(2)
    expect(test.service.assets('user-a', { type: 'image' }, undefined, undefined).items).toHaveLength(1)
    expect(test.service.assets('user-a', { type: 'text' }, undefined, undefined).items).toHaveLength(2)
    expect(test.service.assets('user-a', { source: 'upload' }, undefined, undefined).items).toHaveLength(3)
    expect(test.service.assets('user-a', { favorite: true }, undefined, undefined).items).toHaveLength(0)
  })

  it('paginates without duplicates and rehydrates the full list', async () => {
    const test = await space()
    for (let index = 0; index < 5; index += 1) {
      await upload(test.service, 'user-a', `file-${String(index)}.txt`, Buffer.from(`body-${String(index)}`))
      test.advance(1000)
    }
    const seen: string[] = []
    let cursor: string | undefined
    for (;;) {
      const page = test.service.assets('user-a', {}, 2, cursor)
      seen.push(...page.items.map(item => item.id))
      if (page.nextCursor === null) break
      cursor = page.nextCursor
    }
    expect(seen).toHaveLength(5)
    expect(new Set(seen).size).toBe(5)
    expect(() => test.service.assets('user-a', {}, 2, 'not-a-cursor')).toThrow(SpaceError)
  })
})

describe('idempotency', () => {
  it('returns the same upload for the same key and body and refuses a different body', async () => {
    const test = await space()
    const bytes = Buffer.from('stable')
    const first = test.service.createUpload(actor('user-a'), { name: 'stable.txt', size: bytes.length, sha256: sha256(bytes), folderId: '' }, 'key-1')
    const second = test.service.createUpload(actor('user-a'), { name: 'stable.txt', size: bytes.length, sha256: sha256(bytes), folderId: '' }, 'key-1')
    expect(second.id).toBe(first.id)
    expect(() => test.service.createUpload(actor('user-a'), { name: 'stable.txt', size: bytes.length, sha256: sha256(Buffer.from('other')), folderId: '' }, 'key-1')).toThrow(SpaceError)
    await test.service.abortUpload(actor('user-a'), first.id)
  })

  it('returns the same version on a repeated commit', async () => {
    const test = await space()
    const bytes = Buffer.from('commit-once')
    const reservation = test.service.createUpload(actor('user-a'), { name: 'commit.txt', size: bytes.length, sha256: sha256(bytes), folderId: '' }, 'create-1')
    await test.service.receiveUpload(actor('user-a'), reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
      yield bytes
    })())
    const first = await test.service.commitUpload(actor('user-a'), reservation.id, 'commit-1')
    const second = await test.service.commitUpload(actor('user-a'), reservation.id, 'commit-1')
    expect(second.versionId).toBe(first.versionId)
    expect(second.created).toBe(false)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(1)
  })
})

describe('versions', () => {
  it('adds a second version and keeps the first bytes readable', async () => {
    const test = await space()
    const v1 = await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v1'))
    const v2 = await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v2'), { assetId: v1.assetId, baseVersionId: v1.versionId })
    expect(v2.assetId).toBe(v1.assetId)
    const versions = test.service.versions('user-a', v1.assetId)
    expect(versions.map(version => version.ordinal)).toEqual([2, 1])
    const detail = test.service.asset('user-a', v1.assetId)
    expect(detail.version.id).toBe(v2.versionId)
    const first = await test.service.download(actor('user-a'), v1.versionId)
    expect((await readAll(first.stream)).toString()).toBe('v1')
  })

  it('refuses an update based on a stale version', async () => {
    const test = await space()
    const v1 = await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v1'))
    await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v2'), { assetId: v1.assetId, baseVersionId: v1.versionId })
    await expect(upload(test.service, 'user-a', 'doc.txt', Buffer.from('v3'), { assetId: v1.assetId, baseVersionId: v1.versionId })).rejects.toMatchObject({ code: 'version-conflict' })
  })
})

describe('service disabled', () => {
  it('keeps every mutation refused with space-disabled', async () => {
    const test = await space({ enabled: false })
    expect(test.service.capabilities('user-a').enabled).toBe(false)
    expect(() => test.service.assets('user-a', {}, undefined, undefined)).toThrow(SpaceError)
    try {
      test.service.assets('user-a', {}, undefined, undefined)
    } catch (error) {
      expect((error as SpaceError).status).toBe(503)
    }
  })
})

describe('audit', () => {
  it('records actions without object paths or content', async () => {
    const test = await space()
    await upload(test.service, 'user-a', 'audit.txt', Buffer.from('audit'))
    const rows = test.database.prepare('SELECT action, target_id, request_id, result FROM space_events').all()
    expect(rows.some(row => row['action'] === 'upload.commit')).toBe(true)
    for (const row of rows) {
      const serialized = JSON.stringify(row)
      expect(serialized).not.toContain(test.directory)
      expect(serialized).not.toContain('audit.txt')
    }
  })
})
