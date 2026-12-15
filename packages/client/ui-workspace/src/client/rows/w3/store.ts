/**
 * W3 Web V2 presentation state: the recent quota, the two folding regions,
 * project expansion, the project-home target, and the search dialog.
 *
 * The state is deliberately not persisted. Expansion keys and the project
 * home carry Workspace identities; keeping them in memory prevents one
 * authenticated browser principal from handing those identities to the next
 * principal or Runtime generation on the same origin.
 *
 * @module dsh-client-ui-workspace/rows/w3/store
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { W3ProjectTab, W3SearchFilter, W3ViewState } from '../../contract/w3.ts'

type W3ViewActions = {
  showMoreRecent: (draft: W3ViewState) => void
  setRecentCollapsed: (draft: W3ViewState, collapsed: boolean) => void
  setProjectsCollapsed: (draft: W3ViewState, collapsed: boolean) => void
  toggleProject: (draft: W3ViewState, workspaceId: string) => void
  setProjectExpanded: (draft: W3ViewState, workspaceId: string, expanded: boolean) => void
  openProjectHome: (draft: W3ViewState, workspaceId: string, tab: W3ProjectTab) => void
  setProjectTab: (draft: W3ViewState, tab: W3ProjectTab) => void
  closeProjectHome: (draft: W3ViewState) => void
  openSearch: (draft: W3ViewState, scope?: string) => void
  closeSearch: (draft: W3ViewState) => void
  setSearchFilter: (draft: W3ViewState, filter: W3SearchFilter) => void
}

/**
 * Create the W3 Web V2 viewing-store handle.
 * @returns the handle shared by the browser, project home, and search dialog.
 */
export function createW3ViewStore(): EngineStoreHandle<W3ViewState, W3ViewActions> {
  return defineStore({
    init: (): W3ViewState => ({
      recentLimit: 10,
      recentCollapsed: false,
      projectsCollapsed: false,
      expandedProjects: {},
      projectHome: null,
      searchOpen: false,
      searchScope: undefined,
      searchFilter: 'all',
    }),
    actions: {
      showMoreRecent: (draft) => { draft.recentLimit += 20 },
      setRecentCollapsed: (draft, collapsed) => { draft.recentCollapsed = collapsed },
      setProjectsCollapsed: (draft, collapsed) => { draft.projectsCollapsed = collapsed },
      toggleProject: (draft, workspaceId) => {
        draft.expandedProjects[workspaceId] = !draft.expandedProjects[workspaceId]
      },
      setProjectExpanded: (draft, workspaceId, expanded) => {
        draft.expandedProjects[workspaceId] = expanded
      },
      openProjectHome: (draft, workspaceId, tab) => {
        draft.projectHome = { workspaceId, tab }
      },
      setProjectTab: (draft, tab) => {
        if (draft.projectHome !== null) draft.projectHome = { ...draft.projectHome, tab }
      },
      closeProjectHome: (draft) => { draft.projectHome = null },
      openSearch: (draft, scope) => {
        draft.searchOpen = true
        draft.searchScope = scope
      },
      closeSearch: (draft) => { draft.searchOpen = false },
      setSearchFilter: (draft, filter) => { draft.searchFilter = filter },
    },
  })
}

/** Store handle shared by the W3 browser, project home, search dialog, and activity page. */
export type W3ViewStoreHandle = ReturnType<typeof createW3ViewStore>
