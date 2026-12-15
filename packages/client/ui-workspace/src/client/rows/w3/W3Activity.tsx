/**
 * W3 Web V2 activity page: Sessions that need a human decision, then running,
 * failed, and unread-completed conversations. The page is a root `main` panel
 * reached from the sidebar's Pending entry; a row returns to its Session.
 *
 * @module dsh-client-ui-workspace/rows/w3/W3Activity
 */
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { IconChevronLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionNode } from '../../tree.ts'
import { visibleW3Sessions } from './projection.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import css from './W3Activity.module.css'

/** Main-panel key owned by the W3 activity page. */
export const W3_ACTIVITY_PANEL = 'w3-activity'

/** Injected navigation callbacks of the activity page. */
export interface W3ActivityInjected {
  /** Return to a Session and the Conversation main view. */
  openSession: (sessionId: SessionId) => void
  /** Leave the panel and return to the Conversation. */
  closePanel: () => void
  /** Connection lifecycle used to retain the last confirmed activity while offline. */
  readonly hooks: {
    readonly connectionState: HostObservable<ConnectionState | undefined>
  }
}

/** Full props of the W3 activity page. */
export type W3ActivityProps = PropsRuntime<'main'> & PropsLocale<'workspace'> & InjectFace<W3ActivityInjected>

function pendingLabel(node: SessionNode, t: W3ActivityProps['t']): string | undefined {
  switch (node.pendingInteraction) {
    case 'approval': return t('status.waitingApproval')
    case 'plan-review': return t('status.planReview')
    case 'question': return t('status.waitingAnswer')
    default: return undefined
  }
}

function subtaskLabel(node: SessionNode, t: W3ActivityProps['t']): string | undefined {
  if (node.runningSubagentCount === 0) return undefined
  return t(
    node.runningSubagentCount === 1 ? 'status.subagentsRunning.one' : 'status.subagentsRunning.other',
    { n: node.runningSubagentCount },
  )
}

function pendingPriority(node: SessionNode, index: number): number {
  const rank = node.pendingInteraction === 'approval' ? 0 : node.pendingInteraction === 'plan-review' ? 1 : 2
  return rank * 1_000_000 + index
}

function otherPriority(node: SessionNode, index: number): number {
  const active = node.running || node.runningSubagentCount > 0
  const rank = active ? 0 : node.failed ? 1 : 2
  return rank * 1_000_000 + index
}

function pendingRowLabels(node: SessionNode, t: W3ActivityProps['t']): readonly string[] {
  const labels: string[] = []
  const pending = pendingLabel(node, t)
  if (pending !== undefined) labels.push(pending)
  const subtasks = subtaskLabel(node, t)
  if (subtasks !== undefined) labels.push(subtasks)
  return labels
}

function otherRowLabels(node: SessionNode, t: W3ActivityProps['t']): readonly string[] {
  const labels: string[] = []
  if (node.running) labels.push(t('status.running'))
  const subtasks = subtaskLabel(node, t)
  if (subtasks !== undefined) labels.push(subtasks)
  if (node.failed) labels.push(t('status.failed'))
  else if (node.completed) labels.push(t('status.unread'))
  return labels
}

/**
 * Render the activity page from the current authorized Session snapshots.
 * @param props - global Session/Workspace/status hooks, navigation callbacks, and locale.
 * @returns the page element.
 */
export function W3ActivityPage({
  useSessions, useSessionStatus, useWorkspaces, useConnectionState, openSession, closePanel, t,
}: W3ActivityProps) {
  const sessions = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const statuses = useSessionStatus(snapshot => snapshot)
  const connection = useConnectionState(state => state)
  const connected = connection === undefined || connection === 'connected'
  const nodes = useMemo(
    () => visibleW3Sessions(sessions, workspaces, statuses),
    [sessions, workspaces, statuses],
  )
  const pending = useMemo(() => nodes
    .map((node, index) => ({ node, priority: pendingPriority(node, index) }))
    .filter(entry => entry.node.pendingInteraction !== undefined)
    .sort((left, right) => left.priority - right.priority)
    .map(entry => entry.node), [nodes])
  const other = useMemo(() => nodes
    .map((node, index) => ({ node, priority: otherPriority(node, index) }))
    .filter(entry => entry.node.pendingInteraction === undefined
      && (entry.node.running || entry.node.runningSubagentCount > 0 || entry.node.failed || entry.node.completed))
    .sort((left, right) => left.priority - right.priority)
    .map(entry => entry.node), [nodes])
  // Session statuses clear when the transport drops. Retain the last confirmed
  // rows so the offline view remains an explicit stale snapshot rather than
  // relabeling pending conversations as running.
  const [stale, setStale] = useState<{ pending: readonly SessionNode[]; other: readonly SessionNode[] } | undefined>(undefined)
  useEffect(() => {
    if (connected) setStale({ pending, other })
  }, [connected, other, pending])
  const shownPending = connected ? pending : stale?.pending ?? pending
  const shownOther = connected ? other : stale?.other ?? other
  const titleByWorkspace = useMemo(() => {
    const defaultName = t('workspace.defaultName')
    const personalTitle = t('personal.title')
    return new Map(workspaces.items.map(workspace => [
      workspace.workspaceId,
      workspace.personal === true ? personalTitle : workspaceDisplayTitle(workspace.title, defaultName),
    ]))
  }, [workspaces.items, t])
  const sourceOf = (node: SessionNode): string => {
    for (const workspace of workspaces.items) {
      if (workspace.sessionIds.includes(node.id)) return titleByWorkspace.get(workspace.workspaceId) ?? t('group.ungrouped')
    }
    return t('group.ungrouped')
  }
  const row = (node: SessionNode, labels: readonly string[], section: 'pending' | 'other') => (
    <button
      key={node.id}
      type="button"
      className={css.row}
      data-activity-row={node.id}
      data-activity-section={section}
      data-activity-pending={node.pendingInteraction}
      data-activity-subagents={node.runningSubagentCount}
      onClick={() => { openSession(node.id) }}
    >
      <span className={css.rowMain}>
        <span className={css.rowTitle}>{node.title || t('session.untitled')}</span>
        <span className={css.rowSource}>{sourceOf(node)}</span>
      </span>
      <span className={css.rowStatus}>{labels.join(' · ')}</span>
    </button>
  )
  return (
    <div className={css.page} data-w3-activity="">
      <div className={css.toolbar}>
        <Button variant="ghost" size="sm" aria-label={t('w3.activity.back')} onClick={closePanel}>
          <IconChevronLeftOutlineRegular size={16} />
          {t('w3.activity.back')}
        </Button>
      </div>
      <h1 className={css.heading}>{t('w3.activity.title')}</h1>
      <section className={css.section} aria-label={t('w3.activity.pending')} data-w3-activity-section="pending">
        <h2 className={css.sectionHeading}>
          {t('w3.activity.pending')}
          <span className={css.sectionCount} data-w3-activity-count="pending">{shownPending.length}</span>
        </h2>
        {shownPending.map(node => row(node, pendingRowLabels(node, t), 'pending'))}
      </section>
      <section className={css.section} aria-label={t('w3.activity.other')} data-w3-activity-section="other">
        <h2 className={css.sectionHeading}>
          {t('w3.activity.other')}
          <span className={css.sectionCount} data-w3-activity-count="other">{shownOther.length}</span>
        </h2>
        {shownOther.map(node => row(node, otherRowLabels(node, t), 'other'))}
      </section>
      {shownPending.length === 0 && shownOther.length === 0 && (
        <p className={css.empty}>{t('w3.activity.empty')}</p>
      )}
    </div>
  )
}
