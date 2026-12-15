/**
 * Trusted-scope policy tests: forged workspaces, foreign conversations, stale
 * generations, expired manifests, revocation, and the fail-closed bridge.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.policy
 */

import { afterEach, describe, expect, it } from 'vitest'
import { actor, FakeScopeResolver, openTestSpace, upload, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []

/**
 * Open a test space with one resolver and register it for cleanup.
 * @param resolver - trusted scope bridge, or null to simulate a missing bridge.
 * @returns the opened space.
 */
async function space(resolver: FakeScopeResolver | null = new FakeScopeResolver()): Promise<TestSpace> {
  const value = await openTestSpace({}, resolver)
  opened.push(value)
  return value
}

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
})

describe('run scope policy', () => {
  it('refuses a forged workspace and writes no run or input row', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'one.txt', Buffer.from('one'))
    await test.service.bindSession(actor('user-a'), 'ses-1', item.assetId, item.versionId)
    await expect(test.service.prepareRun(actor('user-a'), {
      runId: 'run-forged-ws',
      sessionId: 'ses-1',
      workspaceId: 'ws-2',
      generation: 1,
    })).rejects.toMatchObject({ code: 'scope-mismatch' })
    expect(test.service.store.getRun('user-a', 'run-forged-ws')).toBeUndefined()
    const rows = test.database.prepare('SELECT COUNT(*) AS count FROM space_run_inputs').get()
    expect(Number(rows?.['count'])).toBe(0)
  })

  it('refuses a conversation that belongs to another owner', async () => {
    const resolver = new FakeScopeResolver()
    resolver.strict = true
    resolver.addSession({ ownerId: 'user-b', sessionId: 'ses-b', workspaceId: 'ws-b', projectId: 'proj-b', generation: 1, state: 'active' })
    const test = await space(resolver)
    await expect(test.service.prepareRun(actor('user-a'), {
      runId: 'run-cross-owner',
      sessionId: 'ses-b',
      workspaceId: 'ws-b',
      generation: 1,
    })).rejects.toMatchObject({ code: 'not-found' })
    expect(test.service.store.getRun('user-a', 'run-cross-owner')).toBeUndefined()
  })

  it('refuses an unknown conversation when the bridge is strict', async () => {
    const resolver = new FakeScopeResolver()
    resolver.strict = true
    const test = await space(resolver)
    await expect(test.service.prepareRun(actor('user-a'), {
      runId: 'run-unknown',
      sessionId: 'ses-unknown',
      workspaceId: 'ws-1',
      generation: 1,
    })).rejects.toMatchObject({ code: 'not-found' })
  })

  it('refuses a stale runtime generation and an archived conversation', async () => {
    const resolver = new FakeScopeResolver()
    resolver.addSession({ ownerId: 'user-a', sessionId: 'ses-1', workspaceId: 'ws-1', projectId: 'proj-1', generation: 2, state: 'active' })
    const test = await space(resolver)
    await expect(test.service.prepareRun(actor('user-a'), {
      runId: 'run-stale',
      sessionId: 'ses-1',
      workspaceId: 'ws-1',
      generation: 1,
    })).rejects.toMatchObject({ code: 'stale-generation' })
    resolver.addSession({ ownerId: 'user-a', sessionId: 'ses-archived', workspaceId: 'ws-1', projectId: null, generation: 1, state: 'archived' })
    await expect(test.service.prepareRun(actor('user-a'), {
      runId: 'run-archived',
      sessionId: 'ses-archived',
      workspaceId: 'ws-1',
      generation: 1,
    })).rejects.toMatchObject({ code: 'not-ready' })
  })

  it('refuses a project that does not match the conversation workspace', async () => {
    const resolver = new FakeScopeResolver()
    resolver.addSession({ ownerId: 'user-a', sessionId: 'ses-1', workspaceId: 'ws-1', projectId: 'proj-1', generation: 1, state: 'active' })
    resolver.addProject({ ownerId: 'user-a', projectId: 'proj-2', workspaceId: 'ws-2', sessionIds: [], state: 'active' })
    const test = await space(resolver)
    await expect(test.service.prepareRun(actor('user-a'), {
      runId: 'run-project-mismatch',
      sessionId: 'ses-1',
      workspaceId: 'ws-1',
      generation: 1,
      projectId: 'proj-2',
    })).rejects.toMatchObject({ code: 'scope-mismatch' })
  })

  it('allows a deliberate project switch after the host updates the scope', async () => {
    const resolver = new FakeScopeResolver()
    resolver.addSession({ ownerId: 'user-a', sessionId: 'ses-1', workspaceId: 'ws-1', projectId: 'proj-1', generation: 1, state: 'active' })
    const test = await space(resolver)
    resolver.addSession({ ownerId: 'user-a', sessionId: 'ses-1', workspaceId: 'ws-2', projectId: 'proj-2', generation: 1, state: 'active' })
    resolver.addProject({ ownerId: 'user-a', projectId: 'proj-2', workspaceId: 'ws-2', sessionIds: [], state: 'active' })
    const inputs = await test.service.prepareRun(actor('user-a'), {
      runId: 'run-switched',
      sessionId: 'ses-1',
      workspaceId: 'ws-2',
      generation: 1,
      projectId: 'proj-2',
    })
    expect(inputs).toEqual([])
    expect(test.service.store.getRun('user-a', 'run-switched')?.workspaceId).toBe('ws-2')
  })

  it('authorizes a prepared run only before expiry and only at its generation', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'run.txt', Buffer.from('run'))
    await test.service.bindSession(actor('user-a'), 'ses-1', item.assetId, item.versionId)
    const inputs = await test.service.prepareRun(actor('user-a'), { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    expect(inputs).toHaveLength(1)
    expect(await test.service.authorizeRun(actor('user-a'), 'run-1', 1)).toHaveLength(1)
    await expect(test.service.authorizeRun(actor('user-a'), 'run-1', 2)).rejects.toMatchObject({ code: 'stale-generation' })
    test.advance(test.config.runTtlMs + 1000)
    await expect(test.service.authorizeRun(actor('user-a'), 'run-1', 1)).rejects.toMatchObject({ code: 'stale-generation' })
  })

  it('stops authorizing after the run is revoked', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'revoke.txt', Buffer.from('revoke'))
    await test.service.bindSession(actor('user-a'), 'ses-1', item.assetId, item.versionId)
    await test.service.prepareRun(actor('user-a'), { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    test.service.revokeRun(actor('user-a'), 'run-1')
    await expect(test.service.authorizeRun(actor('user-a'), 'run-1', 1)).rejects.toMatchObject({ code: 'stale-generation' })
  })

  it('revokes every conversation binding and active run on request', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'logout.txt', Buffer.from('logout'))
    await test.service.bindSession(actor('user-a'), 'ses-1', item.assetId, item.versionId)
    await test.service.prepareRun(actor('user-a'), { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })
    const revoked = await test.service.revokeSessionAccess(actor('user-a'), 'ses-1')
    expect(revoked).toBe(1)
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(0)
    await expect(test.service.authorizeRun(actor('user-a'), 'run-1', 1)).rejects.toMatchObject({ code: 'stale-generation' })
  })

  it('fails closed when no trusted bridge is mounted', async () => {
    const test = await space(null)
    const item = await upload(test.service, 'user-a', 'nobridge.txt', Buffer.from('no bridge'))
    await expect(test.service.bindSession(actor('user-a'), 'ses-1', item.assetId, item.versionId)).rejects.toMatchObject({ code: 'isolation-unavailable' })
    await expect(test.service.prepareRun(actor('user-a'), { runId: 'run-1', sessionId: 'ses-1', workspaceId: 'ws-1', generation: 1 })).rejects.toMatchObject({ code: 'isolation-unavailable' })
    expect(test.service.sessionBindings('user-a', 'ses-1')).toHaveLength(0)
  })
})

describe('binding scope policy', () => {
  it('refuses a project that the host does not resolve for this owner', async () => {
    const resolver = new FakeScopeResolver()
    resolver.strict = true
    resolver.addProject({ ownerId: 'user-b', projectId: 'proj-b', workspaceId: 'ws-b', sessionIds: [], state: 'active' })
    const test = await space(resolver)
    const item = await upload(test.service, 'user-a', 'project.txt', Buffer.from('project'))
    await expect(test.service.bindProject(actor('user-a'), 'proj-b', item.assetId, item.versionId)).rejects.toMatchObject({ code: 'not-found' })
    expect(test.service.projectBindings('user-a', 'proj-b')).toHaveLength(0)
  })
})
