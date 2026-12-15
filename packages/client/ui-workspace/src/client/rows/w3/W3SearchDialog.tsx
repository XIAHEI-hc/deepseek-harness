/**
 * W3 Web V2 unified search dialog.
 *
 * The dialog searches locally authorized conversation titles and project names
 * immediately, and asks the Host full-text Session search after a 180 ms
 * debounce. An empty query never issues a full-text request. Results keep
 * their source kind, a content hit supplies the snippet, and the input keeps
 * keyboard selection on an active descendant while the shared Modal owns
 * Escape and focus restoration.
 *
 * @module dsh-client-ui-workspace/rows/w3/W3SearchDialog
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { Button, MenuSurface, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionSearchResultItem } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { visibleW3Sessions } from './projection.ts'
import type { W3AssetSearchHit, W3AssetSearchResult, W3SearchFilter } from '../../contract/w3.ts'
import type { W3ViewStoreHandle } from './store.ts'
import css from './W3SearchDialog.module.css'

/** Remote/local search budget shared with the shipped Session search. */
const SEARCH_DEBOUNCE_MS = 180
/** Query length bound for the Host Session search wire. */
const QUERY_MAX_CODE_UNITS = 500

/** One authorized project material file hit returned by project-material search. */
export interface W3ProjectMaterialHit {
  readonly workspaceId: WorkspaceId
  readonly fileId: string
  readonly name: string
}

/** Injected dependencies of the search dialog. */
export interface W3SearchInjected {
  /** Host full-text Session search with its caller cancellation signal. */
  searchSessions: (query: string, signal: AbortSignal) => Promise<{ items: readonly SessionSearchResultItem[]; hasMore: boolean }>
  /** Authorized explicit project material names for one scope or every project. */
  searchProjectMaterials: (query: string, scope: WorkspaceId | undefined, signal: AbortSignal) => Promise<readonly W3ProjectMaterialHit[]>
  /** Authorized personal asset names, or an unavailable marker when the asset space is off. */
  searchAssets: (query: string, signal: AbortSignal) => Promise<W3AssetSearchResult>
  /** Maximum merged rows the shipped search reports. */
  searchResultLimit: number
  /** Close the dialog and return to the selected Session. */
  openSession: (sessionId: SessionId) => void
  /** Open a project home from a project result. */
  openProjectHome: (workspaceId: WorkspaceId) => void
  /** Open a project's materials tab from a project material result. */
  openProjectFiles: (workspaceId: WorkspaceId) => void
  /** Open a fixed asset in the asset-space panel from an asset result. */
  openAsset: (assetId: string, versionId: string) => void
  /** Restore one archived Session so it can be opened again. */
  unarchiveSession: (sessionId: SessionId) => Promise<void>
}

/** Full props of the search dialog registration. */
export type W3SearchProps =
  PropsRuntime<'shell.overlay'>
  & PropsStore<W3ViewStoreHandle>
  & InjectFace<W3SearchInjected>
  & PropsLocale<'workspace'>

type MaterialTarget =
  | { readonly kind: 'project-file'; readonly workspaceId: WorkspaceId }
  | { readonly kind: 'asset'; readonly assetId: string; readonly versionId: string }

type SearchResult =
  | { readonly kind: 'session'; readonly id: SessionId; readonly title: string; readonly source: string; snippet?: string }
  | { readonly kind: 'project'; readonly id: WorkspaceId; readonly title: string; readonly source: string }
  | { readonly kind: 'material'; readonly id: string; readonly title: string; readonly source: string; readonly target: MaterialTarget }
  | { readonly kind: 'archived'; readonly id: SessionId; readonly title: string; readonly source: string }

interface RemoteState {
  readonly query: string
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly items: readonly SessionSearchResultItem[]
  readonly hasMore: boolean
}

interface ProjectMaterialState {
  readonly query: string
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly items: readonly W3ProjectMaterialHit[]
}

interface AssetMaterialState {
  readonly query: string
  readonly status: 'idle' | 'loading' | 'ready' | 'error' | 'unavailable'
  readonly items: readonly W3AssetSearchHit[]
}

const EMPTY_REMOTE: RemoteState = { query: '', status: 'idle', items: [], hasMore: false }
const EMPTY_PROJECT_MATERIALS: ProjectMaterialState = { query: '', status: 'idle', items: [] }
const EMPTY_ASSET_MATERIALS: AssetMaterialState = { query: '', status: 'idle', items: [] }

function cleanQuery(value: string): string {
  const withoutNul = value.replaceAll('\u0000', '')
  if (withoutNul.length <= QUERY_MAX_CODE_UNITS) return withoutNul
  let end = QUERY_MAX_CODE_UNITS
  const last = withoutNul.charCodeAt(end - 1)
  if (last >= 0xD800 && last <= 0xDBFF) end -= 1
  return withoutNul.slice(0, end)
}

function matches(query: string, value: string): boolean {
  return query === '' || value.toLocaleLowerCase().includes(query)
}

function filterLabel(filter: W3SearchFilter, t: W3SearchProps['t']): string {
  switch (filter) {
    case 'all': return t('w3.search.filter.all')
    case 'sessions': return t('w3.search.filter.sessions')
    case 'projects': return t('w3.search.filter.projects')
    case 'materials': return t('w3.search.filter.materials')
    case 'archived': return t('w3.search.filter.archived')
  }
}

/**
 * Search dialog shell: render the form only while the store marks it open, so
 * reopening starts with a fresh query while Escape/layer ownership stays on
 * the shared Modal.
 * @param props - overlay runtime, shared W3 store, injected navigation/search, and locale.
 * @returns the dialog element or null.
 */
export function W3SearchDialog(props: W3SearchProps) {
  const open = props.useStore(state => state.searchOpen)
  return open ? <SearchForm {...props} /> : null
}

function SearchForm({
  useStore, actions, useSessions, useWorkspaces, useSessionStatus, useSessionAccess, searchSessions,
  searchProjectMaterials, searchAssets, searchResultLimit, openSession, openProjectHome, openProjectFiles, openAsset,
  unarchiveSession, t,
}: W3SearchProps) {
  const sessions = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const statuses = useSessionStatus(snapshot => snapshot)
  const filter = useStore(state => state.searchFilter)
  const scopeId = useStore(state => state.searchScope)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [contentAttempt, setContentAttempt] = useState(0)
  const [projectAttempt, setProjectAttempt] = useState(0)
  const [assetAttempt, setAssetAttempt] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [restoreTarget, setRestoreTarget] = useState<SessionId | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [remote, setRemote] = useState<RemoteState>(EMPTY_REMOTE)
  const [projectMaterials, setProjectMaterials] = useState<ProjectMaterialState>(EMPTY_PROJECT_MATERIALS)
  const [assetMaterials, setAssetMaterials] = useState<AssetMaterialState>(EMPTY_ASSET_MATERIALS)
  const listRef = useRef<HTMLDivElement>(null)
  const trimmed = query.trim()
  const lowered = trimmed.toLocaleLowerCase()
  const scopeWorkspace = useMemo(
    () => workspaces.items.find(workspace => workspace.workspaceId === scopeId && workspace.personal !== true),
    [scopeId, workspaces.items],
  )
  const scopeSessionIds = useMemo(
    () => scopeWorkspace === undefined ? undefined : new Set(scopeWorkspace.sessionIds),
    [scopeWorkspace],
  )

  useEffect(() => {
    if (trimmed === '' || filter === 'projects' || filter === 'archived' || filter === 'materials') {
      setRemote(EMPTY_REMOTE)
      return
    }
    const controller = new AbortController()
    setRemote({ query: trimmed, status: 'loading', items: [], hasMore: false })
    const timer = window.setTimeout(() => {
      searchSessions(trimmed, controller.signal).then((result) => {
        if (controller.signal.aborted) return
        setRemote({ query: trimmed, status: 'ready', items: result.items, hasMore: result.hasMore })
      }).catch(() => {
        if (controller.signal.aborted) return
        setRemote({ query: trimmed, status: 'error', items: [], hasMore: false })
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [contentAttempt, filter, searchSessions, trimmed])

  useEffect(() => {
    if (trimmed === '' || (filter !== 'all' && filter !== 'materials')) {
      setProjectMaterials(EMPTY_PROJECT_MATERIALS)
      return
    }
    const controller = new AbortController()
    setProjectMaterials({ query: trimmed, status: 'loading', items: [] })
    const timer = window.setTimeout(() => {
      searchProjectMaterials(trimmed, scopeWorkspace?.workspaceId, controller.signal).then((items) => {
        if (controller.signal.aborted) return
        setProjectMaterials({ query: trimmed, status: 'ready', items })
      }).catch(() => {
        if (controller.signal.aborted) return
        setProjectMaterials({ query: trimmed, status: 'error', items: [] })
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [filter, projectAttempt, scopeWorkspace?.workspaceId, searchProjectMaterials, trimmed])

  useEffect(() => {
    if (trimmed === '' || (filter !== 'all' && filter !== 'materials') || scopeWorkspace !== undefined) {
      setAssetMaterials(EMPTY_ASSET_MATERIALS)
      return
    }
    const controller = new AbortController()
    setAssetMaterials({ query: trimmed, status: 'loading', items: [] })
    const timer = window.setTimeout(() => {
      searchAssets(trimmed, controller.signal).then((result) => {
        if (controller.signal.aborted) return
        setAssetMaterials({
          query: trimmed,
          status: result.unavailable === true ? 'unavailable' : 'ready',
          items: result.items,
        })
      }).catch(() => {
        if (controller.signal.aborted) return
        setAssetMaterials({ query: trimmed, status: 'error', items: [] })
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [assetAttempt, filter, scopeWorkspace, searchAssets, trimmed])

  const nodes = useMemo(
    () => visibleW3Sessions(sessions, workspaces, statuses),
    [sessions, workspaces, statuses],
  )
  const titleByWorkspace = useMemo(() => {
    const defaultName = t('workspace.defaultName')
    const personalTitle = t('personal.title')
    return new Map(workspaces.items.map(workspace => [
      workspace.workspaceId,
      workspace.personal === true ? personalTitle : workspaceDisplayTitle(workspace.title, defaultName),
    ]))
  }, [workspaces.items, t])
  const scopeTitle = scopeWorkspace === undefined ? undefined : titleByWorkspace.get(scopeWorkspace.workspaceId) ?? scopeWorkspace.title
  const ownerBySession = useMemo(() => {
    const owners = new Map<SessionId, WorkspaceId>()
    for (const workspace of workspaces.items) {
      for (const sessionId of workspace.sessionIds) {
        if (!owners.has(sessionId)) owners.set(sessionId, workspace.workspaceId)
      }
    }
    return owners
  }, [workspaces.items])
  const sourceOf = (sessionId: SessionId): string => {
    const workspaceId = ownerBySession.get(sessionId)
    return workspaceId === undefined ? t('group.ungrouped') : titleByWorkspace.get(workspaceId) ?? t('group.ungrouped')
  }
  const nodeById = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes])
  const archivedIds = useMemo(() => new Set(workspaces.archivedSessionIds), [workspaces.archivedSessionIds])

  const results = useMemo<readonly SearchResult[]>(() => {
    const sessionResults: SearchResult[] = []
    const projectResults: SearchResult[] = []
    const materialResults: SearchResult[] = []
    const archivedResults: SearchResult[] = []
    const includeSessions = filter === 'all' || filter === 'sessions'
    const includeProjects = filter === 'all' || filter === 'projects'
    const includeMaterials = filter === 'all' || filter === 'materials'
    const includeArchived = filter === 'archived'
    if (includeSessions) {
      const scopedNodes = scopeSessionIds === undefined ? nodes : nodes.filter(node => scopeSessionIds.has(node.id))
      const list = lowered === '' ? scopedNodes.slice(0, 10) : scopedNodes.filter(node => matches(lowered, node.title))
      for (const node of list) {
        sessionResults.push({
          kind: 'session', id: node.id, title: node.title || t('session.untitled'), source: sourceOf(node.id),
        })
      }
      if (lowered !== '' && remote.query === trimmed && remote.status === 'ready') {
        for (const item of remote.items) {
          if (scopeSessionIds !== undefined && !scopeSessionIds.has(item.sessionId)) continue
          const node = nodeById.get(item.sessionId)
          if (node === undefined || archivedIds.has(item.sessionId)) continue
          const existing = sessionResults.find(result => result.id === item.sessionId)
          if (existing !== undefined) {
            if (existing.kind === 'session') existing.snippet = item.snippet
            continue
          }
          sessionResults.push({
            kind: 'session', id: item.sessionId, title: node.title || t('session.untitled'),
            source: sourceOf(item.sessionId), snippet: item.snippet,
          })
        }
      }
    }
    if (includeProjects && (lowered !== '' || filter === 'projects')) {
      const candidates = scopeWorkspace === undefined
        ? workspaces.items.filter(workspace => workspace.personal !== true)
        : [scopeWorkspace]
      for (const workspace of candidates) {
        const title = titleByWorkspace.get(workspace.workspaceId) ?? workspace.title
        if (!matches(lowered, title)) continue
        projectResults.push({ kind: 'project', id: workspace.workspaceId, title, source: t('w3.search.type.project') })
      }
    }
    if (includeMaterials && trimmed !== '') {
      if (projectMaterials.query === trimmed && projectMaterials.status === 'ready') {
        for (const hit of projectMaterials.items) {
          materialResults.push({
            kind: 'material',
            id: `project:${hit.workspaceId}:${hit.fileId}`,
            title: hit.name,
            source: titleByWorkspace.get(hit.workspaceId) ?? t('group.ungrouped'),
            target: { kind: 'project-file', workspaceId: hit.workspaceId },
          })
        }
      }
      if (scopeWorkspace === undefined && assetMaterials.query === trimmed && assetMaterials.status === 'ready') {
        const seen = new Set<string>()
        for (const hit of assetMaterials.items) {
          if (seen.has(hit.assetId)) continue
          seen.add(hit.assetId)
          materialResults.push({
            kind: 'material',
            id: `asset:${hit.assetId}`,
            title: hit.name,
            source: t('w3.search.source.space'),
            target: { kind: 'asset', assetId: hit.assetId, versionId: hit.versionId },
          })
        }
      }
    }
    if (includeArchived) {
      for (const sessionId of workspaces.archivedSessionIds) {
        if (scopeSessionIds !== undefined && !scopeSessionIds.has(sessionId)) continue
        const summary = sessions.byId[sessionId]
        if (summary === undefined) continue
        const title = summary.displayTitle || summary.title || t('session.untitled')
        if (!matches(lowered, title)) continue
        archivedResults.push({ kind: 'archived', id: sessionId, title, source: sourceOf(sessionId) })
      }
    }
    return [...sessionResults, ...projectResults, ...materialResults, ...archivedResults]
  }, [
    archivedIds, assetMaterials, filter, lowered, nodeById, nodes, projectMaterials, remote, scopeSessionIds,
    scopeWorkspace, sessions.byId, sourceOf, t, titleByWorkspace, trimmed, workspaces.archivedSessionIds,
    workspaces.items,
  ])

  const safeSelected = results.length === 0 ? -1 : Math.min(selected, results.length - 1)
  const activeId = safeSelected >= 0 ? `w3-search-result-${safeSelected}` : undefined
  useEffect(() => {
    if (activeId === undefined) return
    const element = listRef.current?.querySelector<HTMLElement>(`#${activeId}`)
    element?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  const choose = (result: SearchResult | undefined): void => {
    if (result === undefined) return
    if (result.kind === 'archived') {
      setNotice(t('toast.archivedNotOpenable'))
      setRestoreTarget(result.id)
      return
    }
    actions.closeSearch()
    if (result.kind === 'material') {
      if (result.target.kind === 'project-file') openProjectFiles(result.target.workspaceId)
      else openAsset(result.target.assetId, result.target.versionId)
      return
    }
    if (result.kind === 'session') openSession(result.id)
    else openProjectHome(result.id)
  }
  const restore = (sessionId: SessionId): void => {
    if (restoring) return
    setRestoring(true)
    setNotice(null)
    unarchiveSession(sessionId).then(() => {
      setRestoring(false)
      setRestoreTarget(null)
      actions.setSearchFilter('all')
      setSelected(0)
      setContentAttempt(count => count + 1)
    }).catch(() => {
      setRestoring(false)
      setNotice(t('w3.search.restoreFailed'))
    })
  }
  const filterOrder: readonly W3SearchFilter[] = ['all', 'sessions', 'projects', 'materials', 'archived']
  const showRemoteStatus = includeRemoteStatus(filter, trimmed)
  const showMaterialStatus = trimmed !== '' && (filter === 'all' || filter === 'materials')
  const materialLoading = showMaterialStatus
    && (projectMaterials.status === 'loading' || assetMaterials.status === 'loading')

  return (
    <Modal
      open
      title={t('w3.search.title')}
      closeLabel={t('close')}
      onClose={() => { actions.closeSearch() }}
      className={css.dialog ?? ''}
      contentClassName={css.content ?? ''}
    >
      <input
        className={css.input}
        type="search"
        value={query}
        placeholder={t('w3.search.placeholder')}
        aria-label={t('w3.search.placeholder')}
        aria-controls="w3-search-results"
        aria-activedescendant={activeId}
        aria-autocomplete="list"
        role="combobox"
        aria-expanded="true"
        data-modal-autofocus
        maxLength={QUERY_MAX_CODE_UNITS}
        onChange={(event) => {
          setQuery(cleanQuery(event.target.value))
          setSelected(0)
          setNotice(null)
          setRestoreTarget(null)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            if (results.length > 0) setSelected((safeSelected + 1 + results.length) % results.length)
            return
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault()
            if (results.length > 0) setSelected((safeSelected - 1 + results.length) % results.length)
            return
          }
          if (event.key === 'Enter') {
            event.preventDefault()
            choose(results[safeSelected])
          }
        }}
      />
      {scopeWorkspace !== undefined && (
        <div className={css.scope} role="status">
          <span>{t('w3.search.scopeOnly', { name: scopeTitle ?? '' })}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              actions.openSearch()
              setSelected(0)
              setNotice(null)
              setRestoreTarget(null)
            }}
          >
            {t('w3.search.clearScope')}
          </Button>
        </div>
      )}
      <div className={css.filters} role="tablist" aria-label={t('w3.search.title')}>
        {filterOrder.map(item => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={filter === item}
            className={clsx(css.filter, filter === item && css.filterActive)}
            onClick={() => {
              actions.setSearchFilter(item)
              setSelected(0)
              setNotice(null)
              setRestoreTarget(null)
            }}
          >
            {filterLabel(item, t)}
          </button>
        ))}
      </div>
      {notice !== null && (
        <div className={css.notice} role="status">
          <span>{notice}</span>
          {restoreTarget !== null && (
            <RestoreAction
              sessionId={restoreTarget}
              useSessionAccess={useSessionAccess}
              restoring={restoring}
              onRestore={restore}
              t={t}
            />
          )}
        </div>
      )}
      {showRemoteStatus && remote.status === 'error' && (
        <div className={css.remoteError} role="alert">
          <span>{t('w3.search.contentFailed')}</span>
          <Button variant="ghost" size="sm" onClick={() => { setContentAttempt(count => count + 1) }}>
            {t('w3.search.retry')}
          </Button>
        </div>
      )}
      {showMaterialStatus && projectMaterials.query === trimmed && projectMaterials.status === 'error' && (
        <div className={css.remoteError} role="alert">
          <span>{t('w3.search.materialsFailed')}</span>
          <Button variant="ghost" size="sm" onClick={() => { setProjectAttempt(count => count + 1) }}>
            {t('w3.search.retry')}
          </Button>
        </div>
      )}
      {showMaterialStatus && scopeWorkspace === undefined && assetMaterials.query === trimmed && assetMaterials.status === 'unavailable' && (
        <div className={css.notice} role="status">
          <span>{t('w3.search.materialsUnavailable')}</span>
          <Button variant="ghost" size="sm" onClick={() => { setAssetAttempt(count => count + 1) }}>
            {t('w3.search.retry')}
          </Button>
        </div>
      )}
      {showMaterialStatus && scopeWorkspace === undefined && assetMaterials.query === trimmed && assetMaterials.status === 'error' && (
        <div className={css.remoteError} role="alert">
          <span>{t('w3.search.materialsFailed')}</span>
          <Button variant="ghost" size="sm" onClick={() => { setAssetAttempt(count => count + 1) }}>
            {t('w3.search.retry')}
          </Button>
        </div>
      )}
      <MenuSurface className={css.resultsSurface} compact>
        <div ref={listRef} id="w3-search-results" className={css.results} role="listbox" aria-label={t('search.results.aria')}>
          {results.map((result, index) => (
            <button
              key={`${result.kind}:${result.id}`}
              id={`w3-search-result-${index}`}
              type="button"
              role="option"
              data-search-kind={result.kind}
              data-search-id={result.id}
              aria-selected={index === safeSelected}
              className={clsx(css.result, index === safeSelected && css.resultSelected)}
              onClick={() => { choose(result) }}
            >
              <span className={css.resultType}>{t(
                result.kind === 'project'
                  ? 'w3.search.type.project'
                  : result.kind === 'archived'
                    ? 'w3.search.type.archived'
                    : result.kind === 'material' ? 'w3.search.type.material' : 'w3.search.type.session',
              )}</span>
              <span className={css.resultMain}>
                <span className={css.resultTitle}>{result.title}</span>
                {'snippet' in result && (
                  <span className={css.resultSnippet}>{result.snippet}</span>
                )}
              </span>
              <span className={css.resultSource}>{result.source}</span>
            </button>
          ))}
          {results.length === 0 && (
            <div className={css.empty}>{t('w3.search.noResults')}</div>
          )}
        </div>
      </MenuSurface>
      {((showRemoteStatus && remote.status === 'loading') || materialLoading) && (
        <div className={css.loading} role="status">{t('w3.search.loading')}</div>
      )}
      {showRemoteStatus && remote.status === 'ready' && remote.hasMore && (
        <div className={css.loading}>{t('search.hasMore', { n: searchResultLimit })}</div>
      )}
    </Modal>
  )
}

function includeRemoteStatus(filter: W3SearchFilter, trimmed: string): boolean {
  return trimmed !== '' && (filter === 'all' || filter === 'sessions')
}

/** Restore control that owns its Session access Hook call at component top level. */
function RestoreAction({
  sessionId, useSessionAccess, restoring, onRestore, t,
}: {
  sessionId: SessionId
  useSessionAccess: W3SearchProps['useSessionAccess']
  restoring: boolean
  onRestore: (sessionId: SessionId) => void
  t: W3SearchProps['t']
}) {
  const allowed = useSessionAccess(sessionId, 'workspace/unarchiveSession')
  if (!allowed) return null
  return (
    <Button variant="ghost" size="sm" disabled={restoring} onClick={() => { onRestore(sessionId) }}>
      {t('actions.unarchive')}
    </Button>
  )
}
