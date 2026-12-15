/**
 * Project-output aggregation tests.
 *
 * The trusted project scope names the conversations the Host accounts to the
 * project. Outputs from those conversations page newest first without
 * duplicates or gaps; outputs from sessions outside the membership and other
 * projects do not appear, and a cursor can only continue the same owner and
 * project listing.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.project-outputs
 */

import { describe, expect, it } from 'vitest'
import type { SpaceService } from '../src/space/service.ts'
import { SpaceError } from '../src/space/errors.ts'
import { actor, FakeScopeResolver, openTestSpace, type TestSpace } from './space.support.ts'

/** Stage and archive one delivery for the named conversation. */
async function archive(test: TestSpace, sessionId: string, seq: number, name: string, bytes: string): Promise<void> {
  await test.service.stageDelivery({
    ownerId: 'user-a', sessionId, seq, itemIndex: 0, name, mime: 'text/plain',
    bytes: Buffer.from(bytes), source: 'delivery',
  })
  await drain(test.service)
}

/** Run archival passes until every durable outbox row settles. */
async function drain(service: SpaceService): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    const result = await service.processDeliveries()
    if (result.processed === 0 && result.requeued === 0 && result.failed === 0) return
  }
  throw new Error('outbox did not drain')
}

/** Open a space whose project scope owns two conversations. */
async function spaceWithProject(): Promise<{ test: TestSpace; resolver: FakeScopeResolver }> {
  const resolver = new FakeScopeResolver()
  resolver.addProject({ ownerId: 'user-a', projectId: 'proj-1', workspaceId: 'proj-1', sessionIds: ['ses-1', 'ses-2'], state: 'active' })
  resolver.addProject({ ownerId: 'user-a', projectId: 'proj-2', workspaceId: 'proj-2', sessionIds: ['ses-9'], state: 'active' })
  const test = await openTestSpace({}, resolver)
  return { test, resolver }
}

describe('project outputs aggregation', () => {
  it('pages only the trusted project membership newest first without duplicates', async () => {
    const { test } = await spaceWithProject()
    await archive(test, 'ses-1', 1, 'report.md', 'v1')
    test.advance(1_000)
    await archive(test, 'ses-2', 1, 'notes.md', 'q1')
    test.advance(1_000)
    await archive(test, 'ses-1', 2, 'report.md', 'v2')
    test.advance(1_000)
    await archive(test, 'ses-3', 1, 'not-in-project.md', 'outside')
    test.advance(1_000)
    await archive(test, 'ses-9', 1, 'q-only.md', 'q-only')

    const first = await test.service.projectOutputs(actor('user-a'), 'proj-1', { limit: 2 })
    expect(first.projectId).toBe('proj-1')
    expect(first.items).toHaveLength(2)
    expect(first.items.map(item => item.name)).toEqual(['report.md', 'notes.md'])
    expect(first.items.every(item => item.sessionId === 'ses-1' || item.sessionId === 'ses-2')).toBe(true)
    expect(first.items[0]?.origin?.sessionId).toBe(first.items[0]?.sessionId)
    expect(first.items[0]?.actions.download).toBe(true)
    expect(first.nextCursor).not.toBeNull()

    const second = await test.service.projectOutputs(actor('user-a'), 'proj-1', { limit: 2, ...(first.nextCursor === null ? {} : { cursor: first.nextCursor }) })
    expect(second.items.map(item => item.name)).toEqual(['report.md'])
    expect(second.nextCursor).toBeNull()
    const seen = [...first.items, ...second.items].map(item => item.resourceId)
    expect(new Set(seen).size).toBe(3)
    expect([...first.items, ...second.items].map(item => item.name)).not.toContain('not-in-project.md')
    expect([...first.items, ...second.items].map(item => item.name)).not.toContain('q-only.md')

    const q = await test.service.projectOutputs(actor('user-a'), 'proj-2', { limit: 20 })
    expect(q.items.map(item => item.name)).toEqual(['q-only.md'])
  })

  it('rejects cursors minted for another owner or project and unknown projects', async () => {
    const { test, resolver } = await spaceWithProject()
    await archive(test, 'ses-1', 1, 'a.md', 'a')
    test.advance(1_000)
    await archive(test, 'ses-1', 2, 'b.md', 'b')
    const first = await test.service.projectOutputs(actor('user-a'), 'proj-1', { limit: 1 })
    if (first.nextCursor === null) throw new Error('expected a continuation cursor')
    await expect(test.service.projectOutputs(actor('user-b'), 'proj-1', { limit: 1, cursor: first.nextCursor }))
      .rejects.toBeInstanceOf(SpaceError)
    await expect(test.service.projectOutputs(actor('user-a'), 'proj-2', { limit: 1, cursor: first.nextCursor }))
      .rejects.toMatchObject({ code: 'invalid-request' })
    resolver.strict = true
    await expect(test.service.projectOutputs(actor('user-a'), 'missing-project', { limit: 1 }))
      .rejects.toMatchObject({ code: 'not-found' })
  })

  it('returns an empty page for a project with no member sessions', async () => {
    const resolver = new FakeScopeResolver()
    resolver.addProject({ ownerId: 'user-a', projectId: 'proj-empty', workspaceId: 'proj-empty', sessionIds: [], state: 'active' })
    const test = await openTestSpace({}, resolver)
    await expect(test.service.projectOutputs(actor('user-a'), 'proj-empty', { limit: 20 }))
      .resolves.toEqual({ projectId: 'proj-empty', items: [], nextCursor: null })
  })
})
