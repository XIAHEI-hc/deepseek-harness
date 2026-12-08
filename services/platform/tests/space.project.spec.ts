/**
 * Project asset permissions, fixed versions, answer snapshots, and reference
 * removal.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.project
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SpaceImportService } from '../src/admin/space-import.ts'
import { actor, openTestSpace, readAll, upload, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
})

/**
 * Open a test space.
 * @returns the opened space.
 */
async function space(): Promise<TestSpace> {
  const value = await openTestSpace()
  opened.push(value)
  return value
}

describe('project asset scope', () => {
  it('lets two sessions of one project read the same project version and hides another project', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'spec.txt', Buffer.from('project-version'))
    await test.service.bindProject(actor('user-a'), 'proj-1', item.assetId, item.versionId)
    const first = test.service.prepareRunInternal('user-a', { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1, projectId: 'proj-1' })
    const second = test.service.prepareRunInternal('user-a', { runId: 'run-2', sessionId: 'ses-2', workspaceId: 'ws-1', generation: 1, projectId: 'proj-1' })
    const other = test.service.prepareRunInternal('user-a', { runId: 'run-3', sessionId: 'ses-3', workspaceId: 'ws-2', generation: 1, projectId: 'proj-2' })
    expect(first.map(row => row.versionId)).toEqual([item.versionId])
    expect(second.map(row => row.versionId)).toEqual([item.versionId])
    expect(other).toEqual([])
  })

  it('does not promote a chat-private selection into the project', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'private.txt', Buffer.from('private'))
    await test.service.bindSessionInternal('user-a', 'ses-1', item.assetId, item.versionId)
    expect(test.service.projectBindings('user-a', 'proj-1')).toHaveLength(0)
    const otherSession = test.service.prepareRunInternal('user-a', { runId: 'run-1', sessionId: 'ses-2', workspaceId: 'ws-1', generation: 1, projectId: 'proj-1' })
    expect(otherSession).toEqual([])
    const sessionRun = test.service.prepareRunInternal('user-a', { runId: 'run-2', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    expect(sessionRun.map(row => row.versionId)).toEqual([item.versionId])
  })

  it('keeps a project on its fixed version while the personal asset moves on', async () => {
    const test = await space()
    const v1 = await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v1'))
    await test.service.bindProject(actor('user-a'), 'proj-1', v1.assetId, v1.versionId)
    const v2 = await upload(test.service, 'user-a', 'doc.txt', Buffer.from('v2'), { assetId: v1.assetId, baseVersionId: v1.versionId })
    const before = test.service.prepareRunInternal('user-a', { runId: 'run-v1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1, projectId: 'proj-1' })
    expect(before[0]?.versionId).toBe(v1.versionId)
    expect(before[0]?.sha256).toBeDefined()
    await test.service.bindProject(actor('user-a'), 'proj-1', v1.assetId, v2.versionId)
    const after = test.service.prepareRunInternal('user-a', { runId: 'run-v2', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1, projectId: 'proj-1' })
    expect(after[0]?.versionId).toBe(v2.versionId)
    expect(test.service.runInputs('user-a', 'run-v1')[0]?.versionId).toBe(v1.versionId)
  })

  it('removes one project reference without affecting another project or the owner library', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'shared.txt', Buffer.from('shared'))
    const first = await test.service.bindProject(actor('user-a'), 'proj-1', item.assetId, item.versionId)
    await test.service.bindProject(actor('user-a'), 'proj-2', item.assetId, item.versionId)
    await test.service.bindSessionInternal('user-a', 'ses-1', item.assetId, item.versionId)
    await test.service.revokeProjectBinding(actor('user-a'), 'proj-1', first.id)
    expect(test.service.projectBindings('user-a', 'proj-1')).toHaveLength(0)
    expect(test.service.projectBindings('user-a', 'proj-2')).toHaveLength(1)
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(1)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(1)
    const runP1 = test.service.prepareRunInternal('user-a', { runId: 'run-p1', sessionId: 'ses-2', workspaceId: 'ws-1', generation: 1, projectId: 'proj-1' })
    const runP2 = test.service.prepareRunInternal('user-a', { runId: 'run-p2', sessionId: 'ses-2', workspaceId: 'ws-1', generation: 1, projectId: 'proj-2' })
    expect(runP1).toEqual([])
    expect(runP2.map(row => row.versionId)).toEqual([item.versionId])
  })
})

describe('legacy and personal project material', () => {
  it('lists an imported legacy item and a newly bound personal item once', async () => {
    const test = await space()
    const root = await mkdtemp(join(tmpdir(), 'dsh-space-project-'))
    try {
      const directory = join(root, 'ws-1', '.dsh-project-files', 'legacy-1')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'meta.json'), JSON.stringify({ name: 'old.txt', addedAt: '2026-01-01T00:00:00.000Z' }))
      await writeFile(join(directory, 'old.txt'), Buffer.from('legacy'))
      const importer = new SpaceImportService(test.config, test.service.store, test.service.blobs, () => new Date())
      const scan = await importer.scan([{ kind: 'project', ownerId: 'user-a', workspaceId: 'ws-1', projectRoot: join(root, 'ws-1') }], new Set(['user-a']))
      await importer.apply(scan.rows, 'batch-legacy')
      const personal = await upload(test.service, 'user-a', 'new.txt', Buffer.from('personal'))
      await test.service.bindProject(actor('user-a'), 'ws-1', personal.assetId, personal.versionId)
      const bindings = test.service.projectBindings('user-a', 'ws-1')
      expect(bindings).toHaveLength(2)
      expect(new Set(bindings.map(binding => binding.assetId)).size).toBe(2)
      const replay = await importer.apply(scan.rows, 'batch-legacy')
      expect(replay.imported).toBe(0)
      expect(test.service.projectBindings('user-a', 'ws-1')).toHaveLength(2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('answer snapshots', () => {
  it('saves a readable Markdown snapshot bound to the project and is idempotent', async () => {
    const test = await space()
    const saved = await test.service.saveAnswerInternal('user-a', {
      projectId: 'proj-1',
      sessionId: 'ses-1',
      messageId: 'msg-1',
      revision: 1,
      markdown: '# Answer\n\nbody',
      title: '结论.md',
    })
    expect(saved.alreadySaved).toBe(false)
    const asset = test.service.asset('user-a', saved.assetId)
    expect(asset.source).toBe('answer')
    expect(asset.name).toBe('结论.md')
    const download = await test.service.download(actor('user-a'), saved.versionId)
    expect((await readAll(download.stream)).toString()).toBe('# Answer\n\nbody')
    expect(test.service.projectBindings('user-a', 'proj-1')).toHaveLength(1)
    const again = await test.service.saveAnswerInternal('user-a', {
      projectId: 'proj-1',
      sessionId: 'ses-1',
      messageId: 'msg-1',
      revision: 1,
      markdown: '# Answer\n\nbody',
      title: '结论.md',
    })
    expect(again.alreadySaved).toBe(true)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(1)
  })

  it('marks the source conversation deleted without removing the snapshot', async () => {
    const test = await space()
    const saved = await test.service.saveAnswerInternal('user-a', {
      projectId: 'proj-1',
      sessionId: 'ses-deleted',
      messageId: 'msg-2',
      revision: 1,
      markdown: 'durable snapshot',
    })
    test.service.store.markSourceDeleted('user-a', 'ses-deleted', new Date().toISOString())
    const origins = test.service.store.listOrigins('user-a', saved.versionId)
    expect(origins[0]?.sourceDeleted).toBe(true)
    const download = await test.service.download(actor('user-a'), saved.versionId)
    expect((await readAll(download.stream)).toString()).toBe('durable snapshot')
  })
})
