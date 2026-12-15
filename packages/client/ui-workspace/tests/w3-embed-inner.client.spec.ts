/** Same-origin embed inner navigation bridge: readiness, opaque refs, authorization, and teardown. */
import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  embedInnerChannel, installEmbedInnerBridge, parseEmbedInnerCommand, type EmbedInnerWindow,
} from '../src/client/rows/w3/embed-inner.ts'

const CHANNEL = 'abcdef0123456789abcdef0123456789'
const ORIGIN = 'http://127.0.0.1:8080'
const sid = (id: string) => brandString<SessionId>(id)
const wid = (id: string) => brandString<WorkspaceId>(id)

function sessionState(ids: readonly string[], current?: string): SessionListState {
  const byId: SessionListState['byId'] = {}
  for (const id of ids) {
    byId[sid(id)] = {
      id: sid(id), displayTitle: id, running: false, blank: false, updatedAt: 1,
      retainedBy: id === current ? { mainView: 1 } : {},
    }
  }
  return { ids: ids.map(sid), byId, phase: 'ready', projectionsBySession: {} }
}

function workspaceState(
  workspaces: readonly { id: string; sessions: readonly string[] }[],
  archived: readonly string[] = [],
): WorkspaceSnapshot {
  return {
    items: workspaces.map(({ id, sessions }) => ({
      workspaceId: wid(id), path: `/space/${id}`, title: id, sessionIds: sessions.map(sid),
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    })),
    archivedSessionIds: archived.map(sid),
    pinnedSessionIds: [],
    state: 'idle', phase: 'ready', error: null,
  }
}

class Source<T> {
  private current: T
  private readonly listeners = new Set<() => void>()
  constructor(initial: T) { this.current = initial }
  getSnapshot = (): T => this.current
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  set = (next: T): void => {
    this.current = next
    for (const listener of [...this.listeners]) listener()
  }
  get listenerCount(): number { return this.listeners.size }
}

class FakeWindow implements EmbedInnerWindow {
  readonly origin = ORIGIN
  readonly location = { hash: `#dsh-embed-inner=${CHANNEL}` }
  readonly parent: { postMessage: ReturnType<typeof vi.fn> } = { postMessage: vi.fn() }
  readonly listeners = new Set<(event: MessageEvent) => void>()
  private readonly timers = new Map<number, () => void>()
  private nextTimer = 1
  addEventListener(_type: 'message', listener: (event: MessageEvent) => void): void { this.listeners.add(listener) }
  removeEventListener(_type: 'message', listener: (event: MessageEvent) => void): void { this.listeners.delete(listener) }
  setTimeout(handler: () => void): number {
    const id = this.nextTimer
    this.nextTimer += 1
    this.timers.set(id, handler)
    return id
  }
  clearTimeout(handle: number): void { this.timers.delete(handle) }
  get timerCount(): number { return this.timers.size }
  runTimers(): void {
    for (const [id, handler] of [...this.timers]) {
      this.timers.delete(id)
      handler()
    }
  }
  dispatch(event: MessageEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }
  reports(): Record<string, unknown>[] {
    return this.parent.postMessage.mock.calls.map((call) => {
      const parsed = JSON.parse(call[0] as string) as Record<string, unknown>
      const rest = { ...parsed }
      delete rest.protocol
      delete rest.version
      delete rest.channel
      return rest
    })
  }
}

function eventFrom(source: unknown, data: string, origin = ORIGIN): MessageEvent {
  const event = new MessageEvent('message', { data, origin })
  Object.defineProperty(event, 'source', { value: source })
  return event
}

function command(extra: Record<string, unknown>, channel = CHANNEL): string {
  return JSON.stringify({
    protocol: 'dsh.embed.inner', version: 1, channel, type: 'NAVIGATE',
    requestId: 'request-0001', ...extra,
  })
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function setup(options: { statusFailures?: number } = {}) {
  const win = new FakeWindow()
  const sessions = new Source(sessionState(['s1', 's2'], 's1'))
  const workspaces = new Source(workspaceState([
    { id: 'w1', sessions: ['s1'] }, { id: 'w2', sessions: ['s2'] },
  ]))
  const openSession = vi.fn()
  const startSession = vi.fn()
  const requests: { url: string; body: unknown }[] = []
  let statusFailures = options.statusFailures ?? 0
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined
    requests.push({ url, body })
    if (url.endsWith('/api/embed/v1/status')) {
      if (statusFailures > 0) {
        statusFailures -= 1
        return response({}, 503)
      }
      return response({ ok: true, contextRef: 'context-1' })
    }
    if (url.endsWith('/api/embed/v1/refs')) {
      return response({ ok: true, kind: 'thread', ref: `ref-${(body as { sessionId: string }).sessionId}-000000` })
    }
    return response({}, 404)
  }
  const bridge = installEmbedInnerBridge({
    windowRef: win, fetchImpl, sessions, workspaces, openSession,
    startSession: (workspaceId) => { startSession(workspaceId) },
  })
  return { win, sessions, workspaces, openSession, startSession, bridge, requests }
}

describe('embed inner channel and command parsing', () => {
  it('reads only a bounded channel from the fragment', () => {
    expect(embedInnerChannel('')).toBeUndefined()
    expect(embedInnerChannel('#other=1')).toBeUndefined()
    expect(embedInnerChannel('#dsh-embed-inner=short')).toBeUndefined()
    expect(embedInnerChannel(`#dsh-embed-inner=${CHANNEL}`)).toBe(CHANNEL)
    expect(embedInnerChannel(`#x=1&dsh-embed-inner=${CHANNEL}`)).toBe(CHANNEL)
  })

  it('accepts only complete shell navigation commands for the exact channel', () => {
    expect(parseEmbedInnerCommand(command({ action: 'open', sessionId: 's1' }), CHANNEL))
      .toEqual({ type: 'NAVIGATE', requestId: 'request-0001', action: 'open', sessionId: 's1' })
    expect(parseEmbedInnerCommand(command({ action: 'new', workspaceId: 'w1' }), CHANNEL))
      .toEqual({ type: 'NAVIGATE', requestId: 'request-0001', action: 'new', workspaceId: 'w1' })
    expect(parseEmbedInnerCommand(command({ action: 'new' }), CHANNEL))
      .toEqual({ type: 'NAVIGATE', requestId: 'request-0001', action: 'new' })
    for (const invalid of [
      'not-json',
      JSON.stringify({ protocol: 'other', version: 1, channel: CHANNEL, type: 'NAVIGATE', requestId: 'request-0001', action: 'new' }),
      command({ action: 'new' }, 'other-channel-0001'),
      command({ action: 'new', extra: 'x' }),
      command({ action: 'open' }),
      command({ action: 'open', sessionId: '' }),
      command({ action: 'move' }),
      command({ action: 'new', workspaceId: 1 }),
      JSON.stringify({ protocol: 'dsh.embed.inner', version: 1, channel: CHANNEL, type: 'OTHER', requestId: 'request-0001' }),
    ]) {
      expect(parseEmbedInnerCommand(invalid, CHANNEL)).toBeUndefined()
    }
    expect(parseEmbedInnerCommand(command({ action: 'new' }), CHANNEL)).toBeDefined()
    expect(parseEmbedInnerCommand(1, CHANNEL)).toBeUndefined()
  })
})

describe('embed inner bridge', () => {
  it('stays inert without a channel', () => {
    const win = new FakeWindow()
    win.location.hash = ''
    const bridge = installEmbedInnerBridge({
      windowRef: win, fetchImpl: async () => response({}),
      sessions: new Source(sessionState([])), workspaces: new Source(workspaceState([])),
      openSession: () => {}, startSession: () => {},
    })
    expect(win.listeners.size).toBe(0)
    bridge.dispose()
  })

  it('waits for identity and lists, then reports ready and the current Session reference', async () => {
    const ctx = setup()
    await vi.waitFor(() => {
      const types = ctx.win.reports().map(report => report.type)
      expect(types).toContain('INNER_READY')
      expect(types).toContain('THREAD_CHANGED')
    })
    const reports = ctx.win.reports()
    expect(reports).toContainEqual(expect.objectContaining({ type: 'THREAD_CHANGED', threadRef: 'ref-s1-000000' }))
    expect(ctx.requests.map(request => request.url)).toEqual([
      `${ORIGIN}/api/embed/v1/status`, `${ORIGIN}/api/embed/v1/refs`,
    ])
    // Selection and snapshot churn do not repost an unchanged reference.
    const before = ctx.win.reports().length
    ctx.sessions.set(sessionState(['s1', 's2'], 's1'))
    expect(ctx.win.reports().length).toBe(before)
    ctx.sessions.set(sessionState(['s1', 's2'], 's2'))
    await vi.waitFor(() => {
      expect(ctx.win.reports()).toContainEqual(expect.objectContaining({ type: 'THREAD_CHANGED', threadRef: 'ref-s2-000000' }))
    })
    ctx.bridge.dispose()
    expect(ctx.win.listeners.size).toBe(0)
    expect(ctx.sessions.listenerCount).toBe(0)
    expect(ctx.workspaces.listenerCount).toBe(0)
    ctx.bridge.dispose()
  })

  it('navigates only through current authorized snapshots and reports results', async () => {
    const ctx = setup()
    await vi.waitFor(() => { expect(ctx.win.listeners.size).toBe(1) })
    await vi.waitFor(() => { expect(ctx.win.reports().some(report => report.type === 'THREAD_CHANGED')).toBe(true) })

    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-open-1', action: 'open', sessionId: 's2' })))
    expect(ctx.openSession).toHaveBeenCalledWith(sid('s2'))
    expect(ctx.win.reports()).toContainEqual({ type: 'NAV_RESULT', requestId: 'request-open-1', ok: true })

    // Duplicate request ids and frames from another source or origin do nothing.
    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-open-1', action: 'open', sessionId: 's2' })))
    ctx.win.dispatch(eventFrom({ postMessage: () => {} }, command({ requestId: 'request-open-2', action: 'open', sessionId: 's2' })))
    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-open-3', action: 'open', sessionId: 's2' }), 'http://elsewhere.test'))
    expect(ctx.openSession).toHaveBeenCalledTimes(1)
    expect(ctx.win.reports()).not.toContainEqual(expect.objectContaining({ requestId: 'request-open-2' }))

    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-missing', action: 'open', sessionId: 'missing' })))
    expect(ctx.win.reports()).toContainEqual({
      type: 'NAV_RESULT', requestId: 'request-missing', ok: false, code: 'SESSION_UNAVAILABLE',
    })
    ctx.workspaces.set(workspaceState([
      { id: 'w1', sessions: ['s1'] }, { id: 'w2', sessions: ['s2'] },
    ], ['s2']))
    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-archived', action: 'open', sessionId: 's2' })))
    expect(ctx.win.reports()).toContainEqual({
      type: 'NAV_RESULT', requestId: 'request-archived', ok: false, code: 'SESSION_ARCHIVED',
    })
    expect(ctx.openSession).toHaveBeenCalledTimes(1)

    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-new-w2', action: 'new', workspaceId: 'w2' })))
    expect(ctx.startSession).toHaveBeenCalledWith(wid('w2'))
    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-new-missing', action: 'new', workspaceId: 'missing' })))
    expect(ctx.win.reports()).toContainEqual({
      type: 'NAV_RESULT', requestId: 'request-new-missing', ok: false, code: 'WORKSPACE_UNAVAILABLE',
    })
    ctx.win.dispatch(eventFrom(ctx.win.parent, command({ requestId: 'request-new-current', action: 'new' })))
    expect(ctx.startSession).toHaveBeenLastCalledWith(wid('w1'))
    expect(ctx.win.reports()).toContainEqual({ type: 'NAV_RESULT', requestId: 'request-new-current', ok: true })

    // Malformed frames and caller-supplied ids never arrive as navigation.
    ctx.win.dispatch(eventFrom(ctx.win.parent, 'not-json'))
    ctx.win.dispatch(eventFrom(ctx.win.parent, JSON.stringify({ protocol: 'dsh.embed.inner' })))
    expect(ctx.openSession).toHaveBeenCalledTimes(1)
    ctx.bridge.dispose()
  })

  it('retries the embed status until the identity snapshot is available', async () => {
    const ctx = setup({ statusFailures: 1 })
    await vi.waitFor(() => { expect(ctx.requests).toHaveLength(1) })
    await vi.waitFor(() => { expect(ctx.win.timerCount).toBe(1) })
    expect(ctx.win.reports().map(report => report.type)).not.toContain('INNER_READY')
    ctx.win.runTimers()
    await vi.waitFor(() => {
      expect(ctx.win.reports().map(report => report.type)).toContain('INNER_READY')
    })
    ctx.bridge.dispose()
  })
})
