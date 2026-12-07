/**
 * Draft conversation selections: add, list, remove, expiry, and promotion to a
 * session binding only when a run is prepared.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.selections
 */

import { afterEach, describe, expect, it } from 'vitest'
import { openTestSpace, upload, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
})

/**
 * Open a test space.
 * @returns the opened space.
 */
async function space(overrides: Parameters<typeof openTestSpace>[0] = {}): Promise<TestSpace> {
  const value = await openTestSpace(overrides)
  opened.push(value)
  return value
}

describe('draft selections', () => {
  it('adds and removes selections without creating a binding', async () => {
    const test = await space()
    const first = await upload(test.service, 'user-a', 'one.txt', Buffer.from('one'))
    const second = await upload(test.service, 'user-a', 'two.txt', Buffer.from('two'))
    const selected = test.service.addSelections('user-a', 'ses-1', [first.versionId, second.versionId], 'draft-1')
    expect(selected).toHaveLength(2)
    expect(test.service.selections('user-a', 'ses-1')).toHaveLength(2)
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(0)
    expect(test.service.removeSelection('user-a', 'ses-1', selected[0]?.id ?? '')).toBe(true)
    expect(test.service.selections('user-a', 'ses-1')).toHaveLength(1)
  })

  it('promotes selections to a session binding only when a run is prepared', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'run.txt', Buffer.from('run'))
    test.service.addSelections('user-a', 'ses-1', [item.versionId])
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(0)
    const inputs = test.service.prepareRunInternal('user-a', { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    expect(inputs.map(row => row.versionId)).toEqual([item.versionId])
    expect(inputs[0]?.grantReasons).toEqual(['session-selection'])
    expect(test.service.selections('user-a', 'ses-1')).toHaveLength(0)
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(1)
    const second = test.service.prepareRunInternal('user-a', { runId: 'run-2', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    expect(second.map(row => row.versionId)).toEqual([item.versionId])
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(1)
  })

  it('drops an expired selection', async () => {
    const test = await space({ selectionTtlMs: 60_000 })
    const item = await upload(test.service, 'user-a', 'old.txt', Buffer.from('old'))
    test.service.addSelections('user-a', 'ses-1', [item.versionId])
    test.advance(61_000)
    expect(test.service.selections('user-a', 'ses-1')).toHaveLength(0)
    const inputs = test.service.prepareRunInternal('user-a', { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    expect(inputs).toEqual([])
  })

  it('reports an invalid version before it is added to a draft', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'gone.txt', Buffer.from('gone'))
    test.service.trashAsset({ ownerId: 'user-a', sessionId: 'browser', requestId: 'req' }, item.assetId, { detach: true })
    const outcomes = test.service.validateSelections('user-a', [item.versionId])
    expect(outcomes).toEqual([{ versionId: item.versionId, ok: false, reason: 'not-ready' }])
  })

  it('never exposes another owner selection', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'mine.txt', Buffer.from('mine'))
    const selected = test.service.addSelections('user-a', 'ses-1', [item.versionId])
    expect(test.service.selections('user-b', 'ses-1')).toEqual([])
    expect(test.service.removeSelection('user-b', 'ses-1', selected[0]?.id ?? '')).toBe(false)
    expect(test.service.selections('user-a', 'ses-1')).toHaveLength(1)
  })
})
