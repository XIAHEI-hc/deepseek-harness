/** W3 Web V2 sidebar projection: two regions over one authorized Session snapshot. */
import { describe, expect, it } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { projectW3Sidebar } from '../src/client/rows/w3/projection.ts'

const sid = (id: string): SessionId => id as SessionId
const wid = (id: string): WorkspaceId => id as WorkspaceId
const summary = (
  id: string,
  updatedAt: number,
  extra: Partial<Pick<SessionSummary, 'blank' | 'origin' | 'parentId' | 'running' | 'title'>> = {},
): SessionSummary => ({
  id: sid(id), title: id, displayTitle: id, running: false, blank: false, updatedAt, retainedBy: {}, ...extra,
})
const list = (...items: SessionSummary[]): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  phase: 'ready',
  projectionsBySession: {},
})
const workspace = (id: string, sessionIds: string[], extra: Partial<WorkspaceView> = {}): WorkspaceView => ({
  workspaceId: wid(id), path: `/space/${id}`, title: id, sessionIds: sessionIds.map(sid),
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra,
})
const snapshot = (
  items: readonly WorkspaceView[],
  options: { pinned?: readonly string[]; archived?: readonly string[]; phase?: 'pending' | 'ready'; error?: WorkspaceSnapshot['error'] } = {},
): WorkspaceSnapshot => ({
  items,
  archivedSessionIds: (options.archived ?? []).map(sid),
  pinnedSessionIds: (options.pinned ?? []).map(sid),
  state: 'idle',
  phase: options.phase ?? 'ready',
  error: options.error ?? null,
})
const pendingInteraction = (
  kind: 'approval' | 'plan-review' | 'question',
  id: string,
): SessionPendingInteractionBase => ({
  key: `key-${id}`, kind, sessionId: sid(id),
})
const status = (
  overrides: Partial<Omit<SessionStatus, 'pendingInteraction'>> & { pendingInteraction?: SessionPendingInteractionBase } = {},
): SessionStatus => {
  const { pendingInteraction: pending, ...rest } = overrides
  return {
    running: false,
    pendingInteraction: pending as SessionStatus['pendingInteraction'],
    completionUnread: false,
    completionFailed: false,
    ...rest,
  }
}
const statusesOf = (...entries: readonly (readonly [string, SessionStatus])[]): SessionStatusSnapshot =>
  new Map(entries.map(([id, value]) => [sid(id), value] as const))

describe('projectW3Sidebar', () => {
  it('returns no stale rows until both snapshots are ready', () => {
    const item = summary('a', 1)
    const ready = workspace('P', ['a'])
    expect(projectW3Sidebar({
      sessions: { ...list(item), phase: 'pending' },
      workspaces: snapshot([ready]),
      statuses: new Map(),
    })).toMatchObject({ loading: true, recent: [], recentTotal: 0, projects: [], pendingCount: 0 })
    expect(projectW3Sidebar({
      sessions: list(item),
      workspaces: snapshot([ready], { phase: 'pending' }),
      statuses: new Map(),
    })).toMatchObject({ loading: true, recent: [], projects: [], pendingCount: 0 })
  })

  it('keeps the personal Workspace out of projects and shares one node between regions', () => {
    const personalSession = summary('me-chat', 30)
    const projectSession = summary('p-chat', 20)
    const output = projectW3Sidebar({
      sessions: list(personalSession, projectSession),
      workspaces: snapshot([
        workspace('me', ['me-chat'], { personal: true, title: 'Personal' }),
        workspace('P', ['p-chat'], { title: 'Project P' }),
        workspace('Q', [], { title: 'Project Q' }),
      ]),
      statuses: new Map(),
    })
    expect(output.loading).toBe(false)
    expect(output.projects.map(project => project.workspaceId)).toEqual([wid('P'), wid('Q')])
    expect(output.projects[1]?.rows).toEqual([])
    expect(output.projectTotal).toBe(2)
    expect(output.recent.map(row => row.node.id)).toEqual([sid('me-chat'), sid('p-chat')])
    expect(output.recent[0]?.workspaceId).toBe(wid('me'))
    expect(output.recent[1]?.node).toBe(output.projects[0]?.rows[0])
  })

  it('filters blank, archived, subagent, and side rows while keeping top-level branches and ungrouped records', () => {
    const output = projectW3Sidebar({
      sessions: list(
        summary('a', 5),
        summary('branch', 4, { parentId: sid('a') }),
        summary('draft', 9, { blank: true }),
        summary('archived', 8),
        summary('child', 7, { origin: 'subagent' }),
        summary('side', 6, { origin: 'side' }),
        summary('stray', 3),
      ),
      workspaces: snapshot([workspace('P', ['a', 'branch', 'draft', 'archived', 'child', 'side'])], {
        archived: ['archived'],
      }),
      statuses: new Map(),
    })
    expect(output.recent.map(row => row.node.id)).toEqual([sid('a'), sid('branch'), sid('stray')])
    expect(output.recent.find(row => row.node.id === sid('stray'))?.workspaceId).toBeUndefined()
    expect(output.recentTotal).toBe(3)
    expect(output.projects[0]?.rows.map(node => node.id)).toEqual([sid('a'), sid('branch')])
    expect(output.projects[0]?.sessionCount).toBe(2)
  })

  it('keeps pinned rows outside the quota and orders same-time rows stably', () => {
    const output = projectW3Sidebar({
      sessions: list(summary('z', 0), summary('b', 3), summary('a', 3), summary('a', 3)),
      workspaces: snapshot([workspace('P', ['z', 'b', 'a'])], { pinned: ['z'] }),
      statuses: new Map(),
      recentLimit: 1,
    })
    expect(output.recent.map(row => row.node.id)).toEqual([sid('z'), sid('a')])
    expect(output.recentTotal).toBe(3)
    // Project previews keep recency order; the same pinned node still carries its pin marker.
    expect(output.projects[0]?.rows.map(node => node.id)).toEqual([sid('a'), sid('b'), sid('z')])
    expect(output.projects[0]?.rows[2]?.pinned).toBe(true)
  })

  it('orders several pins by the Host pin order rather than recency', () => {
    const output = projectW3Sidebar({
      sessions: list(summary('first', 1), summary('second', 2), summary('ordinary', 99)),
      workspaces: snapshot([workspace('P', ['first', 'second', 'ordinary'])], { pinned: ['first', 'second'] }),
      statuses: new Map(),
    })
    expect(output.recent.map(row => row.node.id)).toEqual([sid('first'), sid('second'), sid('ordinary')])
  })

  it('counts all visible Sessions, previews five project rows, and counts pending Sessions once', () => {
    const items = Array.from({ length: 1000 }, (_, index) => summary(String(index), index))
    const ids = items.map(item => item.id)
    const output = projectW3Sidebar({
      sessions: list(...items),
      workspaces: snapshot([workspace('P', ids)]),
      statuses: statusesOf(
        ['0', status({ pendingInteraction: pendingInteraction('approval', '0') })],
        ['1', status({ pendingInteraction: pendingInteraction('plan-review', '1') })],
        ['2', status({ pendingInteraction: pendingInteraction('question', '2') })],
      ),
      recentLimit: 2,
      projectLimit: 5,
    })
    expect(output.recent.length).toBe(2)
    expect(output.recentTotal).toBe(1000)
    expect(output.projects[0]?.rows.length).toBe(5)
    expect(output.projects[0]?.sessionCount).toBe(1000)
    expect(output.pendingCount).toBe(3)
  })

  it('removes an archived Session from both regions at once', () => {
    const output = projectW3Sidebar({
      sessions: list(summary('a', 2), summary('b', 1)),
      workspaces: snapshot([workspace('P', ['a'])], { archived: ['a'] }),
      statuses: new Map(),
    })
    expect(output.recent.map(row => row.node.id)).toEqual([sid('b')])
    expect(output.projects[0]).toMatchObject({ rows: [], sessionCount: 0 })
    expect(output.recentTotal).toBe(1)
  })

  it('surfaces a Workspace-list failure instead of presenting a fake empty project list', () => {
    const output = projectW3Sidebar({
      sessions: list(summary('a', 1)),
      workspaces: snapshot([], { error: new RemoteError('gateway/internal', 'list failed', {}) }),
      statuses: new Map(),
    })
    expect(output.loading).toBe(false)
    expect(output.error).toEqual({ code: 'gateway/internal', message: 'list failed' })
  })
})
