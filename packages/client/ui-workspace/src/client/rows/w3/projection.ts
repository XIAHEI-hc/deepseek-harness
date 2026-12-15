/**
 * W3 Web V2 sidebar projection: one authorized Session snapshot split into the
 * recent list and the project list.
 *
 * The projection is pure. Blank, archived, subagent, and side records never
 * enter either list; a Session that belongs to no listed project remains
 * openable in Recent without an owner. Pinned Sessions stand outside the
 * recent limit, ordinary rows keep the stable recency order, and a project
 * preview is a recency slice of its own members. The two regions share the
 * same immutable Session node objects and the same status snapshot.
 *
 * @module dsh-client-ui-workspace/rows/w3/projection
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { deriveFlat, orderByRecency, sessionMemberIds, type SessionNode } from '../../tree.ts'

/** One Recent row and the listed Workspace that owns it when any. */
export interface W3SidebarRow {
  readonly node: SessionNode
  /** Owning Workspace id; absent for a visible ungrouped record. */
  readonly workspaceId?: WorkspaceId
}

/** One project row group for the sidebar. */
export interface W3SidebarProject {
  readonly workspaceId: WorkspaceId
  readonly title: string
  /** Recency-ordered preview, at most the project limit. */
  readonly rows: readonly SessionNode[]
  /** Every visible non-blank Session accounted to the project. */
  readonly sessionCount: number
}

/** Inputs of {@link projectW3Sidebar}. */
export interface W3SidebarInput {
  readonly sessions: SessionListState
  readonly workspaces: WorkspaceSnapshot
  readonly statuses: SessionStatusSnapshot
  /** Ordinary Recent rows kept below the pinned block; 10 when omitted. */
  readonly recentLimit?: number
  /** Maximum preview rows under one project; 5 when omitted. */
  readonly projectLimit?: number
}

/** Projection result consumed by the W3 browser. */
export interface W3SidebarProjection {
  /** True until both Host snapshots are ready; no stale rows are returned meanwhile. */
  readonly loading: boolean
  /** Pinned rows followed by the visible recency slice. */
  readonly recent: readonly W3SidebarRow[]
  /** Every visible non-blank Session, independent of the recent limit. */
  readonly recentTotal: number
  /** Authorized projects in Host order, without the personal Workspace. */
  readonly projects: readonly W3SidebarProject[]
  /** Authorized project count, independent of the recent limit. */
  readonly projectTotal: number
  /** Unique Sessions currently waiting for a human decision. */
  readonly pendingCount: number
  /** Workspace-list failure when the Host reports one; the caller shows it instead of an empty state. */
  readonly error: { readonly code: string; readonly message: string } | null
}

/**
 * Derive every visible top-level Session node from the authorized snapshots.
 * @param sessions - Session list snapshot.
 * @param workspaces - Workspace list snapshot, including archive membership.
 * @param statuses - unified Session status snapshot.
 * @returns non-blank, non-archived, non-subagent nodes in stable recency order, deduplicated by id.
 */
export function visibleW3Sessions(
  sessions: SessionListState,
  workspaces: WorkspaceSnapshot,
  statuses: SessionStatusSnapshot,
): readonly SessionNode[] {
  if (sessions.phase !== 'ready' || workspaces.phase !== 'ready') return []
  const rowState = {
    pinnedSessionIds: workspaces.pinnedSessionIds,
    archivedSessionIds: workspaces.archivedSessionIds,
    archivedFilter: 'default' as const,
  }
  const members = orderByRecency(sessionMemberIds(sessions), sessions.byId)
  const seen = new Set<SessionId>()
  return deriveFlat(sessions, members, rowState, statuses).filter((node) => {
    if (node.blank || seen.has(node.id)) return false
    seen.add(node.id)
    return true
  })
}

/**
 * Project one authorized Session and Workspace snapshot.
 * @param input - Session, Workspace, status snapshots and the two display limits.
 * @returns the two-region projection with pending and total counts.
 */
export function projectW3Sidebar(input: W3SidebarInput): W3SidebarProjection {
  const { sessions, workspaces, statuses } = input
  const error = workspaces.error === null
    ? null
    : { code: workspaces.error.code, message: workspaces.error.message }
  if (sessions.phase !== 'ready' || workspaces.phase !== 'ready') {
    return {
      loading: true, recent: [], recentTotal: 0, projects: [], projectTotal: 0, pendingCount: 0, error,
    }
  }
  const recentLimit = input.recentLimit ?? 10
  const projectLimit = input.projectLimit ?? 5
  const all = visibleW3Sessions(sessions, workspaces, statuses)
  const pinOrder = new Map<SessionId, number>(
    workspaces.pinnedSessionIds.map((id, index) => [id, index]),
  )
  const pinned = all
    .filter(node => node.pinned)
    .sort((left, right) => (pinOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER)
      - (pinOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER))
  const ordinary = all.filter(node => !node.pinned)
  const recentNodes = [...pinned, ...ordinary.slice(0, recentLimit)]

  const ownerBySession = new Map<SessionId, WorkspaceId>()
  for (const workspace of workspaces.items) {
    for (const sessionId of workspace.sessionIds) {
      if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, workspace.workspaceId)
    }
  }
  const nodeById = new Map(all.map(node => [node.id, node]))
  const recent: W3SidebarRow[] = recentNodes.map((node) => {
    const workspaceId = ownerBySession.get(node.id)
    return workspaceId === undefined ? { node } : { node, workspaceId }
  })
  // Project previews reuse the same Session nodes as Recent: the two entries
  // of one Session are one projection, so a title, status, or archive update
  // changes both without a second fetch or an extra node identity.
  const projects: W3SidebarProject[] = workspaces.items
    .filter(workspace => workspace.personal !== true)
    .map((workspace) => {
      const rows = workspace.sessionIds
        .filter(id => ownerBySession.get(id) === workspace.workspaceId)
        .flatMap((id) => {
          const node = nodeById.get(id)
          return node === undefined ? [] : [node]
        })
        .sort((left, right) => right.updatedAt - left.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      return {
        workspaceId: workspace.workspaceId,
        title: workspace.title,
        rows: rows.slice(0, projectLimit),
        sessionCount: rows.length,
      }
    })
  const pendingCount = new Set(
    all.filter(node => node.pendingInteraction !== undefined).map(node => node.id),
  ).size
  return {
    loading: false,
    recent,
    recentTotal: all.length,
    projects,
    projectTotal: projects.length,
    pendingCount,
    error,
  }
}
