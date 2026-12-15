/**
 * W3 Web V2 composer ownership resolution: the personal, project, or ungrouped
 * scope of a non-blank Session.
 *
 * @module dsh-client-ui-workspace/rows/w3/owner
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The scope displayed above the V2 composer. */
export type W3Owner =
  | { readonly kind: 'personal' }
  | { readonly kind: 'project'; readonly title: string }
  | { readonly kind: 'ungrouped' }

/**
 * Resolve the ownership line for one Session.
 * @param sessions - Authorized Session list state.
 * @param workspaces - Authorized Workspace list state.
 * @param sessionId - Session displayed by the composer.
 * @param defaultName - Localized default project title.
 * @returns the owner, or null for a blank/unknown Session or while either list is not ready.
 */
export function resolveW3Owner(
  sessions: SessionListState,
  workspaces: WorkspaceSnapshot,
  sessionId: SessionId,
  defaultName: string,
): W3Owner | null {
  const summary = sessions.byId[sessionId]
  if (summary === undefined || summary.blank || sessions.phase !== 'ready' || workspaces.phase !== 'ready') return null
  const workspace = workspaces.items.find(item => item.sessionIds.includes(sessionId))
  if (workspace === undefined) return { kind: 'ungrouped' }
  if (workspace.personal === true) return { kind: 'personal' }
  return { kind: 'project', title: workspaceDisplayTitle(workspace.title, defaultName) }
}
