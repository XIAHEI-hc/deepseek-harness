/**
 * Restart and backup compatibility: the asset space persists its resource
 * index across a platform process restart, and a database backup taken before
 * the restart keeps the original tables and migration ledger readable.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.restart
 */
import { copyFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SPACE_SCHEMA_VERSION } from '../src/space/migrations.ts'
import { openSpaceService, type SpaceService } from '../src/space/service.ts'
import { SqliteDatabase } from '../src/storage/sqlite-database.ts'
import { actor, FakeScopeResolver, openTestSpace, type TestSpace } from './space.support.ts'

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop() ?? '', { recursive: true, force: true })
})

/**
 * Stage and drain one delivery.
 * @param test - opened space.
 * @param name - archived file name.
 * @param bytes - file bytes.
 */
async function archive(test: TestSpace, name: string, bytes: Buffer): Promise<void> {
  await test.service.stageDelivery({
    ownerId: 'user-a',
    sessionId: 'ses-1',
    seq: 4,
    itemIndex: 0,
    name,
    mime: 'application/zip',
    bytes,
    source: 'delivery',
  })
  for (let pass = 0; pass < 20; pass += 1) {
    const result = await test.service.processDeliveries()
    if (result.processed === 0 && result.requeued === 0 && result.failed === 0) return
  }
  throw new Error('outbox did not drain')
}

/** Reopen one space against the same directory after closing its database. */
async function reopen(test: TestSpace): Promise<{ service: SpaceService; database: SqliteDatabase }> {
  const database = new SqliteDatabase(join(test.directory, 'data', 'identity.sqlite'))
  const service = await openSpaceService({
    config: test.config,
    database,
    secret: 'test-space-owner-secret-0123456789abcdef',
    realm: 'test',
    scopeResolver: new FakeScopeResolver(),
    clock: () => new Date(),
  })
  return { service, database }
}

describe('space restart and migration compatibility', () => {
  it('keeps the resource index and the migration ledger across a process restart', async () => {
    const test = await openTestSpace()
    directories.push(test.directory)
    await archive(test, 'persisted.zip', Buffer.from('persisted'))
    const view = await test.service.sessionResources(actor('user-a'), 'ses-1', { role: 'all', limit: 50 })
    expect(view.outputs.items).toHaveLength(1)
    const original = view.outputs.items[0]
    const migrationsBefore = test.database.prepare('SELECT version FROM space_schema_migrations ORDER BY version').all().map(row => Number(row['version']))
    expect(migrationsBefore).toEqual(Array.from({ length: SPACE_SCHEMA_VERSION }, (_, index) => index + 1))
    const backup = join(test.directory, 'identity-backup.sqlite')
    await copyFile(join(test.directory, 'data', 'identity.sqlite'), backup)
    test.database.close()
    const { service, database } = await reopen(test)
    const after = await service.sessionResources(actor('user-a'), 'ses-1', { role: 'all', limit: 50 })
    expect(after.outputs.items).toHaveLength(1)
    expect(after.outputs.items[0]).toMatchObject({
      name: 'persisted.zip',
      versionId: original?.versionId,
      sha256: original?.sha256,
      status: 'ready',
    })
    expect(await service.readVersionBytes('user-a', original?.versionId ?? '')).toMatchObject({ sha256: original?.sha256 })
    const migrationsAfter = database.prepare('SELECT version FROM space_schema_migrations ORDER BY version').all().map(row => Number(row['version']))
    expect(migrationsAfter).toEqual(migrationsBefore)
    database.close()
  })

  it('leaves a pre-restart backup readable with its original rows', async () => {
    const test = await openTestSpace()
    directories.push(test.directory)
    await archive(test, 'backup.zip', Buffer.from('backup'))
    const backupPath = join(test.directory, 'upgrade-backup.sqlite')
    await copyFile(join(test.directory, 'data', 'identity.sqlite'), backupPath)
    test.database.close()
    const { database } = await reopen(test)
    database.close()
    const backup = new SqliteDatabase(backupPath)
    const assets = backup.prepare('SELECT COUNT(*) AS count FROM space_assets').get()
    const versions = backup.prepare('SELECT COUNT(*) AS count FROM space_versions').get()
    expect(Number(assets?.['count'])).toBe(1)
    expect(Number(versions?.['count'])).toBe(1)
    expect(backup.prepare('SELECT COUNT(*) AS count FROM space_legacy_map').get()).toBeDefined()
    expect(backup.prepare('SELECT COUNT(*) AS count FROM space_outbox').get()).toBeDefined()
    const objects = await readdir(join(test.directory, 'space', 'objects'), { recursive: true, withFileTypes: true })
    expect(objects.filter(entry => entry.isFile())).toHaveLength(1)
    backup.close()
    await rm(backupPath, { force: true })
  })
})
