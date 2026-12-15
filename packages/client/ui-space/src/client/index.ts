/**
 * Asset-space plugin, browser half: the persistent sidebar entry and its main
 * panel. Every value it shows comes from `/api/space/v1` through the injected
 * face; the browser never learns a host path or another user's ids.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-deliverables/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { W3AssetSearchProvider } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { browserSpaceApi, type SpaceAssetFilter } from './api.ts'
import type { SpaceFace, SpaceLaunch, SpaceOverview } from './SpacePage.tsx'
import { SpacePage } from './SpacePage.tsx'
import { SpacePanelIcon } from './SpacePanelIcon.tsx'
import { DeliverySpaceAction, type DeliverySpaceFace } from './DeliverySpaceAction.tsx'
import { ComposerSpacePicker, type ComposerSpacePickerFace } from './ComposerSpacePicker.tsx'
import { SessionOutputs } from './SessionOutputs.tsx'
import { SessionSources } from './SessionSources.tsx'
import { ProjectOutputs, type ProjectOutputsFace } from './ProjectOutputs.tsx'
import type { SessionResourceSectionFace } from './SessionResourceDetail.tsx'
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
    versions: assetId => api.versions(assetId),
    takeLaunch: () => {
      const launch = pendingLaunch
      pendingLaunch = undefined
      return launch
    },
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
  let pendingLaunch: SpaceLaunch | undefined
  const resourceLoader = new SessionResourceLoader({
    sessionResources: (sessionId, query) => api.sessionResources(brandString<SessionId>(sessionId), query),
  })
  ctx.effect(() => () => { resourceLoader.dispose() }, 'ui-space: conversation resources loader')
  const assetSearchProvider: W3AssetSearchProvider = {
    search: async (query, limit, signal) => {
      const capabilities = await api.capabilities()
      signal.throwIfAborted()
      if (!capabilities.enabled) return { items: [], unavailable: true }
      const page = await api.assets({ q: query, status: 'ready', limit }, undefined)
      signal.throwIfAborted()
      return {
        items: page.items.map(asset => ({ assetId: asset.id, versionId: asset.version.id, name: asset.name })),
      }
    },
    openAsset: (assetId, versionId) => {
      pendingLaunch = { assetId, versionId }
      ctx.get('layout')?.selectPanel(brandString<MainPanelId>(PANEL_ID))
    },
  }
  ctx.provide('w3AssetSearch', assetSearchProvider)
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
    workspaces: () => Promise.resolve((workspaces?.list.getSnapshot().items ?? []).map(workspace => ({
      workspaceId: workspace.workspaceId,
      name: workspace.title,
    }))),
    useInNewConversation: async (actionUrl, versionId, workspaceId) => {
      const coordinates = deliveryCoordinates(actionUrl)
      if (coordinates === undefined || uiWorkspace === undefined || workspaces === undefined) return false
      const target = workspaces.list.getSnapshot().items.find(item => item.workspaceId === workspaceId)
      if (target === undefined) return false
      await uiWorkspace.openWorkspace(target.workspaceId, (sessionId) => {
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
  /** Locate one event's turn in the currently open conversation, if its chat is loaded. */
  const locateTurn = (origin: { readonly sessionId: string; readonly eventSeq: number }): boolean => {
    const conversation = ctx.get('uiConversation')
    if (conversation === undefined) return false
    try {
      const binding = conversation.binding(brandString<SessionId>(origin.sessionId))
      const snapshot = binding.target('chat').getSnapshot()
      if (snapshot === undefined) return false
      let target: number | undefined
      for (const key of snapshot.order) {
        const node = snapshot.nodes.get(key)
        if (node === undefined) continue
        const location = node.location
        if (location.kind !== 'turn' && location.kind !== 'step') continue
        const start = location.turn.start
        const end = location.turn.end
        if (start === undefined) continue
        if (start.seq <= origin.eventSeq && (end === undefined || origin.eventSeq <= end.seq)) {
          target = location.turn.turn
          break
        }
      }
      if (target === undefined) return false
      const turnElements = [...document.querySelectorAll(`[data-chat-turn="${String(target)}"]`)]
      if (turnElements.length === 0) return false
      // Attach artifacts live on the Turn's tail card; prefer that source message
      // over highlighting every context and process row in the Turn.
      const tails = turnElements.filter(element => element.getAttribute('data-chat-flow-kind') === 'turn-tail')
      const messages = turnElements.filter((element) => {
        const kind = element.getAttribute('data-chat-flow-kind')
        return kind === 'tool-call' || kind === 'assistant-step' || kind === 'user'
      })
      const targets = tails.length > 0 ? tails : messages.length > 0 ? [messages[messages.length - 1] as Element] : []
      if (targets.length === 0) return false
      for (const element of targets) {
        element.scrollIntoView({ block: 'center' })
        if (element instanceof HTMLElement) {
          element.dataset.chatLocated = ''
          element.animate(
            [{ backgroundColor: 'transparent' }, { backgroundColor: 'var(--dsw-alias-bg-accent, transparent)' }, { backgroundColor: 'transparent' }],
            { duration: 1600 },
          )
          window.setTimeout(() => { delete element.dataset.chatLocated }, 4500)
        }
      }
      return true
    } catch (error) {
      void error
      return false
    }
  }

  /**
   * Build the full face of one section: guarded loading plus the fixed-version
   * actions and the Conversation-shell locate seat.
   */
  const sectionFace = (
    sessionId: SessionId,
    actions: Parameters<typeof resourceLoader.face>[1],
  ): SessionResourceSectionFace => ({
    ...resourceLoader.face(sessionId, actions),
    preview: versionId => api.preview(versionId),
    downloadUrl: versionId => api.downloadUrl(versionId),
    openAsset: (assetId, versionId) => {
      pendingLaunch = { assetId, versionId }
      ctx.get('layout')?.selectPanel(brandString<MainPanelId>(PANEL_ID))
    },
    reuse: async (versionId) => {
      const items = await api.addSelections(String(sessionId), [versionId])
      resourceLoader.invalidate(sessionId)
      return items.length > 0
    },
    revoke: async (versionId) => {
      const result = await api.revokeSessionVersion(String(sessionId), versionId)
      resourceLoader.invalidate(sessionId)
      return result
    },
    locate: origin => locateTurn(origin),
  })
  const projectOutputsFace = (): ProjectOutputsFace => ({
    load: (workspaceId, cursor) => api.projectOutputs(workspaceId, cursor),
    downloadUrl: versionId => api.downloadUrl(versionId),
    locate: async (sessionId, eventSeq) => {
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        if (locateTurn({ sessionId, eventSeq })) return true
        await new Promise(resolve => setTimeout(resolve, 150))
      }
      return false
    },
    reuse: async (versionId, workspaceId) => {
      // ui-space can activate before the workspace controller and navigation
      // services; read them at the action, not at plugin apply.
      const navigation = uiWorkspace ?? ctx.get('uiWorkspace')
      const controller = workspaces ?? ctx.get('workspaces')
      if (navigation === undefined || controller === undefined) return false
      const target = controller.list.getSnapshot().items.find(item => item.workspaceId === workspaceId)
      if (target === undefined) return false
      try {
        await navigation.openWorkspace(target.workspaceId, (sessionId) => {
          void api.addSelections(sessionId, [versionId]).catch(() => undefined)
        })
        return true
      } catch {
        return false
      }
    },
  })
  ctx.slots.inject('w3.project.outputs', () => ctx.slots.register({
    name: 'w3.project.outputs',
    locale: NS,
    inject: projectOutputsFace,
  }, ProjectOutputs))
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'space-outputs',
    order: 10,
    label: () => t('resourcesOutputs'),
    locale: NS,
    store: resourcesStore,
    inject: (sessionId, actions) => sectionFace(sessionId, actions),
  }, SessionOutputs))
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'space-sources',
    order: 11,
    label: () => t('resourcesSources'),
    locale: NS,
    store: resourcesStore,
    inject: (sessionId, actions) => sectionFace(sessionId, actions),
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
