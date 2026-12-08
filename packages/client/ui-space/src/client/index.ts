/**
 * Asset-space plugin, browser half: the persistent sidebar entry and its main
 * panel. Every value it shows comes from `/api/space/v1` through the injected
 * face; the browser never learns a host path or another user's ids.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-deliverables/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { BoundActions } from '@deepseek-ai/dsh-client-store'
import { browserSpaceApi, SpaceApiError, type SpaceAssetFilter } from './api.ts'
import type { SpaceFace, SpaceOverview } from './SpacePage.tsx'
import { SpacePage } from './SpacePage.tsx'
import { SpacePanelIcon } from './SpacePanelIcon.tsx'
import { DeliverySpaceAction, type DeliverySpaceFace } from './DeliverySpaceAction.tsx'
import { ComposerSpacePicker, type ComposerSpacePickerFace } from './ComposerSpacePicker.tsx'
import { SessionOutputs } from './SessionOutputs.tsx'
import { SessionSources } from './SessionSources.tsx'
import type { SessionResourcesFace } from './SessionResourceSection.tsx'
import { createSessionResourcesStore } from './session-resource-store.ts'
import { en, NS, zh, type SpaceKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Asset-space panel copy. */
    space: SpaceKey
  }
}

export type { SpaceKey } from './locales.ts'
export type { SpaceFace } from './SpacePage.tsx'

/** Sidebar row and main-panel key. */
const PANEL_ID = 'space'

/** Rows one conversation-resource request returns per role. */
const RESOURCE_PAGE_SIZE = 50

/** Required services: slot registration and localized copy. */
export const inject = ['slots', 'locale']

/**
 * Register the sidebar entry and the main panel.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const api = browserSpaceApi()
  const uiWorkspace = ctx.get('uiWorkspace')
  const workspaces = ctx.get('workspaces')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-space: dictionaries')
  const face = (): SpaceFace => ({
    load: async (filter: SpaceAssetFilter, cursor?: string): Promise<SpaceOverview> => {
      const [capabilities, folders, page] = await Promise.all([api.capabilities(), api.folders(), api.assets(filter, cursor)])
      return { capabilities, folders, page }
    },
    asset: assetId => api.asset(assetId),
    origins: assetId => api.origins(assetId),
    impact: assetId => api.impact(assetId),
    preview: versionId => api.preview(versionId),
    contentUrl: versionId => api.downloadUrl(versionId),
    downloadUrl: versionId => api.downloadUrl(versionId),
    upload: async (file, folderId) => { await api.upload(file, folderId) },
    createFolder: async (name, parentId) => { await api.createFolder(name, parentId) },
    update: async (assetId, patch, revision) => { await api.updateAsset(assetId, patch, revision) },
    trash: async (assetId, detach, impactRevision) => {
      await api.trashAsset(assetId, { detach, ...(impactRevision === undefined ? {} : { impactRevision }) })
    },
    restore: async (assetId) => { await api.restoreAsset(assetId) },
  })
  const resourcesStore = createSessionResourcesStore()
  /** One in-flight or completed answer per conversation, so both sections share a request. */
  const resourceLoads = new Map<string, { loaded: boolean; pending: Promise<void> | undefined }>()
  /**
   * Build the network face of the two conversation-resource sections.
   * @param sessionId - conversation the panel currently shows.
   * @param actions - baked writes of the shared store.
   * @returns the load, retry, and paging callbacks.
   */
  const resourcesFace = (
    sessionId: SessionId,
    actions: BoundActions<ReturnType<typeof createSessionResourcesStore>>,
  ): SessionResourcesFace => {
    let entry = resourceLoads.get(sessionId)
    if (entry === undefined) {
      entry = { loaded: false, pending: undefined }
      resourceLoads.set(sessionId, entry)
    }
    const current = entry
    const fetchAll = async (force: boolean): Promise<void> => {
      if (!force && current.loaded) return
      if (current.pending !== undefined) return current.pending
      const pending = (async (): Promise<void> => {
        actions.begin(sessionId)
        try {
          const view = await api.sessionResources(sessionId, { role: 'all', limit: RESOURCE_PAGE_SIZE })
          current.loaded = true
          actions.loaded(view)
        } catch (error) {
          if (error instanceof SpaceApiError && error.code === 'space-disabled') {
            current.loaded = true
            actions.disabled()
            return
          }
          actions.failed(error instanceof Error ? error.message : 'load-failed')
        } finally {
          current.pending = undefined
        }
      })()
      current.pending = pending
      return pending
    }
    return {
      load: () => fetchAll(false),
      retry: () => {
        current.loaded = false
        return fetchAll(true)
      },
      loadMore: async (role, cursor) => {
        actions.moreStarted(role)
        try {
          const view = await api.sessionResources(sessionId, {
            role: role === 'outputs' ? 'output' : 'source',
            limit: RESOURCE_PAGE_SIZE,
            ...(role === 'outputs' ? { outputCursor: cursor } : { sourceCursor: cursor }),
          })
          actions.moreLoaded(role, role === 'outputs' ? view.outputs : view.sources)
        } catch (error) {
          actions.failed(error instanceof Error ? error.message : 'load-failed')
        }
      },
    }
  }
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 5,
    label: () => t('panel'),
    locale: NS,
  }, SpacePanelIcon))
  const deliveryFace = (): DeliverySpaceFace => ({
    lookup: async (actionUrl) => {
      const coordinates = deliveryCoordinates(actionUrl)
      if (coordinates === undefined) return undefined
      try {
        return await api.delivery(coordinates.sessionId, coordinates.seq, coordinates.itemIndex)
      } catch {
        return undefined
      }
    },
    retry: async (actionUrl) => {
      const coordinates = deliveryCoordinates(actionUrl)
      if (coordinates === undefined) return false
      return await api.retryDelivery(coordinates.sessionId, coordinates.seq, coordinates.itemIndex)
    },
    downloadUrl: versionId => api.downloadUrl(versionId),
    openSource: (actionUrl) => {
      const coordinates = deliveryCoordinates(actionUrl)
      if (coordinates === undefined || uiWorkspace === undefined) return
      uiWorkspace.openSession(brandString<SessionId>(coordinates.sessionId))
    },
    useInNewConversation: async (actionUrl, versionId) => {
      const coordinates = deliveryCoordinates(actionUrl)
      if (coordinates === undefined || uiWorkspace === undefined || workspaces === undefined) return false
      const source = brandString<SessionId>(coordinates.sessionId)
      const snapshot = workspaces.list.getSnapshot()
      const workspace = snapshot.items.find(item => item.sessionIds.includes(source))
        ?? snapshot.items.find(item => item.personal === true)
        ?? snapshot.items[0]
      if (workspace === undefined) return false
      await uiWorkspace.openWorkspace(workspace.workspaceId, (sessionId) => {
        void api.addSelections(sessionId, [versionId]).catch(() => undefined)
      })
      return true
    },
  })
  const pickerFace = (sessionId: SessionId): ComposerSpacePickerFace => ({
    list: async () => (await api.assets({ limit: 50 })).items,
    selections: () => api.selections(sessionId),
    add: versionIds => api.addSelections(sessionId, versionIds),
    validate: versionIds => api.validateSelections(sessionId, versionIds),
    remove: selectionId => api.removeSelection(sessionId, selectionId),
  })
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'space-picker',
    order: 45,
    locale: NS,
    inject: pickerFace,
  }, ComposerSpacePicker))
  ctx.slots.inject('deliverables.file.actions', () => ctx.slots.register({
    name: 'deliverables.file.actions',
    id: 'space-delivery',
    order: 20,
    locale: NS,
    inject: deliveryFace,
  }, DeliverySpaceAction))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: face,
  }, SpacePage))
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'space-outputs',
    order: 10,
    label: () => t('resourcesOutputs'),
    locale: NS,
    store: resourcesStore,
    inject: (sessionId, actions) => resourcesFace(sessionId, actions),
  }, SessionOutputs))
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'space-sources',
    order: 11,
    label: () => t('resourcesSources'),
    locale: NS,
    store: resourcesStore,
    inject: (sessionId, actions) => resourcesFace(sessionId, actions),
  }, SessionSources))
}

/**
 * Read the session/sequence/index coordinates of one presented-file action URL.
 * @param actionUrl - Host-owned route with those query fields.
 * @returns the coordinates, or undefined when the route does not carry them.
 */
function deliveryCoordinates(actionUrl: string): { sessionId: string; seq: number; itemIndex: number } | undefined {
  const query = actionUrl.slice(actionUrl.indexOf('?'))
  const params = new URLSearchParams(query)
  const sessionId = params.get('sessionId')
  const seq = params.get('seq')
  const index = params.get('index')
  if (sessionId === null || seq === null || index === null) return undefined
  if (!/^\d+$/.test(seq) || !/^\d+$/.test(index)) return undefined
  return { sessionId, seq: Number(seq), itemIndex: Number(index) }
}
