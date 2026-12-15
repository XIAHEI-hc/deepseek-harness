/**
 * W3 Web V2 hero home: the personal start page and the project home that
 * replaces the legacy hero chrome while V2 is active.
 *
 * Personal Home offers the four draft actions without sending. A blank Session
 * in a project shows either that project's home with its conversation list and
 * instruction settings, or the project conversation start when no project home
 * is open. The component owns no Session, draft, or fetch: it reads the shared
 * snapshots, the W3 viewing store, and the existing composer input facade.
 *
 * @module dsh-client-ui-workspace/rows/w3/W3Home
 */
import { useMemo, useState } from 'react'
import { Button, IconSearchOutlineRegular, IconSettingsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type {
  ProjectFileContentValue, ProjectFileView, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { visibleW3Sessions } from './projection.ts'
import type { W3ProjectTab, W3ViewState, W3ViewStoreActions } from '../../contract/w3.ts'
import { W3ProjectFiles } from './W3ProjectFiles.tsx'
import { W3ProjectTasks } from './W3ProjectTasks.tsx'
import css from './W3Home.module.css'

/** Injected navigation, settings, and shared W3 view callbacks of the hero home. */
export interface W3HomeInjected {
  /** The shared W3 view store instance; injected as a hook because the store mounts in the root overlay scope. */
  readonly hooks: { readonly w3View: ObservableSnapshot<W3ViewState> }
  /** Mutations of the shared W3 view store. */
  readonly w3Actions: W3ViewStoreActions
  /** Return to an authorized Session, closing the project home. */
  readonly openSession: (sessionId: SessionId) => void
  /** Start a fresh conversation in the given project. */
  readonly startSession: (workspaceId: WorkspaceId) => void
  /** Persist project instructions for later turns. */
  readonly setInstructions: (workspaceId: WorkspaceId, instructions: string) => Promise<void>
  /** Read the Host-persisted project instructions before deciding a save conflict. */
  readonly readInstructions: (workspaceId: WorkspaceId) => Promise<string>
  /** List the immutable material versions of one project. */
  readonly projectFiles: (workspaceId: WorkspaceId) => Promise<readonly ProjectFileView[]>
  /** Add one material version to a project. */
  readonly addProjectFile: (input: {
    readonly workspaceId: WorkspaceId
    readonly name: string
    readonly contentBase64: string
  }) => Promise<ProjectFileView>
  /** Read one material version for a browser download. */
  readonly readProjectFile: (workspaceId: WorkspaceId, fileId: string) => Promise<ProjectFileContentValue>
}

/** Full props of the W3 hero home registration. */
export type W3HomeProps =
  PropsRuntime<'conversation.hero.home'>
  & PropsRenderSlots<'w3.project.outputs'>
  & InjectFace<W3HomeInjected>
  & PropsLocale<'workspace'>

const QUICK_ACTIONS = [
  ['w3.home.action.analyze', 'w3.home.prompt.analyze'],
  ['w3.home.action.code', 'w3.home.prompt.code'],
  ['w3.home.action.data', 'w3.home.prompt.data'],
  ['w3.home.action.report', 'w3.home.prompt.report'],
] as const

function actionText(current: string, prompt: string, start: number, end: number): string {
  const before = current.slice(0, start)
  const after = current.slice(end)
  const leading = before === '' || /\s$/u.test(before) ? '' : '\n'
  const trailing = after === '' || /^\s/u.test(after) ? '' : '\n'
  return `${leading}${prompt}${trailing}`
}

/**
 * Render the personal or project home that replaces the legacy hero chrome.
 * @param props - composer standard props, shared W3 store, injected navigation, and locale seat.
 * @returns the home content above the composer.
 */
export function W3Home({
  sessionId, useSessions, useWorkspaces, useSessionStatus, useInput, inputActions, useW3View, w3Actions,
  openSession, startSession, setInstructions, readInstructions, projectFiles, addProjectFile, readProjectFile,
  renderSlot, t,
}: W3HomeProps) {
  const sessions = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const statuses = useSessionStatus(snapshot => snapshot)
  const input = useInput(state => state)
  const projectHome = useW3View(state => state.projectHome)
  const summary = sessionId === undefined ? undefined : sessions.byId[sessionId]
  const currentWorkspace = summary === undefined
    ? undefined
    : workspaces.items.find(workspace => workspace.sessionIds.includes(summary.id))
  const project = currentWorkspace !== undefined && currentWorkspace.personal !== true
    ? currentWorkspace
    : undefined
  const projectTitle = project === undefined
    ? undefined
    : workspaceDisplayTitle(project.title, t('workspace.defaultName'))
  const projectHomes = useMemo(
    () => visibleW3Sessions(sessions, workspaces, statuses),
    [sessions, workspaces, statuses],
  )
  const activeProjectTab: W3ProjectTab | undefined = project !== undefined
    && projectHome !== null
    && projectHome.workspaceId === project.workspaceId
    ? projectHome.tab
    : undefined
  const insertQuickAction = (prompt: string): void => {
    if (inputActions === undefined) return
    const span = inputActions.captureInsertion()
    inputActions.insertText(actionText(input?.draft ?? '', prompt, span.start, span.end), span)
  }
  if (project === undefined) {
    return (
      <div className={css.personal} data-w3-home="personal">
        <span className={css.badge}>{t('personal.title')}</span>
        <h1 className={css.personalTitle}>{t('w3.home.title')}</h1>
        <div className={css.quickActions}>
          {QUICK_ACTIONS.map(([label, prompt]) => (
            <button
              key={label}
              type="button"
              className={css.quickAction}
              disabled={inputActions === undefined}
              onClick={() => { insertQuickAction(t(prompt)) }}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>
    )
  }
  if (activeProjectTab === undefined) {
    return (
      <div className={css.projectStart} data-w3-home="project-start">
        <h1 className={css.projectStartTitle}>{t('w3.home.projectStart', { name: projectTitle ?? '' })}</h1>
      </div>
    )
  }
  const projectRows = projectHomes
    .filter(node => project.sessionIds.includes(node.id))
    .sort((left, right) => right.updatedAt - left.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const tabLabel = (tab: W3ProjectTab): string => {
    switch (tab) {
      case 'conversations': return t('w3.project.tab.conversations')
      case 'files': return t('w3.project.tab.files')
      case 'outputs': return t('w3.project.tab.outputs')
      case 'tasks': return t('w3.project.tab.tasks')
      case 'settings': return t('w3.project.tab.settings')
    }
  }
  const projectTabOrder: readonly W3ProjectTab[] = ['conversations', 'files', 'outputs', 'tasks', 'settings']
  return (
    <div className={css.projectHome} data-w3-home="project">
      <div className={css.projectHeader}>
        <h1 className={css.projectTitle}>{projectTitle}</h1>
        <div className={css.projectHeaderActions}>
          <Button variant="outline" size="sm" onClick={() => { startSession(project.workspaceId) }}>
            {t('actions.newSession')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<IconSearchOutlineRegular size={16} />}
            aria-label={t('w3.search.project')}
            onClick={() => { w3Actions.openSearch(project.workspaceId) }}
          />
          <Button
            variant="ghost"
            size="sm"
            icon={<IconSettingsOutlineRegular size={16} />}
            aria-label={t('w3.projectSettings')}
            onClick={() => { w3Actions.setProjectTab('settings') }}
          >
            {t('w3.project.tab.settings')}
          </Button>
        </div>
      </div>
      <div className={css.tabs} role="tablist" aria-label={projectTitle ?? ''}>
        {projectTabOrder.map(tab => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={activeProjectTab === tab}
            className={activeProjectTab === tab ? css.tabActive : css.tab}
            onClick={() => { w3Actions.setProjectTab(tab) }}
          >
            {tabLabel(tab)}
          </button>
        ))}
      </div>
      {activeProjectTab === 'settings' && (
        <ProjectInstructions
          key={project.workspaceId}
          project={project}
          setInstructions={setInstructions}
          readInstructions={readInstructions}
          t={t}
        />
      )}
      {activeProjectTab === 'conversations' && (
        <div className={css.projectConversations} role="list">
          {projectRows.map(node => (
            <button
              key={node.id}
              type="button"
              role="listitem"
              className={css.conversationRow}
              onClick={() => { openSession(node.id) }}
            >
              <span className={css.conversationTitle}>{node.title || t('session.untitled')}</span>
            </button>
          ))}
          {projectRows.length === 0 && <div className={css.empty}>{t('w3.project.empty')}</div>}
        </div>
      )}
      {activeProjectTab === 'files' && (
        <W3ProjectFiles
          key={`files:${project.workspaceId}`}
          workspaceId={project.workspaceId}
          projectFiles={projectFiles}
          addProjectFile={addProjectFile}
          readProjectFile={readProjectFile}
          t={t}
        />
      )}
      {activeProjectTab === 'outputs' && (
        <div className={css.outputsPane} data-w3-project-outputs={project.workspaceId}>
          {renderSlot('w3.project.outputs', {
            workspaceId: project.workspaceId,
            projectTitle: projectTitle ?? '',
            openSession,
            closeProjectHome: () => { w3Actions.closeProjectHome() },
          }, {
            fallback: <div className={css.empty} role="status">{t('w3.project.outputsUnavailable')}</div>,
          })}
        </div>
      )}
      {activeProjectTab === 'tasks' && (
        <W3ProjectTasks
          key={`tasks:${project.workspaceId}`}
          rows={projectRows}
          openSession={openSession}
          t={t}
        />
      )}
    </div>
  )
}

/** Project instruction editor; the draft survives a failed save and tab switches. */
function ProjectInstructions({
  project, setInstructions, readInstructions, t,
}: {
  project: WorkspaceView
  setInstructions: W3HomeInjected['setInstructions']
  readInstructions: W3HomeInjected['readInstructions']
  t: W3HomeProps['t']
}) {
  const [draft, setDraft] = useState(project.instructions ?? '')
  const [baseline, setBaseline] = useState(project.instructions ?? '')
  const [latest, setLatest] = useState(project.instructions ?? '')
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'failed' | 'conflict'>('idle')
  const saving = status === 'saving'
  const save = async (force: boolean): Promise<void> => {
    if (saving) return
    setStatus('saving')
    try {
      if (!force) {
        const current = await readInstructions(project.workspaceId)
        if (current !== baseline) {
          setLatest(current)
          setStatus('conflict')
          return
        }
      }
      await setInstructions(project.workspaceId, draft)
      setBaseline(draft)
      setLatest(draft)
      setStatus('saved')
    } catch {
      setStatus('failed')
    }
  }
  return (
    <div className={css.instructions}>
      <label className={css.instructionsLabel} htmlFor={`w3-instructions-${project.workspaceId}`}>
        {t('w3.project.instructions')}
      </label>
      <textarea
        id={`w3-instructions-${project.workspaceId}`}
        className={css.instructionsInput}
        value={draft}
        rows={6}
        disabled={saving}
        placeholder={t('w3.project.instructions.placeholder')}
        onChange={(event) => {
          setDraft(event.target.value)
          if (status === 'saved' || status === 'failed') setStatus('idle')
        }}
      />
      <div className={css.instructionsFooter}>
        <span className={css.instructionsScope}>{t('w3.project.instructions.scope')}</span>
        {status !== 'conflict' && (
          <Button
            variant="primary"
            size="sm"
            disabled={saving}
            onClick={() => { void save(false) }}
          >
            {saving ? t('w3.project.instructions.saving') : t('w3.project.instructions.save')}
          </Button>
        )}
      </div>
      {status === 'conflict' && (
        <div className={css.conflict} role="alert">
          <span>{t('w3.project.instructions.conflict')}</span>
          <div className={css.conflictActions}>
            <Button
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => {
                setDraft(latest)
                setBaseline(latest)
                setStatus('idle')
              }}
            >
              {t('w3.project.instructions.loadLatest')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving}
              onClick={() => { void save(true) }}
            >
              {t('w3.project.instructions.overwrite')}
            </Button>
          </div>
        </div>
      )}
      {status === 'saved' && <div className={css.saved} role="status">{t('w3.project.instructions.saved')}</div>}
      {status === 'failed' && <div className={css.failed} role="alert">{t('w3.project.instructions.failed')}</div>}
    </div>
  )
}
