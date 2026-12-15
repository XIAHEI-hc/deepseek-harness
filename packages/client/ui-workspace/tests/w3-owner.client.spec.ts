/** W3 Web V2 composer ownership: personal, project, ungrouped, blank, and pending-list resolution. */
import { describe, expect, it } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { DEFAULT_WORKSPACE_DIRECTORY } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { resolveW3Owner } from '../src/client/rows/w3/owner.ts'

const sid = (id: string): SessionId => id as SessionId
const wid = (id: string): WorkspaceId => id as WorkspaceId

const summary = (id: string, blank = false): SessionSummary => ({
  id: sid(id), title: id, displayTitle: id, running: false, blank, updatedAt: 1, retainedBy: {},
})

const list = (...items: SessionSummary[]): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  phase: 'ready',
  projectionsBySession: {},
})

const workspace = (id: string, sessionIds: string[], extra: Partial<WorkspaceView> = {}): WorkspaceView => ({
  workspaceId: wid(id),
  path: `/space/${id}`,
  title: id,
  sessionIds: sessionIds.map(sid),
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...extra,
})

const snapshot = (
  items: readonly WorkspaceView[],
  options: { phase?: 'pending' | 'ready' } = {},
): WorkspaceSnapshot => ({
  items,
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: options.phase ?? 'ready',
  error: null,
})

describe('resolveW3Owner', () => {
  it('stays hidden for blank or unknown Sessions and until both lists are ready', () => {
    const blank = summary('blank', true)
    const chat = summary('chat')
    const project = workspace('project', ['chat'])
    expect(resolveW3Owner(list(blank), snapshot([project]), sid('blank'), 'Default')).toBeNull()
    expect(resolveW3Owner(list(blank), snapshot([project]), sid('missing'), 'Default')).toBeNull()
    expect(resolveW3Owner(
      { ...list(chat), phase: 'pending' },
      snapshot([project]),
      sid('chat'),
      'Default',
    )).toBeNull()
    expect(resolveW3Owner(list(chat), snapshot([project], { phase: 'pending' }), sid('chat'), 'Default')).toBeNull()
  })

  it('names the personal scope and the project scope of a non-blank Session', () => {
    const chat = summary('chat')
    const projectChat = summary('project-chat')
    const sessions = list(chat, projectChat)
    expect(resolveW3Owner(
      sessions,
      snapshot([workspace('personal', ['chat'], { personal: true })]),
      sid('chat'),
      'Default',
    )).toEqual({ kind: 'personal' })
    expect(resolveW3Owner(
      sessions,
      snapshot([workspace('p', ['project-chat'], { title: 'Alpha' })]),
      sid('project-chat'),
      'Default',
    )).toEqual({ kind: 'project', title: 'Alpha' })
  })

  it('reports ungrouped when no Workspace accounts for the Session and localizes an automatic title', () => {
    const chat = summary('chat')
    const auto = summary('auto')
    const sessions = list(chat, auto)
    expect(resolveW3Owner(sessions, snapshot([]), sid('chat'), 'Default')).toEqual({ kind: 'ungrouped' })
    expect(resolveW3Owner(
      sessions,
      snapshot([workspace('auto', ['auto'], { title: DEFAULT_WORKSPACE_DIRECTORY })]),
      sid('auto'),
      '默认工作区',
    )).toEqual({ kind: 'project', title: '默认工作区' })
  })
})
