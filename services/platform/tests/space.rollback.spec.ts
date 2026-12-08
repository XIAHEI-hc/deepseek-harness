/**
 * Rollback drill: turning the feature off (the deployment rollback switch) must
 * leave the archived asset rows, versions, and object bytes untouched, and
 * re-enabling it must serve the same fixed version. The scheme is unchanged by
 * this feature, so no data migration runs on either edge.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.rollback
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { actor, openTestSpace, type TestSpace } from './space.support.ts'
import { SqliteDatabase } from '../src/storage/sqlite-database.ts'
import { openSpaceService, type SpaceService } from '../src/space/service.ts'
import { FakeScopeResolver } from './space.support.ts'

const directories: string[] = []

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  while (directories.length > 0) await rm(directories.pop() ?? '', { recursive: true, force: true })
})

/**
 * Stage and drain one delivery.
 * @param test - opened space.
 * @param name - archived file name.
 * @param bytes - archived bytes.
 */
async function archive(test: TestSpace, name: string, bytes: Buffer): Promise<void> {
  await test.service.stageDelivery({
    ownerId: 'user-a',
    sessionId: 'ses-1',
    seq: 2,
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

/**
 * Reopen the same directory with an optional feature flag override.
 * @param test - space that owns the directory.
 * @param enabled - feature switch for the reopened process.
 * @returns the reopened service and its database handle.
 */
async function reopen(test: TestSpace, enabled: boolean): Promise<{ service: SpaceService; database: SqliteDatabase }> {
  const database = new SqliteDatabase(join(test.directory, 'data', 'identity.sqlite'))
  const service = await openSpaceService({
    config: { ...test.config, enabled },
    database,
    secret: 'test-space-owner-secret-0123456789abcdef',
    realm: 'test',
    scopeResolver: new FakeScopeResolver(),
    clock: () => new Date(),
  })
  return { service, database }
}

/**
 * Count archived files in the object store.
 * @param directory - space test directory.
 * @returns object file count.
 */
async function objectCount(directory: string): Promise<number> {
  const entries = await readdir(join(directory, 'space', 'objects'), { recursive: true, withFileTypes: true })
  return entries.filter(entry => entry.isFile()).length
}

describe('feature rollback drill', () => {
  it('turns the feature off and back on without losing archived data or versions', async () => {
    const test = await openTestSpace()
    directories.push(test.directory)
    await archive(test, 'rollback.zip', Buffer.from('rollback-bytes'))
    const before = await test.service.sessionResources(actor('user-a'), 'ses-1', { role: 'all', limit: 50 })
    const output = before.outputs.items[0]
    if (output?.versionId === null || output?.versionId === undefined) throw new Error('missing output')
    const objectsBefore = await objectCount(test.directory)
    test.database.close()

    const disabled = await reopen(test, false)
    try {
      expect(() => disabled.service.assets('user-a', {}, undefined, undefined)).toThrow(/not enabled|disabled/i)
      const rowsWhileDisabled = disabled.database.prepare('SELECT COUNT(*) AS count FROM space_assets').get()
      expect(Number(rowsWhileDisabled?.['count'])).toBe(1)
      await expect(disabled.service.readVersionBytes('user-a', output.versionId)).rejects.toMatchObject({ code: 'space-disabled' })
    } finally {
      disabled.database.close()
    }
    expect(await objectCount(test.directory)).toBe(objectsBefore)

    const reenabled = await reopen(test, true)
    const after = await reenabled.service.sessionResources(actor('user-a'), 'ses-1', { role: 'all', limit: 50 })
    expect(after.outputs.items).toHaveLength(1)
    expect(after.outputs.items[0]?.versionId).toBe(output.versionId)
    expect(after.outputs.items[0]?.sha256).toBe(output.sha256)
    const stored = await reenabled.service.readVersionBytes('user-a', output.versionId)
    expect(Buffer.from(stored.bytes).toString()).toBe('rollback-bytes')
    expect(await objectCount(test.directory)).toBe(objectsBefore)
    reenabled.database.close()
  })
})
