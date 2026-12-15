/**
 * W3 Web V2 sidebar browser: recent conversations above projects.
 *
 * The component is the V2 branch of the `sidebar.workspaces` occupant. It
 * renders the shared Session rows from one pure projection, keeps the project
 * previews collapsed by default, and drives the memory-only W3 viewing store
 * for folding, pagination, project home, and project settings. The legacy
 * browser remains the owner of the slot's directory-flow and dialog behavior;
 * the platform V2 path is a managed runtime, where project creation is name-only.
 *
 * @module dsh-client-ui-workspace/rows/w3/W3Browser
 */
import { useMemo, useState } from 'react'
import clsx from 'clsx'
import {
  IconEllipsisOutlineRegular, IconFolderCloseRegular, IconFolderOpenRegular, IconNewChatOutlineRegular,
  IconProjectAddOutlineRegular, IconTriangleRightFillRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceBrowserRootProps } from '../../contract/slots.ts'
import { currentRowSessionId, type SessionNode } from '../../tree.ts'
import { SessionNodeItem } from '../Rows.tsx'
import { WorkspaceDialogs } from '../WorkspaceDialogs.tsx'
import { NewProjectDialog } from '../NewProjectDialog.tsx'
import { projectW3Sidebar } from './projection.ts'
import type { W3ProjectTab } from '../../contract/w3.ts'
import css from './W3Browser.module.css'

/**
 * Render one project row and its optional preview rows.
 * @param props - project projection, expansion, current-context hint, and row actions.
 * @returns the project header row and any expanded conversation rows.
 */
function W3ProjectGroup({
  project, expanded, containsCurrent, now, currentId, home, useSessionAccess, useWorkspaceAccess,
  onToggle, onOpenHome, onNewSession, onSettings, onOpen, onRenameRequest,
  renderSlot, renderFactorySlot, useContextMenu, useContextMenuOpener, t,
}: {
  project: ReturnType<typeof projectW3Sidebar>['projects'][number]
  expanded: boolean
  containsCurrent: boolean
  now: number
  currentId: string | undefined
  home: string | undefined
  useSessionAccess: WorkspaceBrowserRootProps['useSessionAccess']
  useWorkspaceAccess: WorkspaceBrowserRootProps['useWorkspaceAccess']
  onToggle: () => void
  onOpenHome: () => void
  onNewSession: () => void
  onSettings: () => void
  onOpen: (id: Parameters<WorkspaceBrowserRootProps['open']>[0]) => void
  onRenameRequest: WorkspaceBrowserRootProps['requestSessionRename']
  renderSlot: WorkspaceBrowserRootProps['renderSlot']
  renderFactorySlot: WorkspaceBrowserRootProps['renderFactorySlot']
  useContextMenu: WorkspaceBrowserRootProps['useContextMenu']
  useContextMenuOpener: WorkspaceBrowserRootProps['useContextMenuOpener']
  t: WorkspaceBrowserRootProps['t']
}) {
  const canCreate = useWorkspaceAccess(project.workspaceId, 'session/create')
  const label = project.title
  const settingsLabel = t('w3.projectSettings.aria', { name: label })
  return (
    <div className={css.projectGroup} data-project-id={project.workspaceId}>
      <div className={clsx(css.projectRow, containsCurrent && css.projectCurrent)}>
        <Tooltip label={expanded ? t('w3.collapseProject') : t('w3.expandProject')} delayMs={500}>
          <button
            type="button"
            className={css.arrowButton}
            aria-label={expanded ? t('w3.collapseProject') : t('w3.expandProject')}
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <IconTriangleRightFillRegular className={clsx(css.arrow, expanded && css.arrowOpen)} size={10} />
          </button>
        </Tooltip>
        <button
          type="button"
          className={clsx(css.projectName, containsCurrent && css.projectNameCurrent)}
          title={label}
          onClick={onOpenHome}
        >
          <span className={css.projectFolder} aria-hidden="true">
            {expanded || containsCurrent ? <IconFolderOpenRegular size={16} /> : <IconFolderCloseRegular size={16} />}
          </span>
          <span className={css.projectTitle}>{label}</span>
        </button>
        <div className={css.projectActions}>
          {canCreate && (
            <Tooltip label={t('actions.newSession.aria', { name: label })} delayMs={500} portal>
              <button
                type="button"
                className={css.iconButton}
                aria-label={t('actions.newSession.aria', { name: label })}
                onClick={onNewSession}
              >
                <IconNewChatOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
          <Tooltip label={settingsLabel} delayMs={500} portal>
            <button
              type="button"
              className={css.iconButton}
              aria-label={settingsLabel}
              onClick={onSettings}
            >
              <IconEllipsisOutlineRegular size={15} />
            </button>
          </Tooltip>
        </div>
      </div>
      {expanded && (
        <div className={css.projectChildren} role="tree" aria-label={label}>
          {project.rows.map(node => (
            <SessionNodeItem
              key={`project:${project.workspaceId}:${node.id}`}
              node={node}
              currentId={currentId}
              now={now}
              onOpen={onOpen}
              onRenameRequest={onRenameRequest}
              renderSlot={renderSlot}
              renderFactorySlot={renderFactorySlot}
              useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              home={home}
              useSessionAccess={useSessionAccess}
              t={t}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/** Check whether the current top-level row lives in the project, with a stable light hint. */
function ownsCurrent(workspaceId: WorkspaceId, currentWorkspaceId: WorkspaceId | undefined): boolean {
  return currentWorkspaceId === workspaceId
}

/**
 * Render the W3 Web V2 browsing region.
 * @param props - root shell share, viewing store hooks, injected actions, and locale seat.
 * @returns the two-region sidebar body.
 */
export function W3Browser({
  wide, useSectionScroller, useSessions, useSessionStatus, useSessionAccess, useWorkspaceAccess, useWorkspaces,
  useManagedProjects, useHostInfo, useWorkspaceActionRequest, w3Actions, useW3View, startSession, open,
  requestSessionRename, settleWorkspaceAction, renameWorkspace, deleteWorkspace, createManagedProject,
  renderSlot, renderFactorySlot, useContextMenuOpener, useContextMenu, t,
}: WorkspaceBrowserRootProps) {
  const sessions = useSessions(state => state)
  const workspacesSnapshot = useWorkspaces(state => state)
  const statuses = useSessionStatus(snapshot => snapshot)
  const recentLimit = useW3View(state => state.recentLimit)
  const recentCollapsed = useW3View(state => state.recentCollapsed)
  const projectsCollapsed = useW3View(state => state.projectsCollapsed)
  const expandedProjects = useW3View(state => state.expandedProjects)
  const managedProjects = useManagedProjects(value => value)
  const home = useHostInfo(info => info.home)
  const [newProjectOpen, setNewProjectOpen] = useState(false)
  const { bindScrollerRef } = useSectionScroller()
  const workspaceActionRequest = useWorkspaceActionRequest(value => value)
  const now = Date.now()
  const personalTitle = t('personal.title')
  const defaultWorkspaceName = t('workspace.defaultName')
  const localizedWorkspaces = useMemo(
    () => workspacesSnapshot.items.map(workspace => ({
      ...workspace,
      title: workspace.personal === true
        ? personalTitle
        : workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
    })),
    [workspacesSnapshot.items, personalTitle, defaultWorkspaceName],
  )
  const projection = useMemo(() => projectW3Sidebar({
    sessions,
    workspaces: workspacesSnapshot,
    statuses,
    recentLimit,
    projectLimit: 5,
  }), [sessions, workspacesSnapshot, statuses, recentLimit])
  const titleByWorkspace = useMemo(
    () => new Map(localizedWorkspaces.map(workspace => [workspace.workspaceId, workspace.title])),
    [localizedWorkspaces],
  )
  const currentId = currentRowSessionId(sessions)
  const currentWorkspaceId = currentId === undefined
    ? undefined
    : workspacesSnapshot.items.find(workspace => workspace.sessionIds.includes(currentId))?.workspaceId
  const recent = projection.recent
  const projects = projection.projects.map(project => ({
    ...project,
    title: workspaceDisplayTitle(project.title, defaultWorkspaceName),
  }))
  const contextLabelFor = (workspaceId: WorkspaceId | undefined): string =>
    workspaceId === undefined ? t('group.ungrouped') : titleByWorkspace.get(workspaceId) ?? t('group.ungrouped')
  const titleOf = (node: SessionNode): string => node.title || t('session.untitled')
  // Equal titles in different scopes carry a short project/personal chip so the
  // two entries can be told apart in the shared Recent list.
  const ambiguityContexts = new Map<string, Set<string>>()
  const noteAmbiguity = (node: SessionNode, label: string): void => {
    const title = titleOf(node)
    const labels = ambiguityContexts.get(title) ?? new Set<string>()
    labels.add(label)
    ambiguityContexts.set(title, labels)
  }
  for (const row of recent) noteAmbiguity(row.node, contextLabelFor(row.workspaceId))
  for (const project of projects) for (const node of project.rows) noteAmbiguity(node, project.title)
  const ambiguousTitles = new Set(
    [...ambiguityContexts].filter(([, labels]) => labels.size > 1).map(([title]) => title),
  )

  const openSession = (sessionId: Parameters<WorkspaceBrowserRootProps['open']>[0]): void => {
    w3Actions.closeProjectHome()
    open(sessionId)
  }
  const openProject = (workspaceId: WorkspaceId, tab: W3ProjectTab): void => {
    w3Actions.openProjectHome(workspaceId, tab)
    startSession(workspaceId, { clearPreviousDraft: false })
  }
  const newProjectChat = (workspaceId: WorkspaceId): void => {
    w3Actions.closeProjectHome()
    startSession(workspaceId, { clearPreviousDraft: false })
  }

  if (!wide) {
    return <div className={clsx(css.root, css.rail)} data-w3-browser="rail" />
  }

  return (
    <div className={css.root} data-w3-browser="v2">
      <div ref={bindScrollerRef} className={css.listArea} data-w3-list-area="">
        {projection.loading
          ? <div className={css.loading} role="status">{t('w3.loading')}</div>
          : (
            <>
              {projection.error !== null && (
                <div className={css.error} role="alert">
                  <span className={css.errorText}>{projection.error.message}</span>
                </div>
              )}
              <section className={css.section} aria-label={t('w3.recent')}>
                <div className={css.sectionHeader}>
                  <button
                    type="button"
                    className={css.sectionToggle}
                    aria-expanded={!recentCollapsed}
                    aria-label={t('w3.recent')}
                    onClick={() => { w3Actions.setRecentCollapsed(!recentCollapsed) }}
                  >
                    <IconTriangleRightFillRegular className={clsx(css.arrow, !recentCollapsed && css.arrowOpen)} size={10} aria-hidden="true" />
                    <span className={css.sectionLabel}>{t('w3.recent')}</span>
                  </button>
                </div>
                {!recentCollapsed && (
                  <div className={css.rows} role="tree" aria-label={t('w3.recent')}>
                    {recent.map(row => (
                      <SessionNodeItem
                        key={`recent:${row.node.id}`}
                        node={row.node}
                        currentId={currentId}
                        now={now}
                        onOpen={openSession}
                        onRenameRequest={requestSessionRename}
                        renderSlot={renderSlot}
                        renderFactorySlot={renderFactorySlot}
                        useContextMenu={useContextMenu}
                        useContextMenuOpener={useContextMenuOpener}
                        home={home}
                        contextLabel={contextLabelFor(row.workspaceId)}
                        showContextLabel={ambiguousTitles.has(titleOf(row.node))}
                        useSessionAccess={useSessionAccess}
                        t={t}
                      />
                    ))}
                    {projection.recentTotal === 0 && projection.error === null && (
                      <div className={css.empty}>{t('empty.none')}</div>
                    )}
                    {recent.length < projection.recentTotal && projection.error === null && (
                      <button type="button" className={css.showMore} onClick={() => { w3Actions.showMoreRecent() }}>
                        {t('w3.showMore')}
                      </button>
                    )}
                  </div>
                )}
              </section>
              <section className={css.section} aria-label={t('w3.projects')}>
                <div className={css.sectionHeader}>
                  <button
                    type="button"
                    className={css.sectionToggle}
                    aria-expanded={!projectsCollapsed}
                    aria-label={t('w3.projects')}
                    onClick={() => { w3Actions.setProjectsCollapsed(!projectsCollapsed) }}
                  >
                    <IconTriangleRightFillRegular className={clsx(css.arrow, !projectsCollapsed && css.arrowOpen)} size={10} aria-hidden="true" />
                    <span className={css.sectionLabel}>{t('w3.projects')}</span>
                  </button>
                  {managedProjects && (
                    <Tooltip label={t('project.new')} delayMs={500} portal>
                      <button
                        type="button"
                        className={css.iconButton}
                        aria-label={t('project.new')}
                        onClick={() => { setNewProjectOpen(true) }}
                      >
                        <IconProjectAddOutlineRegular size={15} />
                      </button>
                    </Tooltip>
                  )}
                </div>
                {!projectsCollapsed && (
                  <div className={css.projects} role="tree" aria-label={t('w3.projects')}>
                    {projects.map(project => (
                      <W3ProjectGroup
                        key={`project-group:${project.workspaceId}`}
                        project={project}
                        expanded={expandedProjects[project.workspaceId] === true}
                        containsCurrent={ownsCurrent(project.workspaceId, currentWorkspaceId)}
                        now={now}
                        currentId={undefined}
                        home={home}
                        useSessionAccess={useSessionAccess}
                        useWorkspaceAccess={useWorkspaceAccess}
                        onToggle={() => { w3Actions.toggleProject(project.workspaceId) }}
                        onOpenHome={() => { openProject(project.workspaceId, 'conversations') }}
                        onNewSession={() => { newProjectChat(project.workspaceId) }}
                        onSettings={() => { openProject(project.workspaceId, 'settings') }}
                        onOpen={openSession}
                        onRenameRequest={requestSessionRename}
                        renderSlot={renderSlot}
                        renderFactorySlot={renderFactorySlot}
                        useContextMenu={useContextMenu}
                        useContextMenuOpener={useContextMenuOpener}
                        t={t}
                      />
                    ))}
                    {projects.length === 0 && projection.error === null && (
                      <div className={css.empty}>{t('w3.noProjects')}</div>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
      </div>
      {workspaceActionRequest !== null && (
        <WorkspaceDialogs
          key={`${workspaceActionRequest.action}/${workspaceActionRequest.workspaceId}`}
          request={workspaceActionRequest}
          workspaces={localizedWorkspaces}
          renameWorkspace={renameWorkspace}
          deleteWorkspace={deleteWorkspace}
          settleWorkspaceAction={settleWorkspaceAction}
          t={t}
        />
      )}
      {managedProjects && (
        <NewProjectDialog
          open={newProjectOpen}
          t={t}
          createProject={createManagedProject}
          onCreated={(workspaceId) => {
            setNewProjectOpen(false)
            openProject(workspaceId, 'conversations')
          }}
          onClose={() => { setNewProjectOpen(false) }}
        />
      )}
    </div>
  )
}
