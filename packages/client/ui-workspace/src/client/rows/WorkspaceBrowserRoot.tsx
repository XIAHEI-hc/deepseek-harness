/**
 * Sidebar browsing-region occupant: select the legacy browser or the W3 Web V2
 * browser from the live synced switch. Both branches keep the same slot
 * children, so row actions, dialogs, and the directory-flow hole remain
 * registered regardless of which presentation is active.
 *
 * @module dsh-client-ui-workspace/rows/WorkspaceBrowserRoot
 */
import type { WorkspaceBrowserRootProps } from '../contract/slots.ts'
import { W3Browser } from './w3/W3Browser.tsx'
import { WorkspaceBrowser } from './WorkspaceBrowser.tsx'

/**
 * Render the active browsing region.
 * @param props - root shell, stores, injected actions, and locale seat.
 * @returns the legacy or V2 browser body.
 */
export function WorkspaceBrowserRoot(props: WorkspaceBrowserRootProps) {
  const w3WebV2 = props.useW3WebV2(value => value)
  return w3WebV2 ? <W3Browser {...props} /> : <WorkspaceBrowser {...props} />
}
