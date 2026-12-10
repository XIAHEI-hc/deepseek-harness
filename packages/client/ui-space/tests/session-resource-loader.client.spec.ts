/**
 * Cursor and generation guard tests for the conversation-resource loader.
 *
 * The panel shows one conversation at a time; a slow answer for a conversation
 * it already left must never reach the shared store, and disposing the plugin
 * must drop every in-flight answer. These tests pin those guards without a
 * browser or the real API.
 *
 * @module @deepseek-ai/dsh-client-ui-space/tests/session-resource-loader
 */
import { describe, expect, it, vi, type Mock } from 'vitest'
import { SpaceApiError, type SessionResourcesView } from '../src/client/api.ts'
import { SessionResourceLoader, type SessionResourcesActions } from '../src/client/session-resource-loader.ts'

/** One deferred value the test resolves explicitly. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline })
  return { promise, resolve, reject }
}

/** One complete resources answer for a named conversation. */
function view(sessionId: string, outputNames: readonly string[] = []): SessionResourcesView {
  return {
    sessionId,
    outputs: {
      items: outputNames.map((name, index) => ({
        resourceId: `res-${String(index)}`,
        role: 'output',
        kind: 'delivery',
        assetId: `ast-${String(index)}`,
        versionId: `ver-${String(index)}`,
        name,
        mime: 'application/zip',
        size: 10,
        sha256: 'a'.repeat(64),
        createdAt: '2026-12-08T00:00:00.000Z',
        status: 'ready',
        actions: { download: true, preview: false, locate: true, reuse: true, detach: false, retry: false },
      })),
      nextCursor: null,
    },
    sources: { items: [], nextCursor: null },
    draftSources: { items: [], nextCursor: null },
    counts: { outputs: outputNames.length, sources: 0, draftSources: 0 },
  }
}

/**
 * Recording store actions with the spies the assertions read.
 *
 * Each member keeps the signature the store declares, so passing the recorder
 * where `SessionResourcesActions` is expected stays type-checked.
 */
type RecordingActions = { readonly [K in keyof SessionResourcesActions]: Mock<SessionResourcesActions[K]> }

/**
 * Build one recording action set.
 * @returns the actions with spies.
 */
function recorder(): RecordingActions {
  return {
    begin: vi.fn(),
    loaded: vi.fn(),
    moreStarted: vi.fn(),
    moreLoaded: vi.fn(),
    failed: vi.fn(),
    disabled: vi.fn(),
  }
}

describe('conversation resource loader', () => {
  it('coalesces concurrent loads for one conversation', async () => {
    const answer = deferred<SessionResourcesView>()
    const api = { sessionResources: vi.fn(() => answer.promise) }
    const loader = new SessionResourceLoader(api)
    const actions = recorder()
    const face = loader.face('ses-a', actions)
    const first = face.load()
    const second = face.load()
    expect(api.sessionResources).toHaveBeenCalledTimes(1)
    answer.resolve(view('ses-a', ['a.zip']))
    await Promise.all([first, second])
    expect(actions.loaded).toHaveBeenCalledTimes(1)
  })

  it('never applies a slow answer after the panel switched conversations', async () => {
    const slow = deferred<SessionResourcesView>()
    const api = {
      sessionResources: vi.fn((sessionId: string) => sessionId === 'ses-a' ? slow.promise : Promise.resolve(view('ses-b', ['b.zip']))),
    }
    const loader = new SessionResourceLoader(api)
    const a = recorder()
    const b = recorder()
    const pendingA = loader.face('ses-a', a).load()
    await Promise.resolve()
    const pendingB = loader.face('ses-b', b).load()
    await pendingB
    slow.resolve(view('ses-a', ['a.zip']))
    await pendingA
    expect(b.loaded).toHaveBeenCalledTimes(1)
    expect(b.loaded.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'ses-b' })
    expect(a.loaded).not.toHaveBeenCalled()
  })

  it('drops an in-flight answer after the plugin disposes', async () => {
    const answer = deferred<SessionResourcesView>()
    const api = { sessionResources: vi.fn(() => answer.promise) }
    const loader = new SessionResourceLoader(api)
    const actions = recorder()
    const pending = loader.face('ses-a', actions).load()
    loader.dispose()
    answer.resolve(view('ses-a', ['late.zip']))
    await pending
    expect(actions.loaded).not.toHaveBeenCalled()
  })

  it('retries after a failure and reports the failure first', async () => {
    const api = {
      sessionResources: vi.fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(view('ses-a', ['ok.zip'])),
    }
    const loader = new SessionResourceLoader(api)
    const actions = recorder()
    const face = loader.face('ses-a', actions)
    await face.load()
    expect(actions.failed).toHaveBeenCalledWith('offline')
    await face.retry()
    expect(actions.loaded).toHaveBeenCalledTimes(1)
    expect(actions.loaded.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'ses-a' })
  })

  it('reports a disabled deployment without a load error', async () => {
    const api = { sessionResources: vi.fn(() => Promise.reject(new SpaceApiError(503, 'space-disabled', 'disabled'))) }
    const loader = new SessionResourceLoader(api)
    const actions = recorder()
    await loader.face('ses-a', actions).load()
    expect(actions.disabled).toHaveBeenCalledTimes(1)
    expect(actions.failed).not.toHaveBeenCalled()
  })

  it('fetches again after invalidation and otherwise serves the current answer', async () => {
    const api = { sessionResources: vi.fn(async () => view('ses-a', ['a.zip'])) }
    const loader = new SessionResourceLoader(api)
    const actions = recorder()
    const face = loader.face('ses-a', actions)
    await face.load()
    await face.load()
    expect(api.sessionResources).toHaveBeenCalledTimes(1)
    loader.invalidate('ses-a')
    await face.load()
    expect(api.sessionResources).toHaveBeenCalledTimes(2)
  })

  it('ignores a page appended after the conversation changed', async () => {
    const nextPage = deferred<SessionResourcesView>()
    const api = {
      sessionResources: vi.fn((sessionId: string, query: { outputCursor?: string }) => query.outputCursor === undefined
        ? Promise.resolve(view(sessionId, ['a.zip']))
        : nextPage.promise),
    }
    const loader = new SessionResourceLoader(api)
    const actions = recorder()
    const face = loader.face('ses-a', actions)
    await face.load()
    const pendingMore = face.loadMore('outputs', 'cursor-1')
    await loader.face('ses-b', recorder()).load()
    nextPage.resolve(view('ses-a', ['stale.zip']))
    await pendingMore
    expect(actions.moreLoaded).not.toHaveBeenCalled()
  })
})
