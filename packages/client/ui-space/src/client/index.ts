/**
 * Asset-space plugin, browser half: the persistent sidebar entry and its main
 * panel. Every value it shows comes from `/api/space/v1` through the injected
 * face; the browser never learns a host path or another user's ids.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { browserSpaceApi, type SpaceAssetFilter } from './api.ts'
import type { SpaceFace, SpaceOverview } from './SpacePage.tsx'
import { SpacePage } from './SpacePage.tsx'
import { SpacePanelIcon } from './SpacePanelIcon.tsx'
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
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-space: dictionaries')
  const face = (): SpaceFace => ({
    load: async (filter: SpaceAssetFilter, cursor?: string): Promise<SpaceOverview> => {
      const [capabilities, folders, page] = await Promise.all([api.capabilities(), api.folders(), api.assets(filter, cursor)])
      return { capabilities, folders, page }
    },
    asset: assetId => api.asset(assetId),
    impact: assetId => api.impact(assetId),
    preview: versionId => api.preview(versionId),
    contentUrl: versionId => api.downloadUrl(versionId),
    downloadUrl: versionId => api.downloadUrl(versionId),
    upload: async (file, folderId) => { await api.upload(file, folderId) },
    createFolder: async (name, parentId) => { await api.createFolder(name, parentId) },
    trash: async (assetId, detach, impactRevision) => {
      await api.trashAsset(assetId, { detach, ...(impactRevision === undefined ? {} : { impactRevision }) })
    },
    restore: async (assetId) => { await api.restoreAsset(assetId) },
  })
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 5,
    label: () => t('panel'),
    locale: NS,
  }, SpacePanelIcon))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: face,
  }, SpacePage))
}
