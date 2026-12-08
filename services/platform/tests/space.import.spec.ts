/**
 * Legacy inventory, idempotent import, interrupted resume, verification, and
 * batch rollback over fixture project files, attachments, and deliveries.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.import
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SpaceImportService, type LegacySource } from '../src/admin/space-import.ts'
import { actor, openTestSpace, sha256, upload, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []
const fixtures: string[] = []

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
  while (fixtures.length > 0) await rm(fixtures.pop() ?? '', { recursive: true, force: true })
})

/**
 * Open a space with an import service bound to its stores.
 * @returns the space and importer.
 */
async function space(): Promise<{ test: TestSpace; importer: SpaceImportService }> {
  const test = await openTestSpace()
  opened.push(test)
  return { test, importer: new SpaceImportService(test.config, test.service.store, test.service.blobs, () => new Date()) }
}

/**
 * Create one legacy project file fixture.
 * @param root - owner fixture root.
 * @param workspaceId - project workspace id.
 * @param fileId - legacy file id.
 * @param name - display name.
 * @param bytes - file bytes.
 * @param options - omit the sidecar or the bytes.
 */
async function projectFile(root: string, workspaceId: string, fileId: string, name: string, bytes: Buffer, options: { meta?: boolean; body?: boolean } = {}): Promise<void> {
  const directory = join(root, workspaceId, '.dsh-project-files', fileId)
  await mkdir(directory, { recursive: true })
  if (options.meta !== false) await writeFile(join(directory, 'meta.json'), JSON.stringify({ name, addedAt: '2026-01-01T00:00:00.000Z' }))
  if (options.body !== false) await writeFile(join(directory, name), bytes)
}

/** Create one fixture root. */
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-space-legacy-'))
  fixtures.push(root)
  return root
}

describe('legacy scan', () => {
  it('categorizes eligible, missing, conflict, and unknown without writing', async () => {
    const { test, importer } = await space()
    const root = await fixtureRoot()
    await projectFile(root, 'ws-1', 'file-1', 'good.txt', Buffer.from('good'))
    await projectFile(root, 'ws-1', 'file-2', 'meta-missing.txt', Buffer.from('meta'), { meta: false })
    await projectFile(root, 'ws-1', 'file-3', 'bytes-missing.txt', Buffer.from('body'), { body: false })
    const sources: LegacySource[] = [
      { kind: 'project', ownerId: 'user-a', workspaceId: 'ws-1', projectRoot: join(root, 'ws-1') },
      { kind: 'project', ownerId: 'user-x', workspaceId: 'ws-1', projectRoot: join(root, 'ws-1') },
    ]
    const report = await importer.scan(sources, new Set(['user-a']))
    expect(report.counts.eligible).toBe(1)
    expect(report.counts.missing).toBe(2)
    expect(report.counts.unknown).toBe(1)
    expect(report.counts.conflict).toBe(0)
    for (const table of ['space_assets', 'space_legacy_map', 'space_import_batches']) {
      const row = test.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()
      expect(Number(row?.['count'])).toBe(0)
    }
  })
})

describe('legacy apply', () => {
  it('imports two owners with same names and replays without new rows', async () => {
    const { test, importer } = await space()
    const rootA = await fixtureRoot()
    const rootB = await fixtureRoot()
    await projectFile(rootA, 'ws-a', 'file-a', 'same.txt', Buffer.from('alpha'))
    await projectFile(rootB, 'ws-b', 'file-b', 'same.txt', Buffer.from('beta'))
    const sources: LegacySource[] = [
      { kind: 'project', ownerId: 'user-a', workspaceId: 'ws-a', projectRoot: join(rootA, 'ws-a') },
      { kind: 'project', ownerId: 'user-b', workspaceId: 'ws-b', projectRoot: join(rootB, 'ws-b') },
    ]
    const scan = await importer.scan(sources, new Set(['user-a', 'user-b']))
    expect(scan.counts.eligible).toBe(2)
    const batch = 'batch-1'
    const first = await importer.apply(scan.rows, batch)
    expect(first.imported).toBe(2)
    expect(first.previouslyMapped).toBe(0)
    const second = await importer.apply(scan.rows, batch)
    expect(second.imported).toBe(0)
    expect(second.previouslyMapped).toBe(2)
    const assets = test.database.prepare('SELECT COUNT(*) AS count FROM space_assets').get()
    expect(Number(assets?.['count'])).toBe(2)
    const a = test.service.assets('user-a', {}, undefined, undefined).items
    const b = test.service.assets('user-b', {}, undefined, undefined).items
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(1)
    expect(a[0]?.version.sha256).toBe(sha256(Buffer.from('alpha')))
    expect(b[0]?.version.sha256).toBe(sha256(Buffer.from('beta')))
    expect(test.service.projectBindings('user-a', 'ws-a')).toHaveLength(1)
    expect(test.service.projectBindings('user-b', 'ws-b')).toHaveLength(1)
    const verified = await importer.verify(batch)
    expect(verified).toMatchObject({ mappings: 2, verified: 2, missing: 0, mismatch: 0 })
  })

  it('resumes an interrupted batch without duplicating earlier rows', async () => {
    const { test, importer } = await space()
    const root = await fixtureRoot()
    await projectFile(root, 'ws-1', 'f1', 'one.txt', Buffer.from('one'))
    await projectFile(root, 'ws-1', 'f2', 'two.txt', Buffer.from('two'))
    await projectFile(root, 'ws-1', 'f3', 'three.txt', Buffer.from('three'))
    const scan = await importer.scan([{ kind: 'project', ownerId: 'user-a', workspaceId: 'ws-1', projectRoot: join(root, 'ws-1') }], new Set(['user-a']))
    const first = await importer.apply(scan.rows, 'batch-2', { maxRows: 1 })
    expect(first.imported).toBe(1)
    expect(first.remaining).toBe(2)
    await upload(test.service, 'user-a', 'written-during-import.txt', Buffer.from('new-write'))
    const second = await importer.resume(scan.rows, 'batch-2')
    expect(second.imported).toBe(2)
    expect(second.previouslyMapped).toBe(1)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(4)
    const mappings = test.database.prepare('SELECT COUNT(*) AS count FROM space_legacy_map').get()
    expect(Number(mappings?.['count'])).toBe(3)
  })

  it('keeps dry-run scanning free of rows and reports an idempotent apply', async () => {
    const { test, importer } = await space()
    const root = await fixtureRoot()
    await projectFile(root, 'ws-1', 'file-9', 'history.txt', Buffer.from('history'))
    const source: LegacySource = { kind: 'project', ownerId: 'user-a', workspaceId: 'ws-1', projectRoot: join(root, 'ws-1') }
    const firstScan = await importer.scan([source], new Set(['user-a']))
    const secondScan = await importer.scan([source], new Set(['user-a']))
    expect(secondScan.counts).toEqual(firstScan.counts)
    expect(firstScan.counts).toMatchObject({ scanned: 1, eligible: 1, missing: 0 })
    expect(test.database.prepare('SELECT COUNT(*) AS count FROM space_assets').get()?.['count']).toBe(0)
    expect(test.database.prepare('SELECT COUNT(*) AS count FROM space_legacy_map').get()?.['count']).toBe(0)
    const applied = await importer.apply(firstScan.rows, 'batch-dry')
    expect(applied.imported).toBe(1)
    const replayed = await importer.apply(firstScan.rows, 'batch-dry')
    expect(replayed.imported).toBe(0)
    expect(replayed.previouslyMapped).toBe(1)
    const verified = await importer.verify('batch-dry')
    expect(verified).toMatchObject({ mappings: 1, verified: 1, missing: 0, mismatch: 0 })
    const rolledBack = importer.rollback('batch-dry')
    expect(rolledBack.deactivated).toBe(1)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(1)
  })

  it('exposes imported legacy files as fixed conversation sources', async () => {
    const { test, importer } = await space()
    const root = await fixtureRoot()
    await writeFile(join(root, 'chat.txt'), Buffer.from('chat'))
    await writeFile(join(root, 'delivered.zip'), Buffer.from('delivery'))
    const sources: LegacySource[] = [
      { kind: 'attachment', ownerId: 'user-a', scopeId: 'ses-1', legacyKey: 'receipt-1', path: join(root, 'chat.txt') },
      { kind: 'delivery', ownerId: 'user-a', scopeId: 'ses-1', legacyKey: '5:0', path: join(root, 'delivered.zip') },
    ]
    const scan = await importer.scan(sources, new Set(['user-a']))
    await importer.apply(scan.rows, 'batch-legacy')
    const view = await test.service.sessionResources(actor('user-a'), 'ses-1', { role: 'all', limit: 50 })
    expect(view.outputs.items).toHaveLength(0)
    expect(view.sources.items.map(item => item.name).sort()).toEqual(['chat.txt', 'delivered.zip'])
    expect(view.sources.items.every(item => item.versionId !== null && item.actions.download)).toBe(true)
    const versions = view.sources.items.map(item => item.versionId)
    expect(new Set(versions).size).toBe(2)
  })

  it('imports explicit attachment and delivery descriptors as session bindings', async () => {
    const { test, importer } = await space()
    const root = await fixtureRoot()
    await writeFile(join(root, 'chat.txt'), Buffer.from('chat'))
    await writeFile(join(root, 'delivered.zip'), Buffer.from('delivery'))
    const sources: LegacySource[] = [
      { kind: 'attachment', ownerId: 'user-a', scopeId: 'ses-1', legacyKey: 'receipt-1', path: join(root, 'chat.txt') },
      { kind: 'delivery', ownerId: 'user-a', scopeId: 'ses-1', legacyKey: '5:0', path: join(root, 'delivered.zip') },
    ]
    const scan = await importer.scan(sources, new Set(['user-a']))
    expect(scan.counts.eligible).toBe(2)
    await importer.apply(scan.rows, 'batch-3')
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(2)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(2)
  })
})

describe('legacy rollback', () => {
  it('deactivates mappings, revokes bindings, and leaves old files and assets', async () => {
    const { test, importer } = await space()
    const root = await fixtureRoot()
    const path = join(root, 'ws-1', '.dsh-project-files', 'f1', 'kept.txt')
    await projectFile(root, 'ws-1', 'f1', 'kept.txt', Buffer.from('kept'))
    const scan = await importer.scan([{ kind: 'project', ownerId: 'user-a', workspaceId: 'ws-1', projectRoot: join(root, 'ws-1') }], new Set(['user-a']))
    await importer.apply(scan.rows, 'batch-4')
    const imported = test.service.assets('user-a', {}, undefined, undefined).items[0]
    const updated = await upload(test.service, 'user-a', 'kept.txt', Buffer.from('v2-after-import'), {
      assetId: imported?.id ?? '',
      baseVersionId: imported?.version.id ?? '',
    })
    const before = await readFile(path)
    const rollback = importer.rollback('batch-4')
    expect(rollback.deactivated).toBe(1)
    expect(test.service.projectBindings('user-a', 'ws-1')).toHaveLength(0)
    const retained = test.service.assets('user-a', {}, undefined, undefined).items
    expect(retained).toHaveLength(1)
    expect(retained[0]?.version.id).toBe(updated.versionId)
    expect((await readFile(path)).equals(before)).toBe(true)
    const row = test.database.prepare('SELECT state FROM space_legacy_map WHERE owner_id = ? AND source_kind = ? AND source_scope = ? AND legacy_key = ?').get('user-a', 'project-file', 'ws-1', 'f1')
    expect(row?.['state']).toBe('rolled_back')
  })
})
