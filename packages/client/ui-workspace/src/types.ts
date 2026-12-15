/** Workspace navigation configuration shared by the Host and Client faces; types only. */
import type { Volatile } from '@deepseek-ai/cordis'

/** Live Workspace navigation preferences; the browser receives every field through its synced Config. */
export interface WorkspaceNavigationConfig {
  /** Recently viewed Sessions needing no attention kept loaded besides the main-view Session. */
  recentViewLimit: Volatile<number>
  /**
   * W3 Web V2 presentation: the two-region sidebar, project home, unified
   * search, and activity views. Deployments enable it only in the W3 platform
   * overlay; every other Web, desktop, CLI, and TUI surface keeps `false`.
   */
  w3WebV2: Volatile<boolean>
}
