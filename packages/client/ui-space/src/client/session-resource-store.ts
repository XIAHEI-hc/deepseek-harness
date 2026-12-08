/**
 * Shared Session-panel state of one conversation's outputs, sources, and drafts.
 *
 * The two sections of the Session panel share this store, so opening either one
 * requests the conversation once and both render the same answer. Mutation
 * actions only fold an already-fetched answer into state; the injected face in
 * the plugin body owns the network call.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { SessionResourcePage, SessionResourceView, SessionResourcesView } from './api.ts'

/** One role whose page can be extended. */
export type SessionResourceLoadRole = 'outputs' | 'sources'

/** Loading and content state of the conversation-resource sections. */
export interface SessionResourcesState {
  /** `idle` before the first request, `loading`, `ready`, `error`, or `disabled` when the deployment has no asset space. */
  status: 'idle' | 'loading' | 'ready' | 'error' | 'disabled'
  /** Stable failure message when `status` is `error`; never contains a host path. */
  error: string | null
  /** Conversation the loaded answer belongs to. */
  sessionId: string | null
  outputs: readonly SessionResourceView[]
  sources: readonly SessionResourceView[]
  draftSources: readonly SessionResourceView[]
  counts: {
    readonly outputs: number | null
    readonly sources: number | null
    readonly draftSources: number | null
  }
  /** Continuation cursor of the output list, when another server page exists. */
  outputCursor: string | null
  /** Continuation cursor of the source list, when another server page exists. */
  sourceCursor: string | null
  /** Role currently extending its list, or null. */
  moreLoading: SessionResourceLoadRole | null
}

const INITIAL: SessionResourcesState = {
  status: 'idle',
  error: null,
  sessionId: null,
  outputs: [],
  sources: [],
  draftSources: [],
  counts: { outputs: 0, sources: 0, draftSources: 0 },
  outputCursor: null,
  sourceCursor: null,
  moreLoading: null,
}

/** Write set of the conversation-resource sections. */
export type SessionResourcesActions = {
  begin(draft: SessionResourcesState, sessionId: string): void
  loaded(draft: SessionResourcesState, view: SessionResourcesView): void
  moreStarted(draft: SessionResourcesState, role: SessionResourceLoadRole): void
  moreLoaded(draft: SessionResourcesState, role: SessionResourceLoadRole, page: Pick<SessionResourcePage, 'items' | 'nextCursor'>): void
  failed(draft: SessionResourcesState, message: string): void
  disabled(draft: SessionResourcesState): void
}

/**
 * Create the shared conversation-resources store.
 * @returns the store handle both panel sections register.
 */
export function createSessionResourcesStore(): EngineStoreHandle<SessionResourcesState, SessionResourcesActions> {
  return defineStore<SessionResourcesState, SessionResourcesActions>({
    init: () => ({ ...INITIAL, counts: { ...INITIAL.counts } }),
    actions: {
      begin(draft, sessionId) {
        draft.status = 'loading'
        draft.error = null
        draft.sessionId = sessionId
      },
      loaded(draft, view) {
        draft.status = 'ready'
        draft.error = null
        draft.sessionId = view.sessionId
        draft.outputs = [...view.outputs.items]
        draft.sources = [...view.sources.items]
        draft.draftSources = [...view.draftSources.items]
        draft.counts = { ...view.counts }
        draft.outputCursor = view.outputs.nextCursor
        draft.sourceCursor = view.sources.nextCursor
        draft.moreLoading = null
      },
      moreStarted(draft, role) {
        draft.moreLoading = role
      },
      moreLoaded(draft, role, page) {
        if (role === 'outputs') {
          draft.outputs = [...draft.outputs, ...page.items]
          draft.outputCursor = page.nextCursor
        } else {
          draft.sources = [...draft.sources, ...page.items]
          draft.sourceCursor = page.nextCursor
        }
        draft.moreLoading = null
      },
      failed(draft, message) {
        draft.status = 'error'
        draft.error = message
        draft.moreLoading = null
      },
      disabled(draft) {
        draft.status = 'disabled'
        draft.error = null
      },
    },
  })
}
