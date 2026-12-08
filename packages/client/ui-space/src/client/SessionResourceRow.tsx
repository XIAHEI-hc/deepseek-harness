/** One conversation-resource row: file glyph, clipped name, and trailing role or time. */
import type { ReactNode } from 'react'
import { FileTypeIcon } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './SessionResources.module.css'

/** One row of the Session panel's conversation-resource list. */
export interface SessionResourceRowProps {
  /** Full file name; the visible text clips and the hover title keeps it complete. */
  readonly name: string
  /** Trailing measure, such as the role or the archive time. */
  readonly meta: string
}

/**
 * Render one conversation-resource row inside the panel's shared row grid.
 * @param props - file name and trailing measure.
 * @returns the row element.
 */
export function SessionResourceRow({ name, meta }: SessionResourceRowProps): ReactNode {
  return (
    <div data-session-panel-row="" data-session-resource-row="">
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true"><FileTypeIcon path={name} size={16} /></span>
        <span data-row-part="content" className={css.content} title={name}>{name}</span>
      </span>
      <span data-row-part="trailing" className={css.trailing}>{meta}</span>
    </div>
  )
}
