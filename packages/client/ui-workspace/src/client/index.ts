import { IconEditOutlineRegular, IconFolderOpenRegular, IconTrashOutlineRegular, IconPinFillRegular, IconPinOutlineRegular, IconUnarchiveOutlineRegular, IconArchiveOutlineRegular, IconBranchOutlineRegular, IconCopyOutlineRegular, IconMailReadOutlineRegular, IconMailUnreadOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { SessionMenu } from './session-actions/SessionMenu.tsx'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
/**
 * Workspace plugin, browser half. Two registrations: WorkspaceBrowser fills
 * the sidebar shell's `sidebar.workspaces` hole (the whole browsing region),
 * and WorkspacePicker fills the conversation hero's picker hole
 * (`conversation.hero.workspace` — both hero forms). The `workspace.picker`
 * Component Factory renders the same picker for other plugins. All three read
 * real Host Workspaces through the global useWorkspaces hook, and each
 * declares its own `single` directory-flow child hole for the composed picker
 * package's client half. WorkspaceBrowser additionally declares the two Session row
 * action lists. Built-in Session menu actions contribute structured data to
 * ctx.contextMenus, while external React entries retain the legacy Slot. Dialogs and
 * the row-action notice register in `shell.overlay` (see the contract module doc). It also declares two
 * Session-row seats: the leading decoration a row renders only while its own
 * primary state is idle, and the section the row's hover card renders between
 * its relative time and its trailing status line. Export discipline:
 * packages/client/AGENTS.md.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context } from '@deepseek-ai/cordis'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { WorkspaceNavigationConfig } from '../types.ts'
import type { RemoteHostFacts } from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions, SessionForkError } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  IWorkspaces, SessionActivity, WorkspaceArchiveError, WorkspaceId, WorkspaceSnapshot,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only: pulls the Controller service merges.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls the Session root standard-hook merge.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// Type-only: pulls the useSessionStatus root standard-hook merge.
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import {
  type ArchiveSessionInjected, type DirectoryFlowSlotName, type ForkSessionInjected, menuOpenStateFactory, type PinSessionInjected,
  type SessionArchiveConfirmInjected, type SessionArchiveConfirmRequest,
  type RenameSessionInjected, type RowToast, type RowToastInjected, type RowToastState, type SessionRenameDialogInjected,
  type WorkspaceActionRequest, type SessionIdInjected, type WorkspaceBrowserInjected, type WorkspaceBrowserRootInjected,
  type WorkspacePickerInjected, type ProjectFilesInjected, type ProjectFilesRequest,
} from './contract/slots.ts'
import { createWorkspaceShortcutControls, installWorkspaceShortcuts } from './shortcuts.ts'
import { UiWorkspaceService } from './navigation.ts'
import { createWorkspaceViewStore } from './stores.ts'
import { WorkspaceBrowserRoot } from './rows/WorkspaceBrowserRoot.tsx'
import { createW3ViewStore } from './rows/w3/store.ts'
import { ArchiveSessionRowButton, SessionArchiveConfirmDialog } from './session-actions/ArchiveSession.tsx'
import { derive } from './session-actions/derived.ts'
import { registerSessionMenus } from './session-actions/context-menus.tsx'
import { PinSessionRowButton } from './session-actions/PinSession.tsx'
import { SessionRenameDialog } from './session-actions/RenameSession.tsx'
import { RowActionToast } from './session-actions/RowActionToast.tsx'
import { registerToasts } from './toast/register.ts'
import { ProjectFilesDialog } from './rows/ProjectFilesDialog.tsx'
import { WorkspacePicker, WorkspacePickerFactory } from './WorkspacePicker.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type WorkspaceKey } from './locales.ts'
import { installEmbedInnerBridge } from './rows/w3/embed-inner.ts'
import { W3ActivityPage, W3_ACTIVITY_PANEL, type W3ActivityInjected } from './rows/w3/W3Activity.tsx'
import { W3Home, type W3HomeInjected } from './rows/w3/W3Home.tsx'
import { W3OwnerDock } from './rows/w3/W3OwnerDock.tsx'
import { W3ConnectionNotice, type W3ConnectionNoticeInjected } from './rows/w3/W3ConnectionNotice.tsx'
import { W3SearchDialog, type W3SearchInjected } from './rows/w3/W3SearchDialog.tsx'
import { W3PendingNav, W3SearchNav, type W3PendingNavInjected, type W3SearchNavInjected } from './rows/w3/W3Nav.tsx'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'

export type { StartSessionOptions, UiWorkspace } from './navigation.ts'
export type {
  DirectoryFlowOwnerProps, DirectoryFlowSlotName, DirectoryPickingHooks, DirectoryPickingInjected,
  MenuOpenState, RowToast, SessionDragType, SessionRenameTarget, SessionRowOwnerProps, UseMenuOpenState, WorkspaceBrowserInjected,
  WorkspaceBrowserRootInjected,
  SessionRowScheduleOwnerProps,
  WorkspaceBrowserProps, WorkspaceBrowserRootProps,
  WorkspacePickerInjected, WorkspacePickerInput, WorkspacePickerProps,
} from './contract/slots.ts'
export type { WorkspaceKey } from './locales.ts'
export type { W3AssetSearchHit, W3AssetSearchResult, W3AssetSearchProvider } from './contract/w3.ts'

/** Localized follow-up text for the existing archive notice. */
export interface ArchiveNotice {
  readonly text: string
  readonly tone: 'success' | 'warning'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Replace the archive notice with a localized follow-up description.
     * @param sessionId - Session whose archive has succeeded.
     * @param next - fallback to the remaining notice providers.
     * @mode waterfall
     */
    'workspace/archive-notice'(sessionId: SessionId, next: () => Promise<ArchiveNotice | undefined>): Promise<ArchiveNotice | undefined>
    /**
     * Replace the archive notice when an admitted background operation fails.
     * @param sessionId - Session whose successful archive remains in effect.
     * @param text - localized failure and recovery guidance.
     * @mode emit
     */
    'workspace/archive-followup-failed'(sessionId: SessionId, text: string): void
    /**
     * Restore the plain archive notice when an announced follow-up ended without acting.
     * @param sessionId - Session whose successful archive remains in effect.
     * @mode emit
     */
    'workspace/archive-followup-settled'(sessionId: SessionId): void
    /**
     * Announce the Sessions one Workspace archive action archived. The action's own notice reports
     * only the count; listeners own any per-Session follow-up and report failures through
     * `workspace/archive-followup-failed`.
     * @param sessionIds - Sessions this action archived, in Workspace order; never empty.
     * @mode emit
     */
    'workspace/sessions-archived'(sessionIds: readonly SessionId[]): void
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface GlobalStandardProps {
    /** Selector hook over the pure Workspace Controller snapshot. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>
    /** Whether the current Peer may call `action` on one Workspace resource. */
    useWorkspaceAccess: (workspaceId: WorkspaceId, action: RemoteEndpoint) => boolean
  }

  interface LocaleNamespaceMap {
    /** The workspace browsing region and pick/create flow copy. */
    workspace: WorkspaceKey
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    workspaceOperation: unknown
    /** Recently viewed Sessions kept receiving history after leaving the main view. */
    recentViews: unknown
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'workspace'

/**
 * Required services (cordis fiber inject). The target slots are declared by
 * the ui-sidebar / ui-conversation applies, whose activation order relative
 * to this one is NOT constrained: dsh.client.inject edges are informational
 * (loading/prefetch metadata, never apply sequencing) and neither owner
 * provides a waitable service. apply therefore depends on each slot
 * declaration through `slots.inject()` instead of assuming order.
 * `uiSession.sessionStatus` provides the `useSessionStatus` hook the browser rows render with, so the plugin unloads
 * and reloads with it.
 */
export const inject = ['contextMenus',
  'slots', 'sessions', 'workspaces', 'locale', 'remote', 'remote.directoryPicker', 'layout', 'shortcuts', 'remoteAccess',
  'uiSession', 'uiSession.sessionStatus',
]

/**
 * Register the browser and picker once their slot declarations are on the
 * ledger. Inject factories return plain callbacks; data reads use the
 * framework's global hooks.
 * @param ctx - client root context.
 * @param config - Host-synced navigation configuration.
 */
export function apply(ctx: Context, config: SyncedConfig<WorkspaceNavigationConfig>): void {
  const sessions = ctx.get('sessions') as ISessions
  const workspaces = ctx.get('workspaces') as IWorkspaces
  // Managed platform capability: resolved once per connection so the browsing
  // region can offer name-only project creation instead of a directory picker.
  const managedProjects = createSnapshotStore(false)
  void Promise.resolve()
    .then(() => workspaces.capabilities())
    .then((capabilities) => { managedProjects.set(capabilities.managedProjects) })
    .catch((reason: unknown) => { console.warn('workspace capabilities unavailable:', reason) })
  // One viewing-store instance, created here as ui-layout does for its layout
  // store: the browser declares the handle, and the UiWorkspace service writes
  // view order through the same instance the renderer hands the browser.
  const viewHandle = createWorkspaceViewStore()
  const viewInstance = viewHandle.create()
  const viewStore: typeof viewHandle = { ...viewHandle, create: () => viewInstance }
  // W3 Web V2 presentation state is memory-only: its expansion keys hold
  // Workspace identities, so it must not survive a principal change.
  const w3Handle = createW3ViewStore()
  const w3Instance = w3Handle.create()
  const w3Store: typeof w3Handle = { ...w3Handle, create: () => w3Instance }
  const rowToast = createSnapshotStore<RowToastState | null>(null)
  let toastSeq = 0
  const notify = (toast: RowToast): void => { rowToast.set({ ...toast, seq: ++toastSeq }) }
  // The Client Config contract supplies these refs; their snapshots may carry
  // undefined until the Host sends a value, which navigation treats as legacy.
  const recentViewLimit = config.recentViewLimit
  // Host-synced W3 Web V2 switch; an absent or not-yet-synced value keeps the legacy UI.
  const w3WebV2 = derive(config.w3WebV2, value => value === true)
  const uiWorkspace = new UiWorkspaceService(
    ctx, ctx.remote.directoryPicker, workspaces, sessions, viewInstance.actions, notify, recentViewLimit, w3WebV2,
  )
  // The embed shell hosts this page in its same-origin inner iframe for the
  // assistant surface. Outside that hash-addressed channel the bridge is inert.
  if (typeof window !== 'undefined') {
    ctx.effect(() => {
      const bridge = installEmbedInnerBridge({
        windowRef: window,
        fetchImpl: globalThis.fetch.bind(globalThis),
        sessions: sessions.list,
        workspaces: workspaces.list,
        openSession: (sessionId) => { uiWorkspace.openSession(sessionId) },
        startSession: (workspaceId) => { uiWorkspace.startSession(workspaceId) },
      })
      return () => { bridge.dispose() }
    }, 'ui-workspace: embed inner bridge')
  }
  ctx.slots.provideRoot({
    hooks: { workspaces: workspaces.list },
    keyedHooks: {
      workspaceAccess: (workspaceId, action) => action === undefined
        ? undefined
        : ctx.remoteAccess.source('workspace', workspaceId, action),
    },
  })
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-workspace: dictionaries')
  const shortcutControls = createWorkspaceShortcutControls()

  const searchSessions: WorkspaceBrowserInjected['searchSessions'] = async (query, signal) => {
    const result = await sessions.search(query, signal)
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }

  // Stable per-surface occupancy sources (the renderer's hook cache keys by
  // source identity): true while the surface's directory-flow hole is filled.
  const flowSource = (hole: DirectoryFlowSlotName): HostObservable<boolean> => ({
    getSnapshot: () => ctx.slots.entries(hole).length > 0,
    subscribe: listener => ctx.slots.subscribe(hole, listener),
  })
  const browserFlowSource = flowSource('sidebar.workspaces.directoryFlow')
  const hostInfo: HostObservable<RemoteHostFacts> = {
    getSnapshot: () => ctx.remote.$host,
    subscribe: listener => ctx.on('connection/reset', listener),
  }
  const pickerFlowSource = flowSource('conversation.hero.workspace.directoryFlow')
  const factoryFlowSource = flowSource('workspace.picker.directoryFlow')
  const openSession: WorkspaceBrowserInjected['open'] = (sessionId) => {
    uiWorkspace.openSession(sessionId)
  }
  // Registry-global sets as Sets, rebuilt only when the Workspace snapshot changes.
  const pinnedSet = derive(workspaces.list, snapshot => new Set<SessionId>(snapshot.pinnedSessionIds))
  const archivedSet = derive(workspaces.list, snapshot => new Set<SessionId>(snapshot.archivedSessionIds))
  const markSession = (sessionId: SessionId, unread: boolean): void => {
    ctx.uiSession.sessionStatus.mark(sessionId, unread).catch(() => { notify({ kind: 'readingFailed' }) })
  }
  // Plugin-private facts the row actions and their overlay surfaces share:
  // the pending rename request and the notice on display. Each business
  // writes through its own injected callback and the surface reads through
  // its bound hook.
  const renameRequest = derive(shortcutControls.state, state => state.renameTarget)
  const archiveRequest = createSnapshotStore<SessionArchiveConfirmRequest | null>(null)
  const requestSessionRename = shortcutControls.rename
  const unarchiveSession = (sessionId: SessionId): void => {
    uiWorkspace.unarchiveSession(sessionId).catch((reason: unknown) => {
      console.warn('session unarchive rejected:', reason)
    })
  }
  const renameSession: SessionRenameDialogInjected['renameSession'] = async (sessionId, title) => {
    const result = await sessions.using(
      sessionId,
      { source: 'workspaceOperation' },
      reference => reference.binding.session.rename(title),
    )
    if (!result.ok) throw new Error(result.error.message)
  }
  const pinInjected = (): PinSessionInjected => ({
    hooks: { pinned: pinnedSet, archived: archivedSet },
    // Pin failures surface as a notice: nothing else on the surface moves, so
    // a silent failure would read as a dead action.
    pinSession: (sessionId) => {
      uiWorkspace.pinSession(sessionId).catch(() => { notify({ kind: 'pinFailed' }) })
    },
    unpinSession: (sessionId) => {
      uiWorkspace.unpinSession(sessionId).catch(() => { notify({ kind: 'unpinFailed' }) })
    },
  })
  ctx.on('workspace/archive-followup-failed', (sessionId, text) => {
    if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: 'archived', sessionId, message: text, tone: 'warning' })
  })
  ctx.on('workspace/archive-followup-settled', (sessionId) => {
    if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: 'archived', sessionId })
  })
  const archiveNotice = async (sessionId: SessionId, kind: 'archived' | 'stoppedAndArchived'): Promise<void> => {
    let message: ArchiveNotice | undefined
    try {
      message = await ctx.waterfall('workspace/archive-notice', sessionId, () => Promise.resolve(undefined))
    } catch (error) {
      console.warn('session archive notice unavailable:', error)
    }
    notify({ kind, sessionId, ...message === undefined ? {} : { message: message.text, tone: message.tone } })
  }
  const archiveInjected = (): ArchiveSessionInjected => ({
    hooks: { archived: archivedSet },
    // Archive preserves the log and the account position, so a quiet Session
    // needs no confirmation; the notice offers undo and the archived filter.
    // The Host's refusal for running work is the one case that asks first:
    // the confirmation names that work and offers to stop it.
    archiveSession: (sessionId) => {
      uiWorkspace.archiveSession(sessionId).then(() => archiveNotice(sessionId, 'archived')).catch((reason: unknown) => {
        const activity = activeSessionRefusal(reason)
        if (activity === undefined) {
          console.warn('session archive rejected:', reason)
          return
        }
        const displayTitle = sessions.list.getSnapshot().byId[sessionId]?.displayTitle ?? sessionId
        archiveRequest.set({ sessionId, displayTitle, activity })
      })
    },
    unarchiveSession,
  })
  installWorkspaceShortcuts(ctx, uiWorkspace, shortcutControls, archiveInjected().archiveSession,
    (reason) => { notify({ kind: 'shortcutForkFailed', reason }) }, markSession,
    () => { if (w3WebV2.getSnapshot()) w3Instance.actions.openSearch() }, w3WebV2.getSnapshot())
  const archiveConfirmInjected = (): SessionArchiveConfirmInjected => ({
    hooks: { archiveRequest },
    settleSessionArchive: () => { archiveRequest.set(null) },
    stopAndArchiveSession: async (sessionId) => {
      await uiWorkspace.archiveSession(sessionId, { stopActivity: true })
      await archiveNotice(sessionId, 'stoppedAndArchived')
    },
  })
  const forkInjected = (): ForkSessionInjected => ({
    forkSession: (sessionId) => {
      uiWorkspace.forkSession(sessionId, (childId) => {
        ctx.get('productAnalytics')?.track('branch_session_click', { session_id: childId, parent_session_id: sessionId, click_position: 'sidebar' })
      }, { allowMigration: false }).catch((error: unknown) => {
        if (error instanceof Error && error.name === 'SessionForkError'
          && (error as SessionForkError).rpcError.code === 'session/migration-required') {
          notify({ kind: 'forkRequiresOpen', sessionId })
        }
      })
    },
  })
  const sessionIdInjected = (): SessionIdInjected => ({
    copySessionId: async (sessionId) => {
      const copied = await writeClipboard(sessionId)
      notify({ kind: copied ? 'sessionIdCopied' : 'sessionIdCopyFailed' })
    },
  })
  const renameInjected = (): RenameSessionInjected => ({ requestSessionRename })
  const renameDialogInjected = (): SessionRenameDialogInjected => ({
    hooks: { renameRequest },
    settleSessionRename: shortcutControls.closeRename,
    renameSession,
  })
  const toastActions = {
    undoArchive: unarchiveSession,
    showArchived: () => {
      if (w3WebV2.getSnapshot()) {
        w3Instance.actions.openSearch()
        w3Instance.actions.setSearchFilter('archived')
        return
      }
      viewInstance.actions.setArchivedFilter('show')
    },
    openForkSource: (sessionId: SessionId) => {
      if (workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) {
        notify({ kind: 'archivedNotOpenable' })
        return
      }
      openSession(sessionId)
    },
  }
  registerToasts(ctx, viewStore, toastActions)
  const rowToastInjected = (): Pick<RowToastInjected, 'hooks' | 'dismissToast'> => ({
    hooks: { toast: rowToast },
    dismissToast: () => { rowToast.set(null) },
  })
  const workspaceActionRequest = createSnapshotStore<WorkspaceActionRequest | null>(null)
  const projectFilesRequest = createSnapshotStore<ProjectFilesRequest | null>(null)
  const projectFilesInjected = (): ProjectFilesInjected => ({
    hooks: { projectFilesRequest },
    loadProjectFiles: async workspaceId => await workspaces.projectFiles(workspaceId),
    addProjectFile: async input => await workspaces.addProjectFile(input),
    readProjectFile: async (workspaceId, fileId) => await workspaces.readProjectFile(workspaceId, fileId),
    settleProjectFiles: () => { projectFilesRequest.set(null) },
  })
  const requestWorkspaceAction = (workspaceId: WorkspaceId, displayTitle: string, action: 'rename' | 'delete'): void => {
    const workspace = workspaces.list.getSnapshot().items.find(row => row.workspaceId === workspaceId)
    if (workspace === undefined || !ctx.remoteAccess.source('workspace', workspaceId, `workspace/${action}`).getSnapshot()) return
    workspaceActionRequest.set({ action, workspaceId, displayTitle, storedTitle: workspace.title })
  }
  ctx.slots.inject('contextMenu.icon', function* () {
    for (const [key, Icon] of Object.entries({
      'workspace.rename': IconEditOutlineRegular, 'workspace.files': IconFolderOpenRegular, 'workspace.delete': IconTrashOutlineRegular,
      'workspace.pin': IconPinOutlineRegular, 'workspace.unpin': IconPinFillRegular,
      'workspace.archive': IconArchiveOutlineRegular, 'workspace.unarchive': IconUnarchiveOutlineRegular,
      'workspace.fork': IconBranchOutlineRegular, 'workspace.copy': IconCopyOutlineRegular,
      'workspace.markRead': IconMailReadOutlineRegular, 'workspace.markUnread': IconMailUnreadOutlineRegular,
    })) yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
  })
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.rename', target: 'workspace', order: 100,
    resolve: ({ workspaceId, displayTitle }) => ctx.remoteAccess.source('workspace', workspaceId, 'workspace/rename').getSnapshot()
      ? [{ id: 'rename', label: ctx.locale.bind(NS)('rename'), icon: { key: 'workspace.rename' }, run: () => { requestWorkspaceAction(workspaceId, displayTitle, 'rename') } }] : [],
  }), 'workspace: rename menu action')
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.files', target: 'workspace', order: 200,
    resolve: ({ workspaceId, displayTitle }) => ctx.remoteAccess.source('workspace', workspaceId, 'workspace/projectFiles').getSnapshot()
      ? [{
        id: 'files',
        label: ctx.locale.bind(NS)('project.files.menu'),
        icon: { key: 'workspace.files' },
        run: () => { projectFilesRequest.set({ workspaceId, title: displayTitle }) },
      }] : [],
  }), 'workspace: project files menu action')
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.delete', target: 'workspace', order: 300,
    resolve: ({ workspaceId, displayTitle }) => ctx.remoteAccess.source('workspace', workspaceId, 'workspace/delete').getSnapshot()
      ? [{ id: 'delete', label: ctx.locale.bind(NS)('delete.workspace'), icon: { key: 'workspace.delete' }, danger: true, separatorBefore: true,
        run: () => { requestWorkspaceAction(workspaceId, displayTitle, 'delete') } }] : [],
  }), 'workspace: delete menu action')
  // Archives every unarchived Session of the Workspace regardless of the current
  // list filter; a Host refusal for running work archives none of them.
  const archiveAllSessions = (workspaceId: WorkspaceId): void => {
    uiWorkspace.archiveAllSessions(workspaceId).then((archived) => {
      notify({ kind: 'workspaceSessionsArchived', count: archived.length })
      if (archived.length > 0) ctx.emit('workspace/sessions-archived', archived)
    }).catch((reason: unknown) => {
      // Client plugin bundles do not share error-class identity, so the check goes by name.
      const failure = reason instanceof Error && reason.name === 'WorkspaceArchiveError'
        ? (reason as WorkspaceArchiveError).rpcError
        : undefined
      if (failure?.code === 'workspace/sessions-active') {
        notify({ kind: 'workspaceSessionsActive', count: failure.details.sessions.length })
        return
      }
      console.warn('workspace sessions archive rejected:', reason)
      notify({ kind: 'workspaceSessionsArchiveFailed' })
    })
  }
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.archiveAllSessions', target: 'workspace', order: 250,
    resolve: ({ workspaceId }) => {
      if (!ctx.remoteAccess.source('workspace', workspaceId, 'workspace/archiveAllSessions').getSnapshot()) return []
      const snapshot = workspaces.list.getSnapshot()
      const archived = new Set(snapshot.archivedSessionIds)
      const members = snapshot.items.find(row => row.workspaceId === workspaceId)?.sessionIds ?? []
      return [{ id: 'archiveAllSessions', label: ctx.locale.bind(NS)('menu.archiveAllSessions'),
        icon: { key: 'workspace.archive' }, disabled: members.every(id => archived.has(id)),
        run: () => { archiveAllSessions(workspaceId) } }]
    },
  }), 'workspace: archive sessions menu action')
  const browserInjected = (): WorkspaceBrowserRootInjected => ({
    w3Actions: w3Instance.actions,
    settleWorkspaceAction: () => { workspaceActionRequest.set(null) },
    // Explicit group actions keep their target; unscoped New Session inherits
    // the current Session Workspace before the recent-Workspace fallback.
    startSession: (workspaceId, options) => { uiWorkspace.startSession(workspaceId, options) },
    open: openSession,
    searchSessions,
    searchResultLimit: sessions.searchResultLimit,
    requestSessionRename,
    notifyArchivedNotOpenable: () => { notify({ kind: 'archivedNotOpenable' }) },
    renameWorkspace: async (workspaceId, title) => { await workspaces.rename(workspaceId, title) },
    deleteWorkspace: async (workspaceId) => { await workspaces.delete(workspaceId) },
    insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
      await workspaces.insertBefore(workspaceId, beforeWorkspaceId)
    },
    unarchiveSession: async (sessionId) => { await uiWorkspace.unarchiveSession(sessionId) },
    createWorkspace: input => workspaces.create(input),
    createManagedProject: input => workspaces.createManaged(input),
    requestSearch: shortcutControls.search,
    requestAddWorkspace: shortcutControls.add,
    closeAddWorkspace: shortcutControls.closeAdd,
    setDirectoryBusy: shortcutControls.directoryBusy,
    hooks: { workspaceActionRequest, contextMenuOpener: ctx.contextMenus.opener, directoryFlow: browserFlowSource, hostInfo,
      managedProjects, workspaceShortcuts: shortcutControls.state, shortcuts: ctx.shortcuts.catalog,
      w3WebV2, w3View: w3Instance },
  })
  const pickerInjected = (directoryFlow: HostObservable<boolean>) => (): WorkspacePickerInjected => ({
    createWorkspace: input => workspaces.create(input),
    hooks: { directoryFlow },
  })
  // Each registration declares its owned children in the same call; slot
  // injection follows both the owner and declaration HMR lifetimes.
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register(
    {
      name: 'sidebar.workspaces',
      children: {
        'sidebar.workspaces.directoryFlow': { kind: 'single', scope: 'root' },
        'sidebar.workspaces.session.row.action': { kind: 'list', scope: 'root' },
        'sidebar.session.row.leading': { kind: 'list', scope: 'root', inline: true },
        'sidebar.session.row.trailing': { kind: 'list', scope: 'root', inline: true },
        'sidebar.session.row.hover': { kind: 'list', scope: 'root' },
      },
      store: viewStore,
      inject: browserInjected,
      locale: NS,
    },
    WorkspaceBrowserRoot,
  ))
  ctx.slots.inject('contextMenu.content', () => ctx.slots.register({
    name: 'contextMenu.content', key: 'session',
    children: { 'sidebar.workspaces.session.menu.item': {
      kind: 'list', scope: 'root', inject: { hooks: { menuOpenState: menuOpenStateFactory, shortcuts: ctx.shortcuts.catalog } },
    } },
  }, SessionMenu))
  registerSessionMenus(ctx, {
    ...pinInjected(), ...archiveInjected(), ...renameInjected(), ...forkInjected(), ...sessionIdInjected(),
    markSession,
  })
  ctx.slots.inject('sidebar.workspaces.session.row.action', function* () {
    yield ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'archive', order: 100, locale: NS, inject: archiveInjected }, ArchiveSessionRowButton)
    yield ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'pin', order: 200, locale: NS, inject: pinInjected }, PinSessionRowButton)
  })
  // The surfaces the actions raise live in the frame-wide layer: they must
  // outlive the row menu the action sat in.
  ctx.slots.inject('shell.overlay', function* () {
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.session-rename', locale: NS, inject: renameDialogInjected,
    }, SessionRenameDialog)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.session-archive', locale: NS, inject: archiveConfirmInjected,
    }, SessionArchiveConfirmDialog)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.project-files', locale: NS, inject: projectFilesInjected,
    }, ProjectFilesDialog)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.row-toast', inject: rowToastInjected,
      children: { 'workspace.toast': { kind: 'keyed', scope: 'root' } },
    }, RowActionToast)
  })
  ctx.slots.inject('conversation.hero.workspace', () => ctx.slots.register(
    {
      name: 'conversation.hero.workspace',
      children: { 'conversation.hero.workspace.directoryFlow': { kind: 'single', scope: 'root' } },
      inject: pickerInjected(pickerFlowSource),
      locale: NS,
    },
    WorkspacePicker,
  ))
  // The reusable picker depends on no other declaration, so the definition
  // and its directory-flow hole live for this plugin's lifetime.
  ctx.slots.registerFactory({
    name: 'workspace.picker',
    scope: 'root',
    children: { 'workspace.picker.directoryFlow': { kind: 'single', scope: 'root' } },
    inject: pickerInjected(factoryFlowSource),
    locale: NS,
  }, WorkspacePickerFactory)
  const searchProjectMaterials = async (
    query: string,
    scope: WorkspaceId | undefined,
    signal: AbortSignal,
  ): Promise<readonly { workspaceId: WorkspaceId; fileId: string; name: string }[]> => {
    const lowered = query.toLocaleLowerCase()
    const targets = workspaces.list.getSnapshot().items
      .filter(item => item.personal !== true && (scope === undefined || item.workspaceId === scope))
    const hits: { workspaceId: WorkspaceId; fileId: string; name: string }[] = []
    for (const target of targets) {
      signal.throwIfAborted()
      const files = await workspaces.projectFiles(target.workspaceId)
      signal.throwIfAborted()
      const seen = new Set<string>()
      for (const file of files) {
        if (seen.has(file.name)) continue
        seen.add(file.name)
        if (file.name.toLocaleLowerCase().includes(lowered)) {
          hits.push({ workspaceId: target.workspaceId, fileId: file.fileId, name: file.name })
        }
      }
    }
    return hits
  }
  const w3SearchInjected = (): W3SearchInjected => ({
    searchSessions,
    searchProjectMaterials,
    searchAssets: async (query, signal) => {
      const provider = ctx.get('w3AssetSearch')
      if (provider === undefined) return { items: [], unavailable: true }
      return await provider.search(query, sessions.searchResultLimit, signal)
    },
    searchResultLimit: sessions.searchResultLimit,
    openSession: (sessionId) => {
      w3Instance.actions.closeProjectHome()
      uiWorkspace.openSession(sessionId)
    },
    openProjectHome: (workspaceId) => {
      w3Instance.actions.openProjectHome(workspaceId, 'conversations')
      uiWorkspace.startSession(workspaceId, { clearPreviousDraft: false })
    },
    openProjectFiles: (workspaceId) => {
      w3Instance.actions.openProjectHome(workspaceId, 'files')
      uiWorkspace.startSession(workspaceId, { clearPreviousDraft: false })
    },
    openAsset: (assetId, versionId) => { ctx.get('w3AssetSearch')?.openAsset(assetId, versionId) },
    unarchiveSession: async (sessionId) => { await uiWorkspace.unarchiveSession(sessionId) },
  })
  const noConnectionState: ConnectionHandle['state'] = {
    getSnapshot: () => undefined,
    subscribe: () => () => undefined,
  }
  // Resolve lazily: V2 unit harnesses can mount without the connection service.
  const connectionState = (): ConnectionHandle['state'] =>
    (ctx.get('connection') as ConnectionHandle | undefined)?.state ?? noConnectionState
  const w3ActivityInjected = (): W3ActivityInjected => ({
    hooks: { connectionState: connectionState() },
    openSession: (sessionId) => {
      w3Instance.actions.closeProjectHome()
      uiWorkspace.openSession(sessionId)
    },
    closePanel: () => { ctx.layout.selectPanel(null) },
  })
  const w3SearchNavInjected = (): W3SearchNavInjected => ({
    openSearch: () => { w3Instance.actions.openSearch() },
  })
  const w3ConnectionNoticeInjected = (): W3ConnectionNoticeInjected => ({
    hooks: { connectionState: connectionState() },
  })
  const w3PendingNavInjected = (): W3PendingNavInjected => ({
    hooks: { connectionState: connectionState() },
    openActivity: () => { ctx.layout.selectPanel(brandString<MainPanelId>(W3_ACTIVITY_PANEL)) },
  })
  const w3HomeInjected = (): W3HomeInjected => ({
    hooks: { w3View: w3Instance },
    w3Actions: w3Instance.actions,
    openSession: (sessionId) => {
      w3Instance.actions.closeProjectHome()
      uiWorkspace.openSession(sessionId)
    },
    startSession: (workspaceId) => {
      w3Instance.actions.closeProjectHome()
      uiWorkspace.startSession(workspaceId, { clearPreviousDraft: false })
    },
    setInstructions: async (workspaceId, instructions) => {
      await workspaces.setInstructions(workspaceId, instructions)
    },
    readInstructions: async workspaceId => (await workspaces.readProjectInstructions(workspaceId)).instructions,
    projectFiles: async workspaceId => await workspaces.projectFiles(workspaceId),
    addProjectFile: async input => await workspaces.addProjectFile(input),
    readProjectFile: async (workspaceId, fileId) => await workspaces.readProjectFile(workspaceId, fileId),
  })
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'w3-search', locale: NS, store: w3Store, inject: w3SearchInjected,
  }, W3SearchDialog))
  ctx.slots.inject('sidebar.w3.nav.before', () => ctx.slots.register({
    name: 'sidebar.w3.nav.before', id: 'search', order: 10, locale: NS, inject: w3SearchNavInjected,
  }, W3SearchNav))
  ctx.slots.inject('sidebar.w3.nav.after', () => ctx.slots.register({
    name: 'sidebar.w3.nav.after', id: 'pending', order: 10, locale: NS, inject: w3PendingNavInjected,
  }, W3PendingNav))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: W3_ACTIVITY_PANEL, locale: NS, inject: w3ActivityInjected,
  }, W3ActivityPage))
  // V2-only occupancies follow the live switch: removing an entry restores the
  // legacy hero and composer chrome, so config changes need no page reload.
  const registerWhileV2 = (register: () => () => void): () => void => {
    let dispose: (() => void) | undefined
    const sync = (): void => {
      if (w3WebV2.getSnapshot()) {
        if (dispose !== undefined) return
        dispose = register()
        return
      }
      if (dispose === undefined) return
      dispose()
      dispose = undefined
    }
    const stop = w3WebV2.subscribe(sync)
    sync()
    return () => {
      stop()
      dispose?.()
      dispose = undefined
    }
  }
  ctx.slots.inject('conversation.hero.home', () => registerWhileV2(() => ctx.slots.register({
    name: 'conversation.hero.home', locale: NS, inject: w3HomeInjected,
    children: { 'w3.project.outputs': { kind: 'single', scope: 'root' } },
  }, W3Home)))
  ctx.slots.inject('conversation.input.dock', () => registerWhileV2(() => ctx.slots.register({
    name: 'conversation.input.dock', id: 'w3-owner', order: -10, locale: NS,
  }, W3OwnerDock)))
  ctx.slots.inject('shell.overlay', () => registerWhileV2(() => ctx.slots.register({
    name: 'shell.overlay', id: 'w3-connection', locale: NS, inject: w3ConnectionNoticeInjected,
  }, W3ConnectionNotice)))
}

/**
 * The activity a Host `workspace/session-active` refusal reported, or nothing
 * for any other failure. The class identity check goes by name: client plugin
 * bundles do not share error-class identity.
 */
function activeSessionRefusal(reason: unknown): readonly SessionActivity[] | undefined {
  if (!(reason instanceof Error) || reason.name !== 'WorkspaceArchiveError') return undefined
  const { rpcError } = reason as WorkspaceArchiveError
  return rpcError.code === 'workspace/session-active' ? rpcError.details.activity : undefined
}
