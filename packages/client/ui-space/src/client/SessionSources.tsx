/** Session panel section listing the conversation's drafts and sources. */
import type { ReactNode } from 'react'
import { SessionResourceSection, type SessionResourcesSectionProps } from './SessionResourceSection.tsx'

/**
 * Render the sources section body.
 * @param props - panel owner values, the shared store, the network face, and copy.
 * @returns the draft rows, the source rows, or one of the section's states.
 */
export function SessionSources(props: SessionResourcesSectionProps): ReactNode {
  return <SessionResourceSection {...props} role="source" />
}
