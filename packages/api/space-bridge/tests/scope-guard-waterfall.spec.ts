/** The project/directory guard rejects through the real agent/pre-step waterfall. */
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createUnpublishedSession, MemorySessionDataService, unsupportedInbox, unsupportedModel,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { describe, expect, it } from 'vitest'
import { installSpaceScopeGuard } from '../src/scope-guard.ts'

const DIR = '/workspace/project-a'

/** Minimal Agent over a real Session header at DIR. */
async function fakeAgent(): Promise<Agent> {
  const sessionId = brandString<SessionId>('session-guard')
  const sessionCtx = new Context()
  new MemorySessionDataService(sessionCtx)
  const session = await createUnpublishedSession(sessionCtx, { id: sessionId, meta: { createdAt: 0, cwd: DIR } })
  return {
    ctx: new Context(), id: sessionId, options: {}, session, model: unsupportedModel(), inbox: unsupportedInbox(),
    status: 'idle', send: () => {}, followup: () => {}, steer: () => {},
    inject: () => { throw new Error('guard never injects') }, cancel() {}, runMaintenance: task => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
  }
}

/** Mount the guard over stub services. */
async function mount(projectId: WorkspaceId | undefined, actualId: WorkspaceId): Promise<Context> {
  const ctx = new Context()
  ctx.provide('workspaceRegistry', {
    sessionProject: () => projectId,
    resolveByPath: async () => ({ id: actualId, path: DIR, title: 'x', instructions: '', instructionsRevision: 0, sessionIds: [] }),
  } as never)
  ctx.provide('workingDirectory', { ensure: async () => DIR } as never)
  installSpaceScopeGuard(ctx)
  await new Promise(resolve => setTimeout(resolve, 10))
  return ctx
}

/** Run one pre-step through the waterfall. */
async function step(ctx: Context, agent: Agent) {
  return await agentEvents(ctx, agent).waterfall('agent/pre-step', {
    modelSelection: { provider: 'mock', model: 'mock' },
    messages: [createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } })],
    turn: 1, step: 1, signal: new AbortController().signal,
  }, () => Promise.resolve({ kind: 'enter' as const, messages: [] }))
}

describe('project/directory guard waterfall', () => {
  it('rejects a conversation whose project differs from the execution directory', async () => {
    const a = brandString<WorkspaceId>('workspace-a')
    const b = brandString<WorkspaceId>('workspace-b')
    const ctx = await mount(a, b)
    await expect(step(ctx, await fakeAgent())).rejects.toThrow('does not match its working directory')
  })

  it('admits a conversation whose project owns the execution directory', async () => {
    const a = brandString<WorkspaceId>('workspace-a')
    const ctx = await mount(a, a)
    await expect(step(ctx, await fakeAgent())).resolves.toMatchObject({ kind: 'enter' })
  })

  it('admits a personal conversation with no project', async () => {
    const a = brandString<WorkspaceId>('workspace-a')
    const ctx = await mount(undefined, a)
    await expect(step(ctx, await fakeAgent())).resolves.toMatchObject({ kind: 'enter' })
  })
})
