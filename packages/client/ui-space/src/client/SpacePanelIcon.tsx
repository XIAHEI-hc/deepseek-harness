/**
 * Sidebar glyph of the asset-space entry.
 * @returns the icon element.
 */
import type { ReactNode } from 'react'

/**
 * Render the folder glyph used by the sidebar row.
 * @returns the icon element.
 */
export function SpacePanelIcon(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.75 4.25A1.25 1.25 0 0 1 3 3h2.6c.33 0 .65.13.88.37l.9.9c.23.24.55.37.88.37H13a1.25 1.25 0 0 1 1.25 1.25v5.86A1.25 1.25 0 0 1 13 13H3a1.25 1.25 0 0 1-1.25-1.25V4.25Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  )
}
