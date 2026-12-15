/** Shared W3 Web V2 viewing types: the contract between the browser, project home, search, and activity surfaces. */
import type {} from '@deepseek-ai/cordis'

/** One fixed personal asset hit returned by the optional material-name search provider. */
export interface W3AssetSearchHit {
  readonly assetId: string
  readonly versionId: string
  readonly name: string
}

/** Outcome of one personal asset name search. */
export interface W3AssetSearchResult {
  readonly items: readonly W3AssetSearchHit[]
  /** True when the asset space capability is unavailable; other search sources stay usable. */
  readonly unavailable?: boolean
}

/**
 * Optional provider registered by ui-space for authorized personal material-name search.
 * Project materials are searched by ui-workspace; personal assets stay behind the asset-space owner.
 */
export interface W3AssetSearchProvider {
  /**
   * Search ready personal asset names.
   * @param query - trimmed non-empty search text.
   * @param limit - maximum rows requested from the asset page.
   * @param signal - caller cancellation signal; the provider discards an aborted result.
   * @returns matching assets, or an unavailable marker when the capability is off.
   */
  search(query: string, limit: number, signal: AbortSignal): Promise<W3AssetSearchResult>
  /**
   * Open one fixed asset in the asset-space panel.
   * @param assetId - opaque asset id.
   * @param versionId - fixed version to select.
   */
  openAsset(assetId: string, versionId: string): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional ui-space provider for authorized personal material-name search. */
    w3AssetSearch: W3AssetSearchProvider
  }
}

/** Project-home tabs in product order. */
export type W3ProjectTab = 'conversations' | 'files' | 'outputs' | 'tasks' | 'settings'

/** Search result filter shared by the dialog and its query. */
export type W3SearchFilter = 'all' | 'sessions' | 'projects' | 'materials' | 'archived'

/** One open project home and its selected tab. */
export interface W3ProjectHome {
  readonly workspaceId: string
  readonly tab: W3ProjectTab
}

/** In-memory W3 viewing state; never persisted across principals or Runtime generations. */
export type W3ViewState = {
  /** Ordinary recent rows currently shown; Show more adds 20. */
  recentLimit: number
  recentCollapsed: boolean
  projectsCollapsed: boolean
  /** Explicit expansion per project id; absent means collapsed. */
  expandedProjects: Record<string, boolean>
  /** Project home shown over the current blank conversation, when set. */
  projectHome: W3ProjectHome | null
  searchOpen: boolean
  /** Project scope for search; absent searches every authorized scope. */
  searchScope: string | undefined
  searchFilter: W3SearchFilter
}

/** Bound write set of one W3 viewing-store instance. */
export type W3ViewStoreActions = {
  showMoreRecent: () => void
  setRecentCollapsed: (collapsed: boolean) => void
  setProjectsCollapsed: (collapsed: boolean) => void
  toggleProject: (workspaceId: string) => void
  setProjectExpanded: (workspaceId: string, expanded: boolean) => void
  openProjectHome: (workspaceId: string, tab: W3ProjectTab) => void
  setProjectTab: (tab: W3ProjectTab) => void
  closeProjectHome: () => void
  openSearch: (scope?: string) => void
  closeSearch: () => void
  setSearchFilter: (filter: W3SearchFilter) => void
}
