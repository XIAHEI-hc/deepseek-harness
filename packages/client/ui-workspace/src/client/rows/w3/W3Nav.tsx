/**
 * W3 Web V2 top navigation entries: the Search launcher before the pinned
 * Space panel and the Pending launcher after it. Both render the compact rail
 * icon when the sidebar is collapsed and a full row when it is expanded.
 *
 * @module dsh-client-ui-workspace/rows/w3/W3Nav
 */
import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { IconClockOutlineRegular, IconSearchOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { visibleW3Sessions } from './projection.ts'
import css from './W3Nav.module.css'

/** Injected action of the Search navigation row. */
export interface W3SearchNavInjected {
  /** Open the W3 unified search dialog. */
  readonly openSearch: () => void
}

/** Full props of the Search navigation row. */
export type W3SearchNavProps =
  PropsRuntime<'sidebar.w3.nav.before'>
  & InjectFace<W3SearchNavInjected>
  & PropsLocale<'workspace'>

/** Injected action of the Pending navigation row. */
export interface W3PendingNavInjected {
  /** Open the W3 activity main panel. */
  readonly openActivity: () => void
  /** Connection lifecycle used to retain the last confirmed count while offline. */
  readonly hooks: {
    readonly connectionState: HostObservable<ConnectionState | undefined>
  }
}

/** Full props of the Pending navigation row. */
export type W3PendingNavProps =
  PropsRuntime<'sidebar.w3.nav.after'>
  & InjectFace<W3PendingNavInjected>
  & PropsLocale<'workspace'>

/**
 * Render the Search row.
 * @param props - wide owner prop, injected open action, and locale seat.
 * @returns the navigation button.
 */
export function W3SearchNav({ wide, openSearch, t }: W3SearchNavProps) {
  const label = t('w3.search')
  return (
    <Tooltip label={label} delayMs={500} disabled={wide} portal>
      <button
        type="button"
        className={clsx(css.navRow, !wide && css.rail)}
        aria-label={label}
        onClick={openSearch}
      >
        <span className={css.navIcon} aria-hidden="true"><IconSearchOutlineRegular size={wide ? 16 : 18} /></span>
        {wide && <span className={css.navLabel}>{label}</span>}
      </button>
    </Tooltip>
  )
}

/**
 * Render the Pending row with its visible conversation count.
 * @param props - global snapshots, injected activity action, and locale seat.
 * @returns the navigation button.
 */
export function W3PendingNav({
  wide, openActivity, useSessions, useSessionStatus, useWorkspaces, useConnectionState, t,
}: W3PendingNavProps) {
  const sessions: SessionListState = useSessions(state => state)
  const statuses: SessionStatusSnapshot = useSessionStatus(snapshot => snapshot)
  const workspaces: WorkspaceSnapshot = useWorkspaces(state => state)
  const connection = useConnectionState(state => state)
  const connected = connection === undefined || connection === 'connected'
  const pending = visibleW3Sessions(sessions, workspaces, statuses)
    .filter(node => node.pendingInteraction !== undefined).length
  // The status map empties while the transport is down; keep the last confirmed
  // count visible until a reconnected baseline replaces it.
  const [frozenPending, setFrozenPending] = useState<number | undefined>(undefined)
  useEffect(() => {
    if (connected) setFrozenPending(pending)
  }, [connected, pending])
  const shownPending = connected || frozenPending === undefined ? pending : frozenPending
  const label = t('w3.activity.title')
  const accessible = shownPending > 0 ? `${label} ${String(shownPending)}` : label
  return (
    <Tooltip label={label} delayMs={500} disabled={wide} portal>
      <button
        type="button"
        className={clsx(css.navRow, !wide && css.rail)}
        aria-label={accessible}
        data-w3-pending-count={shownPending}
        onClick={openActivity}
      >
        <span className={css.navIcon} aria-hidden="true"><IconClockOutlineRegular size={wide ? 16 : 18} /></span>
        {wide && <span className={css.navLabel}>{label}</span>}
        {shownPending > 0 && <span className={css.count} aria-hidden="true">{shownPending}</span>}
      </button>
    </Tooltip>
  )
}
