/** Project instructions reach the turn through the real `agent/pre-step` waterfall. */
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  createUnpublishedSession, MemorySessionDataService, unsupportedInbox, unsupportedModel,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { installProjectContext } from '../src/project-context.ts'

const DIR = '/workspace/project-a'

/** Minimal Agent over a real Session header at the project directory. */
async function fakeAgent(): Promise<Agent> {
  const sessionId = brandString<SessionId>('session-project')
  const sessionCtx = new Context()
  new MemorySessionDataService(sessionCtx)
  const session = await createUnpublishedSession(sessionCtx, { id: sessionId, meta: { createdAt: 0, cwd: DIR } })
  return {
    ctx: new Context(),
    id: sessionId,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => { throw new Error('project context never injects into the inbox') },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

/** Mount only the project-context listener over stub services. */
async function mount(instructions: string, revision: number, path = DIR) {
  const ctx = new Context()
  const workspace = {
    id: brandString<WorkspaceId>('workspace-a'), path, title: 'Benchmark', instructions, instructionsRevision: revision,
  }
  ctx.provide('workspaceRegistry', { resolveByPath: async (value: string) => value === path ? workspace : undefined } as never)
  ctx.provide('workingDirectory', { ensure: async () => path } as never)
  installProjectContext(ctx)
  await new Promise(resolve => setTimeout(resolve, 10))
  return ctx
}

/** Run one pre-step through the waterfall and return its decision. */
async function step(ctx: Context, agent: Agent) {
  return await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    {
      modelSelection: { provider: 'mock', model: 'mock' },
      messages: [createUserMessage({ content: [{ type: 'text', text: 'compare the releases' }], source: { kind: 'user' } })],
      turn: 1, step: 1, signal: new AbortController().signal,
    },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
  )
}

it('prepends the project instructions with the revision the turn ran with', async () => {
  const ctx = await mount('Compare datasets before metrics.', 2)
  const decision = await step(ctx, await fakeAgent())
  expect(decision.kind).toBe('enter')
  if (decision.kind !== 'enter') return
  expect(decision.messages).toHaveLength(1)
  const source = decision.messages[0]?.source
  expect(source).toMatchObject({ kind: 'project-context', workspaceId: 'workspace-a', instructionsRevision: 2 })
  expect(JSON.stringify(decision.messages[0]?.content)).toContain('Compare datasets before metrics.')
})

it('lists project material with paths relative to the working directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-context-'))
  const fileId = '11111111-1111-4111-8111-111111111111'
  try {
    await mkdir(join(root, '.dsh-project-files', fileId), { recursive: true })
    await writeFile(join(root, '.dsh-project-files', fileId, '说明.txt'), '蓝色')
    await writeFile(
      join(root, '.dsh-project-files', fileId, 'meta.json'),
      JSON.stringify({ name: '说明.txt', addedAt: '2026-01-01T00:00:00.000Z' }),
    )
    const ctx = await mount('', 0, root)
    const decision = await step(ctx, await fakeAgent())
    expect(decision.kind).toBe('enter')
    if (decision.kind !== 'enter') return
    expect(decision.messages).toHaveLength(1)
    expect(decision.messages[0]?.source).toMatchObject({
      kind: 'project-context',
      workspaceId: 'workspace-a',
      instructionsRevision: 0,
      projectFileIds: [fileId],
    })
    expect(JSON.stringify(decision.messages[0]?.content))
      .toContain(`.dsh-project-files/${fileId}/说明.txt`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('injects the instructions of the project that owns each turn', async () => {
  const dirA = await mkdtemp(join(tmpdir(), 'dsh-project-a-'))
  const dirB = await mkdtemp(join(tmpdir(), 'dsh-project-b-'))
  const workspaces = new Map([
    [dirA, {
      id: brandString<WorkspaceId>('workspace-a'), path: dirA, title: 'Alpha', instructions: 'Alpha rules', instructionsRevision: 1,
    }],
    [dirB, {
      id: brandString<WorkspaceId>('workspace-b'), path: dirB, title: 'Beta', instructions: 'Beta rules', instructionsRevision: 3,
    }],
  ])
  let current = dirA
  const ctx = new Context()
  ctx.provide('workspaceRegistry', { resolveByPath: async (value: string) => workspaces.get(value) } as never)
  ctx.provide('workingDirectory', { ensure: async () => current } as never)
  installProjectContext(ctx)
  try {
    await new Promise(resolve => setTimeout(resolve, 10))
    const first = await step(ctx, await fakeAgent())
    expect(first.kind).toBe('enter')
    if (first.kind !== 'enter') return
    expect(JSON.stringify(first.messages[0]?.content)).toContain('Alpha rules')
    expect(first.messages[0]?.source).toMatchObject({ workspaceId: 'workspace-a', instructionsRevision: 1 })

    current = dirB
    const second = await step(ctx, await fakeAgent())
    expect(second.kind).toBe('enter')
    if (second.kind !== 'enter') return
    expect(JSON.stringify(second.messages[0]?.content)).toContain('Beta rules')
    expect(JSON.stringify(second.messages[0]?.content)).not.toContain('Alpha rules')
    expect(second.messages[0]?.source).toMatchObject({ workspaceId: 'workspace-b', instructionsRevision: 3 })
  } finally {
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  }
})

it('leaves the turn untouched when the project has no instructions', async () => {
  const ctx = await mount('', 0)
  const decision = await step(ctx, await fakeAgent())
  expect(decision).toEqual({ kind: 'enter', messages: [] })
})
