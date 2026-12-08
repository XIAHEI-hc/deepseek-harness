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
import { browserSpaceApi, type SpaceAssetFilter } from './api.ts'
import type { SpaceFace, SpaceOverview } from './SpacePage.tsx'
import { SpacePage } from './SpacePage.tsx'
import { SpacePanelIcon } from './SpacePanelIcon.tsx'
import { DeliverySpaceAction, type DeliverySpaceFace } from './DeliverySpaceAction.tsx'
import { ComposerSpacePicker, type ComposerSpacePickerFace } from './ComposerSpacePicker.tsx'
import { SessionOutputs } from './SessionOutputs.tsx'
import { SessionSources } from './SessionSources.tsx'
import { createSessionResourcesStore } from './session-resource-store.ts'
import { SessionResourceLoader } from './session-resource-loader.ts'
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
  const resourceLoader = new SessionResourceLoader({
    sessionResources: (sessionId, query) => api.sessionResources(brandString<SessionId>(sessionId), query),
  })
  ctx.effect(() => () => { resourceLoader.dispose() }, 'ui-space: conversation resources loader')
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
      const requeued = await api.retryDelivery(coordinates.sessionId, coordinates.seq, coordinates.itemIndex)
      if (requeued) resourceLoader.invalidate(coordinates.sessionId)
      return requeued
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
    add: async (versionIds) => {
      const items = await api.addSelections(sessionId, versionIds)
      resourceLoader.invalidate(sessionId)
      return items
    },
    validate: versionIds => api.validateSelections(sessionId, versionIds),
    remove: async (selectionId) => {
      const removed = await api.removeSelection(sessionId, selectionId)
      resourceLoader.invalidate(sessionId)
      return removed
    },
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
    inject: (sessionId, actions) => resourceLoader.face(sessionId, actions),
  }, SessionOutputs))
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'space-sources',
    order: 11,
    label: () => t('resourcesSources'),
    locale: NS,
    store: resourcesStore,
    inject: (sessionId, actions) => resourceLoader.face(sessionId, actions),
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
