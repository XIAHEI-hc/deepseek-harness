/** Session panel section listing the conversation's formal outputs. */
import type { ReactNode } from 'react'
import { SessionResourceSection, type SessionResourcesSectionProps } from './SessionResourceSection.tsx'

/**
 * Render the outputs section body.
 * @param props - panel owner values, the shared store, the network face, and copy.
 * @returns the output rows or one of the section's states.
 */
export function SessionOutputs(props: SessionResourcesSectionProps): ReactNode {
  return <SessionResourceSection {...props} role="output" />
}
