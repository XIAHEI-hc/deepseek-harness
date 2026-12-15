/**
 * W3 Web V2 composer ownership line: names the project or personal scope of
 * the current conversation above the composer card. Blank Sessions rely on the
 * W3 home heading, so this line appears only after the first message.
 *
 * @module dsh-client-ui-workspace/rows/w3/W3OwnerDock
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconFolderOpenRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { resolveW3Owner } from './owner.ts'
import css from './W3OwnerDock.module.css'

/** Props of the W3 composer ownership line. */
export type W3OwnerDockProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<'workspace'>

/**
 * Show the current conversation's personal or project ownership above the composer.
 * @param props - Session slot seats and locale seat.
 * @returns the ownership line, or null while a blank Session or either list is still resolving.
 */
export function W3OwnerDock({ sessionId, useSessions, useWorkspaces, t }: W3OwnerDockProps) {
  const owner = resolveW3Owner(
    useSessions(state => state),
    useWorkspaces(state => state),
    sessionId,
    t('workspace.defaultName'),
  )
  if (owner === null) return null
  if (owner.kind === 'project') {
    return (
      <div className={css.row}>
        <span className={css.owner} data-w3-owner="project" title={owner.title}>
          <IconFolderOpenRegular size={13} />
          <span className={css.name}>{owner.title}</span>
        </span>
      </div>
    )
  }
  return (
    <div className={css.row}>
      <span className={css.owner} data-w3-owner={owner.kind}>
        {owner.kind === 'personal' ? t('personal.title') : t('group.ungrouped')}
      </span>
    </div>
  )
}
