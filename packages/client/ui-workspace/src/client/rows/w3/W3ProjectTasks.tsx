/** Project-home task tab: this project's active and recently completed conversations. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionNode } from '../../tree.ts'
import type { W3HomeProps } from './W3Home.tsx'
import css from './W3Home.module.css'

/** Props of the project task tab. */
export interface W3ProjectTasksProps {
  /** Project conversations in newest-first order. */
  readonly rows: readonly SessionNode[]
  /** Open one task's source conversation. */
  readonly openSession: (sessionId: SessionId) => void
  readonly t: W3HomeProps['t']
}

/** Human-decision states sort before running, failed, and unread-completed work. */
function taskPriority(node: SessionNode): number | undefined {
  if (node.pendingInteraction !== undefined) return 0
  if (node.running) return 1
  if (node.failed) return 2
  if (node.completed) return 3
  return undefined
}

/** Localized state label for one task row; repeated labels are joined in occurrence order. */
function taskLabel(node: SessionNode, t: W3HomeProps['t']): string {
  if (node.pendingInteraction !== undefined) {
    return node.pendingInteraction === 'approval'
      ? t('status.waitingApproval')
      : node.pendingInteraction === 'plan-review'
        ? t('status.planReview')
        : t('status.waitingAnswer')
  }
  if (node.running) return t('status.running')
  if (node.failed) return t('status.failed')
  return t('status.unread')
}

/**
 * Render this project's task rows. Only conversations accounted to the
 * project reach this component, so another project's running or unread work
 * cannot appear.
 * @param props - project conversation rows, navigation callback, and locale seat.
 * @returns the task tab body.
 */
export function W3ProjectTasks({ rows, openSession, t }: W3ProjectTasksProps) {
  const tasks = rows
    .map((node, index) => ({ node, index, priority: taskPriority(node) }))
    .filter((entry): entry is {
      readonly node: SessionNode
      readonly index: number
      readonly priority: number
    } => entry.priority !== undefined)
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .map(entry => entry.node)
  return (
    <div className={css.tasksPane} data-w3-project-tasks="">
      {tasks.map(node => (
        <button
          key={node.id}
          type="button"
          className={css.taskRow}
          data-project-task={node.id}
          onClick={() => { openSession(node.id) }}
        >
          <span className={css.taskTitle}>{node.title || t('session.untitled')}</span>
          <span className={css.taskStatus}>{taskLabel(node, t)}</span>
        </button>
      ))}
      {tasks.length === 0 && <div className={css.empty} role="status">{t('w3.activity.empty')}</div>}
    </div>
  )
}
