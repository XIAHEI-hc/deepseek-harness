/**
 * Runtime-backed conversation scope bridge tests.
 *
 * The bridge is the platform's only way to prove that a browser-named
 * conversation belongs to the authenticated owner: it asks the owner's own
 * runtime through a signed gateway assertion. The tests use a fake runtime
 * manager and a recording fetch so the request contract, the not-ready failure,
 * and the personal/project distinction are pinned without a live runtime.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.runtime-scope
 */

import { describe, expect, it } from 'vitest'
import type { RuntimeTarget } from '../src/contracts.ts'
import type { AssertionSigner, AssertionClaims } from '../src/gateway/signer.ts'
import { SpaceError } from '../src/space/errors.ts'
import { createRuntimeScopeResolver } from '../src/space/runtime-scope.ts'
import { FakeRuntimeManager } from './gateway.fakes.ts'

/** One recorded runtime request. */
interface RecordedCall {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: string
}

/** Signer stand-in that records claims instead of signing. */
class RecordingSigner implements AssertionSigner {
  readonly issuer = 'dsh-gateway'
  readonly audience = 'dsh-web'
  readonly keyId = 'test-key'
  readonly publicKeyPem = 'test-public-key'
  readonly claims: AssertionClaims[] = []

  sign(claims: AssertionClaims): string {
    this.claims.push(claims)
    return `assertion-${String(this.claims.length)}`
  }
}

/**
 * Build a fetch stub that answers one Remote envelope per queued value.
 * @param answers - queued `result` bodies.
 * @param calls - capture array.
 * @returns the fetch implementation.
 */
function queuedFetch(answers: readonly unknown[], calls: RecordedCall[]): typeof fetch {
  let index = 0
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value]),
    )
    calls.push({
      url: String(input),
      headers,
      body: typeof init?.body === 'string' ? init.body : '',
    })
    const answer = answers[index]
    index += 1
    return new Response(JSON.stringify(answer ?? { result: { ok: false } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

/** One workspace projection answer the runtime serves. */
function workspaceList(items: readonly { readonly workspaceId: string; readonly personal?: boolean; readonly sessionIds: readonly string[] }[]): unknown {
  return { result: { ok: true, value: { items } } }
}

/** One successful Session page answer. */
const SESSION_PAGE_OK = { result: { ok: true, value: { records: [] } } }
/** One unknown Session answer. */
const SESSION_PAGE_MISSING = { result: { ok: false, error: { code: 'session/not-found' } } }

const TARGET: RuntimeTarget = { host: '127.0.0.1', port: 43210, generation: 7 }
const PUBLIC_AUTHORITY = 'w3.example.test'

/**
 * Build one resolver over a ready runtime.
 * @param answers - queued runtime envelopes.
 * @param calls - request capture.
 * @param options - target status and permission version overrides.
 * @returns the resolver and its recording signer.
 */
function resolverFor(answers: readonly unknown[], calls: RecordedCall[], options: {
  readonly state?: 'READY' | 'FAILED'
  readonly permissionVersion?: number | null
} = {}): { resolver: ReturnType<typeof createRuntimeScopeResolver>; signer: RecordingSigner } {
  const runtime = new FakeRuntimeManager()
  runtime.addRuntime('user-a', TARGET, { state: options.state ?? 'READY' })
  const signer = new RecordingSigner()
  const permissionVersion = options.permissionVersion === undefined ? 3 : options.permissionVersion
  const resolver = createRuntimeScopeResolver({
    runtime,
    signer,
    permissionVersionOf: (userId) => userId === 'user-a' && permissionVersion !== null ? permissionVersion : undefined,
    publicAuthority: PUBLIC_AUTHORITY,
    fetchImpl: queuedFetch(answers, calls),
  })
  return { resolver, signer }
}

describe('runtime conversation scope', () => {
  it('resolves a personal conversation to its owner runtime scope', async () => {
    const calls: RecordedCall[] = []
    const { resolver, signer } = resolverFor([
      SESSION_PAGE_OK,
      workspaceList([{ workspaceId: 'ws-personal', personal: true, sessionIds: ['ses-1'] }]),
    ], calls)

    const scope = await resolver.resolveSession({ ownerId: 'user-a', sessionId: 'ses-1' })

    expect(scope).toEqual({
      ownerId: 'user-a',
      sessionId: 'ses-1',
      workspaceId: 'ws-personal',
      projectId: null,
      generation: 7,
      state: 'active',
    })
    expect(calls[0]?.url).toBe('http://127.0.0.1:43210/api/session/page')
    expect(calls[1]?.url).toBe('http://127.0.0.1:43210/api/workspace/list')
    expect(calls[0]?.headers['host']).toBe(PUBLIC_AUTHORITY)
    expect(calls[0]?.headers['x-dsh-gateway-identity']).toBe('assertion-1')
    expect(signer.claims[0]).toMatchObject({ subject: 'user-a', permissionVersion: 3, generation: 7 })
    const pageBody = JSON.parse(calls[0]?.body ?? '{}') as { method?: string; payload?: { args?: { request?: { address?: { sessionId?: string } } } } }
    expect(pageBody.method).toBe('session/page')
    expect(pageBody.payload?.args?.request?.address?.sessionId).toBe('ses-1')
  })

  it('resolves a managed project conversation to that project', async () => {
    const calls: RecordedCall[] = []
    const { resolver } = resolverFor([
      SESSION_PAGE_OK,
      workspaceList([{ workspaceId: 'proj-9', sessionIds: ['ses-2'] }]),
    ], calls)

    const scope = await resolver.resolveSession({ ownerId: 'user-a', sessionId: 'ses-2' })

    expect(scope?.projectId).toBe('proj-9')
    expect(scope?.workspaceId).toBe('proj-9')
  })

  it('answers an unknown or foreign conversation like a missing one', async () => {
    const calls: RecordedCall[] = []
    const { resolver } = resolverFor([SESSION_PAGE_MISSING], calls)
    await expect(resolver.resolveSession({ ownerId: 'user-a', sessionId: 'ses-foreign' })).resolves.toBeUndefined()
  })

  it('fails closed when the runtime is not ready', async () => {
    const calls: RecordedCall[] = []
    const { resolver } = resolverFor([], calls, { state: 'FAILED' })
    await expect(resolver.resolveSession({ ownerId: 'user-a', sessionId: 'ses-1' })).rejects.toMatchObject({
      code: 'bridge-unavailable',
      status: 503,
    })
    expect(calls).toHaveLength(0)
  })

  it('treats an inactive platform user as unknown without calling the runtime', async () => {
    const calls: RecordedCall[] = []
    const { resolver } = resolverFor([], calls, { permissionVersion: null })
    await expect(resolver.resolveSession({ ownerId: 'user-a', sessionId: 'ses-1' })).resolves.toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  it('reports a typed failure when the runtime transport fails', async () => {
    const runtime = new FakeRuntimeManager()
    runtime.addRuntime('user-a', TARGET)
    const resolver = createRuntimeScopeResolver({
      runtime,
      signer: new RecordingSigner(),
      permissionVersionOf: () => 1,
      publicAuthority: PUBLIC_AUTHORITY,
      fetchImpl: (async (): Promise<Response> => {
        throw new Error('connection refused')
      }) as typeof fetch,
    })
    await expect(resolver.resolveSession({ ownerId: 'user-a', sessionId: 'ses-1' })).rejects.toBeInstanceOf(SpaceError)
  })

  it('resolves only a managed project as a project scope', async () => {
    const calls: RecordedCall[] = []
    const { resolver } = resolverFor([
      workspaceList([
        { workspaceId: 'ws-personal', personal: true, sessionIds: [] },
        { workspaceId: 'proj-9', sessionIds: ['ses-9', 'ses-10'] },
      ]),
      workspaceList([
        { workspaceId: 'ws-personal', personal: true, sessionIds: [] },
        { workspaceId: 'proj-9', sessionIds: ['ses-9', 'ses-10'] },
      ]),
    ], calls)
    await expect(resolver.resolveProject({ ownerId: 'user-a', projectId: 'proj-9' })).resolves.toEqual({
      ownerId: 'user-a',
      projectId: 'proj-9',
      workspaceId: 'proj-9',
      sessionIds: ['ses-9', 'ses-10'],
      state: 'active',
    })
    await expect(resolver.resolveProject({ ownerId: 'user-a', projectId: 'ws-personal' })).resolves.toBeUndefined()
  })

  it('fails retryably when the runtime cannot list Workspace membership', async () => {
    const calls: RecordedCall[] = []
    const { resolver } = resolverFor([
      { result: { ok: false, error: { code: 'gateway/service-unavailable', message: 'workspaceController is not active' } } },
    ], calls)
    await expect(resolver.resolveProject({ ownerId: 'user-a', projectId: 'proj-9' })).rejects.toMatchObject({
      code: 'bridge-unavailable',
      status: 503,
    })
  })
})
