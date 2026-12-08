/**
 * Fetch orchestration of the conversation-resource sections.
 *
 * One loader owns every in-flight request. Starting a new conversation load
 * aborts the previous one and bumps its generation, so a slow response for a
 * conversation the panel already left can never overwrite the current answer.
 * The panel component owns polling; this loader only coalesces and guards
 * requests, which keeps login/logout and panel-close teardown one dispose.
 */
import { SpaceApiError, type SessionResourcePage, type SessionResourcesQuery, type SessionResourcesView } from './api.ts'

/** One role whose list can be extended. */
export type SessionResourceLoadRole = 'outputs' | 'sources'

/** Network face both sections receive from the plugin body. */
export interface SessionResourcesFace {
  /** Request both groups once; repeat calls before the answer arrives share one request. */
  load(this: void): Promise<void>
  /** Request both groups again after a failure or a deliberate refresh. */
  retry(this: void): Promise<void>
  /** Extend one role's list with its next server page. */
  loadMore(this: void, role: SessionResourceLoadRole, cursor: string): Promise<void>
}

/** Writes the loader applies to the shared store. */
export interface SessionResourcesActions {
  begin(this: void, sessionId: string): void
  loaded(this: void, view: SessionResourcesView): void
  moreStarted(this: void, role: SessionResourceLoadRole): void
  moreLoaded(this: void, role: SessionResourceLoadRole, page: Pick<SessionResourcePage, 'items' | 'nextCursor'>): void
  failed(this: void, message: string): void
  disabled(this: void): void
}

/** The API surface the loader needs. */
export interface SessionResourcesApi {
  sessionResources(sessionId: string, query: SessionResourcesQuery): Promise<SessionResourcesView>
}

/** One conversation's in-flight request and its last applied state. */
interface LoadEntry {
  /** False after an invalidation, so the next watch load fetches again. */
  loaded: boolean
  /** Current request, shared by concurrent callers. */
  pending: Promise<void> | undefined
  /** Monotonic guard; a response with an older value is stale. */
  generation: number
  abort: AbortController | undefined
  actions: SessionResourcesActions | undefined
}

/** Loader tuning. */
export interface SessionResourceLoaderOptions {
  /** Rows requested per role. */
  readonly pageSize?: number
}

/** Guarded conversation-resource fetches for every Session the panel showed. */
export class SessionResourceLoader {
  private readonly api: SessionResourcesApi
  private readonly pageSize: number
  private readonly entries = new Map<string, LoadEntry>()
  private disposed = false

  /** @param api - browser space client. @param options - page size. */
  constructor(api: SessionResourcesApi, options: SessionResourceLoaderOptions = {}) {
    this.api = api
    this.pageSize = options.pageSize ?? 50
  }

  /**
   * Build the face one section registration uses.
   * @param sessionId - conversation the registration renders.
   * @param actions - baked writes of the shared store.
   * @returns the load, retry, and paging callbacks.
   */
  face(sessionId: string, actions: SessionResourcesActions): SessionResourcesFace {
    const entry = this.entry(sessionId)
    entry.actions = actions
    return {
      load: () => this.load(sessionId, false),
      retry: () => this.load(sessionId, true),
      loadMore: async (role, cursor) => this.loadMore(sessionId, role, cursor),
    }
  }

  /**
   * Mark one conversation stale, or every conversation when no id is named.
   * A watched section's next load fetches again even when the previous answer
   * had succeeded; an unmounted section reloads when it mounts next.
   * @param sessionId - conversation to invalidate; omitted invalidates all.
   */
  invalidate(sessionId?: string): void {
    for (const [key, entry] of this.entries) {
      if (sessionId !== undefined && key !== sessionId) continue
      entry.loaded = false
    }
  }

  /** Abort every request and refuse later responses. Called when the plugin fiber disposes. */
  dispose(): void {
    this.disposed = true
    for (const entry of this.entries.values()) {
      entry.abort?.abort()
      entry.generation += 1
    }
    this.entries.clear()
  }

  /**
   * Read one conversation, coalescing concurrent loads and refusing stale answers.
   * @param sessionId - conversation to read.
   * @param force - fetch even when the previous answer is current.
   * @returns a promise settling with this session's applied attempt.
   */
  private load(sessionId: string, force: boolean): Promise<void> {
    const entry = this.entry(sessionId)
    if (!force && entry.loaded) return entry.pending ?? Promise.resolve()
    if (entry.pending !== undefined) return entry.pending
    const actions = entry.actions
    if (actions === undefined) return Promise.resolve()
    this.abortOthers(sessionId)
    const controller = new AbortController()
    entry.abort = controller
    const generation = ++entry.generation
    actions.begin(sessionId)
    const pending = (async (): Promise<void> => {
      try {
        const view = await this.api.sessionResources(sessionId, { role: 'all', limit: this.pageSize })
        if (!this.current(entry, generation)) return
        entry.loaded = true
        actions.loaded(view)
      } catch (error) {
        if (!this.current(entry, generation)) return
        if (error instanceof SpaceApiError && error.code === 'space-disabled') {
          entry.loaded = true
          actions.disabled()
          return
        }
        actions.failed(error instanceof Error ? error.message : 'load-failed')
      } finally {
        if (entry.generation === generation) {
          entry.pending = undefined
          entry.abort = undefined
        }
      }
    })()
    entry.pending = pending
    return pending
  }

  /**
   * Extend one role's list with its next server page.
   * @param sessionId - conversation to read.
   * @param role - role being extended.
   * @param cursor - opaque server cursor.
   */
  private async loadMore(sessionId: string, role: SessionResourceLoadRole, cursor: string): Promise<void> {
    const entry = this.entry(sessionId)
    const actions = entry.actions
    if (actions === undefined) return
    const generation = entry.generation
    actions.moreStarted(role)
    try {
      const view = await this.api.sessionResources(sessionId, {
        role: role === 'outputs' ? 'output' : 'source',
        limit: this.pageSize,
        ...(role === 'outputs' ? { outputCursor: cursor } : { sourceCursor: cursor }),
      })
      if (!this.current(entry, generation)) return
      actions.moreLoaded(role, role === 'outputs' ? view.outputs : view.sources)
    } catch (error) {
      if (!this.current(entry, generation)) return
      actions.failed(error instanceof Error ? error.message : 'load-failed')
    }
  }

  /** Read or create one conversation entry. */
  private entry(sessionId: string): LoadEntry {
    if (this.disposed) throw new Error('session-resource loader is disposed')
    let entry = this.entries.get(sessionId)
    if (entry === undefined) {
      entry = { loaded: false, pending: undefined, generation: 0, abort: undefined, actions: undefined }
      this.entries.set(sessionId, entry)
    }
    return entry
  }

  /** Abort every other conversation's in-flight request; the panel shows one at a time. */
  private abortOthers(sessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (key === sessionId) continue
      entry.abort?.abort()
      entry.abort = undefined
      entry.generation += 1
      entry.pending = undefined
      entry.loaded = false
    }
  }

  /** Report whether a response still belongs to the current attempt. */
  private current(entry: LoadEntry, generation: number): boolean {
    return !this.disposed && entry.generation === generation
  }
}
