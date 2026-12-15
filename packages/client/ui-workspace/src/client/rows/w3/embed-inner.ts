/**
 * Same-origin navigation bridge between the `dsh.embed` assistant shell and
 * the inner DSH Web application.
 *
 * The shell is the only sender the bridge accepts: it validates the exact
 * parent window, the origin, the channel from the iframe URL fragment, and the
 * envelope fields. The bridge reports readiness only after the identity
 * snapshot and the Workspace/Session lists are ready, mints an opaque thread
 * reference for the selected Session, and resolves shell commands against the
 * current authorized snapshots. Shell commands carry opaque references the
 * platform resolved, never a Session id supplied by the outer parent.
 *
 * @module dsh-client-ui-workspace/rows/w3/embed-inner
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { currentRowSessionId } from '../../tree.ts'

/** Protocol discriminator for the same-origin inner channel. */
export const EMBED_INNER_PROTOCOL = 'dsh.embed.inner'
/** Version of the same-origin inner channel. */
export const EMBED_INNER_VERSION = 1

/** URL fragment parameter that carries the inner channel id. */
export const EMBED_INNER_HASH_PARAM = 'dsh-embed-inner'

/** Maximum accepted size of one inner-channel JSON frame, in code units. */
const INNER_MAX_CHARS = 16 * 1024

/** Shell-to-inner navigation command after reference resolution. */
export type EmbedInnerCommand =
  | {
    readonly type: 'NAVIGATE'
    readonly requestId: string
    readonly action: 'open'
    readonly sessionId: string
  }
  | {
    readonly type: 'NAVIGATE'
    readonly requestId: string
    readonly action: 'new'
    readonly workspaceId?: string
  }

/** Inner-to-shell message. */
export type EmbedInnerReport =
  | { readonly type: 'INNER_READY' }
  | { readonly type: 'THREAD_CHANGED'; readonly threadRef: string }
  | { readonly type: 'NAV_RESULT'; readonly requestId: string; readonly ok: boolean; readonly code?: string }

/** Event-source minimal window surface used by the bridge. */
export interface EmbedInnerWindow {
  readonly origin: string
  readonly location: { readonly hash: string }
  readonly parent: unknown
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  setTimeout(handler: () => void, timeout: number): number
  clearTimeout(handle: number): void
}

/** Dependencies of {@link installEmbedInnerBridge}. */
export interface EmbedInnerBridgeOptions {
  readonly windowRef: EmbedInnerWindow
  readonly fetchImpl: typeof fetch
  readonly sessions: ObservableSnapshot<SessionListState>
  readonly workspaces: ObservableSnapshot<WorkspaceSnapshot>
  readonly openSession: (sessionId: SessionId) => void
  readonly startSession: (workspaceId?: WorkspaceId) => void
}

/** Running bridge handle. */
export interface EmbedInnerBridge {
  /** Remove the listener, subscriptions, and timers; idempotent. */
  dispose(): void
}

/**
 * Read and validate the inner channel id from a URL fragment.
 * @param hash - `location.hash`, with or without the leading `#`.
 * @returns the bounded channel id, or undefined when the fragment carries none.
 */
export function embedInnerChannel(hash: string): string | undefined {
  if (hash === '') return undefined
  let params: URLSearchParams
  try {
    params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
  } catch (error: unknown) {
    void error
    return undefined
  }
  const value = params.get(EMBED_INNER_HASH_PARAM)
  if (value === null || !/^[A-Za-z0-9_-]{16,128}$/u.test(value)) return undefined
  return value
}

/**
 * Parse one shell-to-inner frame for an exact channel.
 * @param raw - `MessageEvent.data`.
 * @param channel - channel id from the inner URL fragment.
 * @returns the command, or undefined for any malformed or foreign frame.
 */
export function parseEmbedInnerCommand(raw: unknown, channel: string): EmbedInnerCommand | undefined {
  if (typeof raw !== 'string' || raw.length > INNER_MAX_CHARS) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error: unknown) {
    void error
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.protocol !== EMBED_INNER_PROTOCOL || record.version !== EMBED_INNER_VERSION) return undefined
  if (record.channel !== channel) return undefined
  if (record.type !== 'NAVIGATE') return undefined
  if (typeof record.requestId !== 'string' || record.requestId.length < 8 || record.requestId.length > 128) return undefined
  if (record.action === 'open') {
    if (!onlyFields(record, ['protocol', 'version', 'channel', 'type', 'requestId', 'action', 'sessionId'])) return undefined
    if (!isBoundedString(record.sessionId, 1, 256)) return undefined
    return { type: 'NAVIGATE', requestId: record.requestId, action: 'open', sessionId: record.sessionId }
  }
  if (record.action === 'new') {
    if (!onlyFields(record, ['protocol', 'version', 'channel', 'type', 'requestId', 'action', 'workspaceId'])) return undefined
    if (record.workspaceId !== undefined && !isBoundedString(record.workspaceId, 1, 256)) return undefined
    return record.workspaceId === undefined
      ? { type: 'NAVIGATE', requestId: record.requestId, action: 'new' }
      : { type: 'NAVIGATE', requestId: record.requestId, action: 'new', workspaceId: record.workspaceId }
  }
  return undefined
}

/**
 * Install the inner navigation bridge. No listener, subscription, or request
 * is created when the page is not hosted by the embed shell (no channel).
 * @param options - window, fetch, controller snapshots, and navigation callbacks.
 * @returns a handle that removes every resource it created.
 */
export function installEmbedInnerBridge(options: EmbedInnerBridgeOptions): EmbedInnerBridge {
  const channel = embedInnerChannel(options.windowRef.location.hash)
  if (channel === undefined) return { dispose: () => {} }
  const { windowRef, fetchImpl, sessions, workspaces } = options
  let disposed = false
  let identityReady = false
  let readySent = false
  let currentSessionId: SessionId | undefined
  let reportedSessionId: SessionId | undefined
  let mintInFlight: SessionId | undefined
  let statusTimer: number | undefined
  const threadRefs = new Map<string, string>()
  const handledRequests = new Set<string>()

  const post = (report: EmbedInnerReport): void => {
    if (disposed) return
    ;(windowRef.parent as { postMessage(message: string, targetOrigin: string): void }).postMessage(
      JSON.stringify({ protocol: EMBED_INNER_PROTOCOL, version: EMBED_INNER_VERSION, channel, ...report }),
      windowRef.origin,
    )
  }

  const readJson = async (response: Response): Promise<Record<string, unknown> | undefined> => {
    if (!response.ok) return undefined
    const body: unknown = await response.json().catch(() => undefined)
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? body as Record<string, unknown>
      : undefined
  }

  const refreshStatus = (): void => {
    if (disposed || identityReady) return
    void Promise.resolve(fetchImpl(`${windowRef.origin}/api/embed/v1/status`, {
      credentials: 'same-origin', cache: 'no-store',
    })).then(readJson).then((body) => {
      if (disposed || identityReady) return
      if (body?.ok === true && typeof body.contextRef === 'string' && body.contextRef !== '') {
        identityReady = true
        evaluateReadiness()
        evaluateSelection()
        return
      }
      scheduleStatusRetry()
    }).catch(() => {
      scheduleStatusRetry()
    })
  }

  const scheduleStatusRetry = (): void => {
    if (disposed || identityReady || statusTimer !== undefined) return
    statusTimer = windowRef.setTimeout(() => {
      statusTimer = undefined
      refreshStatus()
    }, 750)
  }

  const evaluateReadiness = (): void => {
    if (disposed || readySent || !identityReady) return
    if (sessions.getSnapshot().phase !== 'ready' || workspaces.getSnapshot().phase !== 'ready') return
    readySent = true
    post({ type: 'INNER_READY' })
  }

  const evaluateSelection = (): void => {
    if (disposed || !readySent) return
    const snapshot = sessions.getSnapshot()
    const id = currentRowSessionId(snapshot)
    if (id !== currentSessionId) {
      currentSessionId = id
      reportedSessionId = undefined
      mintInFlight = undefined
    }
    if (id === undefined) return
    const existing = threadRefs.get(id)
    if (existing !== undefined) {
      if (reportedSessionId !== id) {
        reportedSessionId = id
        post({ type: 'THREAD_CHANGED', threadRef: existing })
      }
      return
    }
    if (mintInFlight === id) return
    mintInFlight = id
    void Promise.resolve(fetchImpl(`${windowRef.origin}/api/embed/v1/refs`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'thread', sessionId: id }),
    })).then(readJson).then((body) => {
      if (mintInFlight === id) mintInFlight = undefined
      if (disposed || body?.ok !== true || typeof body.ref !== 'string' || body.ref.length < 8) return
      threadRefs.set(id, body.ref)
      if (currentSessionId === id) {
        reportedSessionId = id
        post({ type: 'THREAD_CHANGED', threadRef: body.ref })
      }
    }).catch(() => {
      if (mintInFlight === id) mintInFlight = undefined
    })
  }

  const reportNavigation = (requestId: string, ok: boolean, code?: string): void => {
    post(code === undefined
      ? { type: 'NAV_RESULT', requestId, ok }
      : { type: 'NAV_RESULT', requestId, ok, code })
  }

  const handleCommand = (command: EmbedInnerCommand): void => {
    if (handledRequests.has(command.requestId)) return
    handledRequests.add(command.requestId)
    if (command.action === 'open') {
      const snapshot = sessions.getSnapshot()
      const summary = snapshot.byId[command.sessionId as SessionId]
      if (summary === undefined) {
        reportNavigation(command.requestId, false, 'SESSION_UNAVAILABLE')
        return
      }
      if (workspaces.getSnapshot().archivedSessionIds.includes(summary.id)) {
        reportNavigation(command.requestId, false, 'SESSION_ARCHIVED')
        return
      }
      options.openSession(summary.id)
      reportNavigation(command.requestId, true)
      return
    }
    if (command.workspaceId !== undefined) {
      const target = workspaces.getSnapshot().items.find(item => item.workspaceId === command.workspaceId)
      if (target === undefined) {
        reportNavigation(command.requestId, false, 'WORKSPACE_UNAVAILABLE')
        return
      }
      options.startSession(target.workspaceId)
      reportNavigation(command.requestId, true)
      return
    }
    // The outer parent's launch context names the current authorized context.
    // The inner controller resolves the target, so identity and access checks
    // stay in the service that owns the lists.
    options.startSession(isCurrentWorkspace(workspaces.getSnapshot(), currentSessionId))
    reportNavigation(command.requestId, true)
  }

  const onMessage = (event: MessageEvent): void => {
    if (disposed) return
    if (event.source !== windowRef.parent || event.origin !== windowRef.origin) return
    const command = parseEmbedInnerCommand(event.data, channel)
    if (command === undefined) return
    handleCommand(command)
  }

  const onSnapshot = (): void => {
    evaluateReadiness()
    evaluateSelection()
  }

  const disposeSessions = sessions.subscribe(onSnapshot)
  const disposeWorkspaces = workspaces.subscribe(onSnapshot)
  windowRef.addEventListener('message', onMessage)
  refreshStatus()
  evaluateReadiness()
  evaluateSelection()

  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      if (statusTimer !== undefined) windowRef.clearTimeout(statusTimer)
      windowRef.removeEventListener('message', onMessage)
      disposeSessions()
      disposeWorkspaces()
    },
  }
}

function isCurrentWorkspace(snapshot: WorkspaceSnapshot, sessionId: SessionId | undefined): WorkspaceId | undefined {
  if (sessionId === undefined) return undefined
  return snapshot.items.find(item => item.sessionIds.includes(sessionId))?.workspaceId
}

function onlyFields(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record)
  return keys.every(key => allowed.includes(key))
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max
}
