/** W3 Web V2 viewing store: folding, pagination, project home, and search state. */
import { describe, expect, it } from 'vitest'
import { createW3ViewStore } from '../src/client/rows/w3/store.ts'

describe('createW3ViewStore', () => {
  it('starts with the default quota and open sections', () => {
    const state = createW3ViewStore().create().getSnapshot()
    expect(state).toEqual({
      recentLimit: 10,
      recentCollapsed: false,
      projectsCollapsed: false,
      expandedProjects: {},
      projectHome: null,
      searchOpen: false,
      searchScope: undefined,
      searchFilter: 'all',
    })
  })

  it('appends twenty rows and folds each region independently', () => {
    const store = createW3ViewStore().create()
    store.actions.showMoreRecent()
    store.actions.showMoreRecent()
    expect(store.getSnapshot().recentLimit).toBe(50)
    store.actions.setRecentCollapsed(true)
    expect(store.getSnapshot()).toMatchObject({ recentCollapsed: true, projectsCollapsed: false })
    store.actions.setProjectsCollapsed(true)
    expect(store.getSnapshot()).toMatchObject({ recentCollapsed: true, projectsCollapsed: true })
    store.actions.setRecentCollapsed(false)
    expect(store.getSnapshot()).toMatchObject({ recentCollapsed: false, projectsCollapsed: true })
  })

  it('toggles and explicitly sets one project expansion without touching another', () => {
    const store = createW3ViewStore().create()
    store.actions.toggleProject('alpha')
    expect(store.getSnapshot().expandedProjects).toEqual({ alpha: true })
    store.actions.setProjectExpanded('alpha', false)
    store.actions.toggleProject('beta')
    expect(store.getSnapshot().expandedProjects).toEqual({ alpha: false, beta: true })
  })

  it('opens, switches, and closes one project home', () => {
    const store = createW3ViewStore().create()
    store.actions.openProjectHome('alpha', 'settings')
    expect(store.getSnapshot().projectHome).toEqual({ workspaceId: 'alpha', tab: 'settings' })
    store.actions.setProjectTab('conversations')
    expect(store.getSnapshot().projectHome).toEqual({ workspaceId: 'alpha', tab: 'conversations' })
    store.actions.closeProjectHome()
    expect(store.getSnapshot().projectHome).toBeNull()
    // A tab change without an open home is a no-op.
    store.actions.setProjectTab('files')
    expect(store.getSnapshot().projectHome).toBeNull()
  })

  it('opens search with an optional project scope and keeps its filter', () => {
    const store = createW3ViewStore().create()
    store.actions.openSearch('alpha')
    store.actions.setSearchFilter('archived')
    expect(store.getSnapshot()).toMatchObject({ searchOpen: true, searchScope: 'alpha', searchFilter: 'archived' })
    store.actions.closeSearch()
    expect(store.getSnapshot().searchOpen).toBe(false)
    store.actions.openSearch()
    expect(store.getSnapshot().searchScope).toBeUndefined()
  })
})
