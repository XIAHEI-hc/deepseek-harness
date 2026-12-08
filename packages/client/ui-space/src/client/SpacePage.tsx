/**
 * Asset-space page: the sidebar entry's main panel.
 *
 * The page lists the signed-in user's assets, filters them by tab, folder, and
 * name, uploads a local file, and opens one asset in a detail drawer. Every
 * value it shows comes through the injected face; the component owns only view
 * state and never reads a host path or an owner id.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  SpaceAssetFilter,
  SpaceAssetView,
  SpaceVersionView,
  SpaceCapabilities,
  SpaceFolderView,
  SpacePage as SpaceAssetPage,
  SpaceImpact,
  SpacePreview,
  SpaceOriginView,
  SpaceSource,
} from './api.ts'
import css from './SpacePage.module.css'

/** One loaded overview of the list surface. */
export interface SpaceOverview {
  readonly capabilities: SpaceCapabilities
  readonly folders: readonly SpaceFolderView[]
  readonly page: SpaceAssetPage<SpaceAssetView>
}

/** One fixed asset version another surface asked the page to show. */
export interface SpaceLaunch {
  readonly assetId: string
  readonly versionId: string
}

/** Injected face of the asset-space page. */
export interface SpaceFace {
  load(filter: SpaceAssetFilter, cursor?: string): Promise<SpaceOverview>
  asset(assetId: string): Promise<SpaceAssetView>
  versions(assetId: string): Promise<readonly SpaceVersionView[]>
  /** Consume the pending launch request, when another surface asked for one fixed version. */
  takeLaunch(): SpaceLaunch | undefined
  origins(assetId: string): Promise<readonly SpaceOriginView[]>
  impact(assetId: string): Promise<SpaceImpact>
  preview(versionId: string): Promise<SpacePreview>
  contentUrl(versionId: string): string
  downloadUrl(versionId: string): string
  upload(file: File, folderId: string): Promise<void>
  createFolder(name: string, parentId: string): Promise<void>
  update(assetId: string, patch: { name?: string; folderId?: string; favorite?: boolean }, revision: number): Promise<void>
  trash(assetId: string, detach: boolean, impactRevision?: number): Promise<void>
  restore(assetId: string): Promise<void>
}

/** Full props of the page. */
export type SpacePageProps = PropsLocale<'space'> & InjectFace<SpaceFace>

/** One tab of the list surface. */
type SpaceTab = 'all' | 'mine' | 'ai' | 'favorites' | 'trash'

/**
 * Render the asset-space page.
 * @param props - localized copy and the injected face.
 * @returns the page element.
 */
export function SpacePage(props: SpacePageProps): ReactNode {
  const t = props.t
  const [tab, setTab] = useState<SpaceTab>('all')
  const [query, setQuery] = useState('')
  const [folderId, setFolderId] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [overview, setOverview] = useState<SpaceOverview | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [selected, setSelected] = useState<SpaceAssetView | undefined>(undefined)
  const [detailVersion, setDetailVersion] = useState<SpaceVersionView | undefined>(undefined)
  const [preview, setPreview] = useState<SpacePreview | undefined>(undefined)
  const [origins, setOrigins] = useState<readonly SpaceOriginView[]>([])
  const [uploading, setUploading] = useState(false)
  const [folderDraft, setFolderDraft] = useState<string | undefined>(undefined)
  const [titleDraft, setTitleDraft] = useState('')
  const [moveTarget, setMoveTarget] = useState('')
  const [loadingMore, setLoadingMore] = useState(false)
  const [impact, setImpact] = useState<{ readonly asset: SpaceAssetView; readonly value: SpaceImpact } | undefined>(undefined)
  const sequence = useRef(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)

  const filter = useMemo<SpaceAssetFilter>(() => {
    const base: SpaceAssetFilter = {
      ...(folderId === '' ? {} : { folderId }),
      ...(typeFilter === '' ? {} : { type: typeFilter }),
    }
    if (tab === 'mine') return { ...base, source: 'upload' }
    if (tab === 'ai') return { ...base, source: 'delivery' }
    if (tab === 'favorites') return { ...base, favorite: true }
    if (tab === 'trash') return { ...base, status: 'trashed' }
    return base
  }, [folderId, tab, typeFilter])

  const reload = useCallback(async (): Promise<void> => {
    const current = sequence.current + 1
    sequence.current = current
    setLoading(true)
    setFailure(undefined)
    try {
      const next = await props.load({ ...filter, ...(query.trim() === '' ? {} : { q: query.trim() }) })
      if (sequence.current !== current) return
      setOverview(next)
    } catch (error) {
      if (sequence.current !== current) return
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      if (sequence.current === current) setLoading(false)
    }
  }, [filter, props, query])

  useEffect(() => {
    const timer = setTimeout(() => { void reload() }, 200)
    return () => { clearTimeout(timer) }
  }, [reload])

  const openDetailAt = useCallback(async (assetId: string, versionId: string): Promise<void> => {
    setPreview(undefined)
    setOrigins([])
    try {
      const asset = await props.asset(assetId)
      const versions = await props.versions(assetId)
      const version = versions.find(item => item.id === versionId) ?? asset.version
      setSelected(asset)
      setDetailVersion(version)
      void props.origins(asset.id).then(setOrigins, () => { setOrigins([]) })
      try {
        setPreview(await props.preview(version.id))
      } catch {
        // A preview failure leaves the download action available.
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    }
  }, [props])

  const openDetail = useCallback(async (asset: SpaceAssetView): Promise<void> => {
    await openDetailAt(asset.id, asset.version.id)
  }, [openDetailAt])

  useEffect(() => {
    const launch = props.takeLaunch()
    if (launch !== undefined) void openDetailAt(launch.assetId, launch.versionId)
    // The launch seat consumes its request, so a later render receives none.
  }, [openDetailAt, props])

  useEffect(() => {
    if (selected === undefined) return
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') closeDetail()
    }
    globalThis.addEventListener('keydown', onKey)
    return () => { globalThis.removeEventListener('keydown', onKey) }
  }, [selected])

  const onUpload = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    setUploading(true)
    setFailure(undefined)
    try {
      await props.upload(file, folderId)
      await reload()
    } catch (error) {
      setFailure(t('uploadFailed', { reason: error instanceof Error ? error.message : String(error) }))
    } finally {
      setUploading(false)
    }
  }

  const onCreateFolder = async (): Promise<void> => {
    const name = folderDraft?.trim() ?? ''
    if (name === '') return
    try {
      await props.createFolder(name, folderId)
      setFolderDraft(undefined)
      await reload()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    }
  }

  const closeDetail = (): void => {
    setSelected(undefined)
    setDetailVersion(undefined)
    setImpact(undefined)
    const trigger = triggerRef.current
    triggerRef.current = null
    if (trigger !== null) queueMicrotask(() => { trigger.focus() })
  }

  const loadMore = async (): Promise<void> => {
    const cursor = overview?.page.nextCursor
    if (cursor === null || cursor === undefined || loadingMore) return
    setLoadingMore(true)
    try {
      const next = await props.load({ ...filter, ...(query.trim() === '' ? {} : { q: query.trim() }) }, cursor)
      setOverview(current => current === undefined ? next : {
        ...current,
        page: {
          items: [
            ...current.page.items,
            ...next.page.items.filter(item => !current.page.items.some(existing => existing.id === item.id)),
          ],
          nextCursor: next.page.nextCursor,
        },
      })
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setLoadingMore(false)
    }
  }

  const saveEdit = async (): Promise<void> => {
    if (selected === undefined) return
    const patch: { name?: string; folderId?: string } = {}
    if (titleDraft.trim() !== '' && titleDraft.trim() !== selected.name) patch.name = titleDraft.trim()
    if (moveTarget !== selected.folderId) patch.folderId = moveTarget
    if (Object.keys(patch).length === 0) return
    try {
      await props.update(selected.id, patch, selected.revision)
      const refreshed = await props.asset(selected.id)
      setSelected(refreshed)
      setTitleDraft(refreshed.name)
      setMoveTarget(refreshed.folderId)
      await reload()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    }
  }

  const quota = overview?.capabilities.quota
  return (
    <section className={css.page} aria-label={t('title')}>
      <header className={css.header}>
        <div>
          <h1 className={css.title}>{t('title')}</h1>
          <p className={css.hint}>{t('subtitle')}</p>
          {quota === undefined ? null : (
            <p className={css.quota}>{t('quota', { used: formatBytes(quota.usedBytes), limit: formatBytes(quota.limitBytes) })}</p>
          )}
        </div>
        <div className={css.actions}>
          <input
            className={css.search}
            value={query}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            onChange={(event) => { setQuery(event.target.value) }}
          />
          <select className={css.search} value={typeFilter} aria-label={t('typeFilter')} onChange={(event) => { setTypeFilter(event.target.value) }}>
            <option value="">{t('typeAll')}</option>
            <option value="image">{t('typeImage')}</option>
            <option value="text">{t('typeText')}</option>
            <option value="pdf">{t('typePdf')}</option>
            <option value="archive">{t('typeArchive')}</option>
            <option value="other">{t('typeOther')}</option>
          </select>
          <button type="button" className={css.button} disabled={uploading} onClick={() => { fileInput.current?.click() }}>
            {uploading ? t('uploading') : t('upload')}
          </button>
          <input ref={fileInput} className={css.hidden} type="file" aria-hidden="true" tabIndex={-1} onChange={(event) => { void onUpload(event) }} />
          <button type="button" className={css.button} onClick={() => { setFolderDraft(current => current === undefined ? '' : undefined) }}>{t('newFolder')}</button>
        </div>
      </header>

      {folderDraft === undefined ? null : (
        <div className={css.folderForm}>
          <input
            className={css.search}
            value={folderDraft}
            placeholder={t('folderName')}
            aria-label={t('folderName')}
            onChange={(event) => { setFolderDraft(event.target.value) }}
            onKeyDown={(event) => { if (event.key === 'Enter') void onCreateFolder() }}
          />
          <button type="button" className={css.button} onClick={() => { void onCreateFolder() }}>{t('create')}</button>
          <button type="button" className={css.button} onClick={() => { setFolderDraft(undefined) }}>{t('cancel')}</button>
        </div>
      )}

      <nav className={css.tabs} aria-label={t('title')}>
        <button type="button" className={tab === 'all' ? `${css.tab} ${css.tabActive}` : css.tab} aria-pressed={tab === 'all'} onClick={() => { setTab('all') }}>{t('all')}</button>
        <button type="button" className={tab === 'mine' ? `${css.tab} ${css.tabActive}` : css.tab} aria-pressed={tab === 'mine'} onClick={() => { setTab('mine') }}>{t('mine')}</button>
        <button type="button" className={tab === 'ai' ? `${css.tab} ${css.tabActive}` : css.tab} aria-pressed={tab === 'ai'} onClick={() => { setTab('ai') }}>{t('ai')}</button>
        <button type="button" className={tab === 'favorites' ? `${css.tab} ${css.tabActive}` : css.tab} aria-pressed={tab === 'favorites'} onClick={() => { setTab('favorites') }}>{t('favorites')}</button>
        <button type="button" className={tab === 'trash' ? `${css.tab} ${css.tabActive}` : css.tab} aria-pressed={tab === 'trash'} onClick={() => { setTab('trash') }}>{t('trash')}</button>
      </nav>

      <div className={css.folders}>
        <button type="button" className={folderId === '' ? `${css.folder} ${css.folderActive}` : css.folder} onClick={() => { setFolderId('') }}>
          {t('folderAll')}
        </button>
        {(overview?.folders ?? []).map(folder => (
          <button
            key={folder.id}
            type="button"
            className={folderId === folder.id ? `${css.folder} ${css.folderActive}` : css.folder}
            onClick={() => { setFolderId(folder.id) }}
          >
            {folder.name}
          </button>
        ))}
      </div>

      {failure === undefined ? null : (
        <div className={css.error} role="alert">
          <p>{t('errorTitle')}</p>
          <p className={css.hint}>{failure}</p>
          <button type="button" className={css.button} onClick={() => { void reload() }}>{t('retry')}</button>
        </div>
      )}

      {loading && overview === undefined ? (
        <p className={css.hint}>{t('loading')}</p>
      ) : overview === undefined || overview.page.items.length === 0 ? (
        <div className={css.empty}>
          <p>{query.trim() === '' ? t('empty') : t('noResults')}</p>
          {query.trim() === '' ? <p className={css.hint}>{t('emptyHint')}</p> : null}
        </div>
      ) : (
        <ul className={css.list}>
          {overview.page.items.map(asset => (
            <li key={asset.id}>
              <button type="button" className={css.row} onClick={() => { void openDetail(asset) }}>
                <span className={css.name}>{asset.name}</span>
                <span className={css.meta}>{sourceLabel(asset.source, t)}</span>
                <span className={css.meta}>{formatBytes(asset.version.size)}</span>
                <span className={css.meta}>{formatDate(asset.updatedAt)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {overview?.page.nextCursor === null || overview?.page.nextCursor === undefined ? null : (
        <button type="button" className={css.button} disabled={loadingMore} onClick={() => { void loadMore() }}>
          {loadingMore ? t('loading') : t('loadMore')}
        </button>
      )}

      {selected === undefined ? null : (
        <div className={css.overlay} role="presentation" onClick={closeDetail}>
          <aside
            className={css.drawer}
            role="dialog"
            aria-modal="true"
            aria-label={selected.name}
            onClick={(event) => { event.stopPropagation() }}
          >
            <header className={css.detailHead}>
              <h2 className={css.detailTitle}>{selected.name}</h2>
              <button type="button" className={css.button} onClick={closeDetail}>{t('close')}</button>
            </header>
            {origins.some(origin => origin.sourceDeleted) ? (
              <p className={css.hint}>{t('sourceDeleted')}</p>
            ) : null}
            {detailVersion !== undefined && detailVersion.id !== selected.version.id ? (
              <p className={css.hint}>{t('historicalVersion', { n: detailVersion.ordinal })}</p>
            ) : null}
            <dl className={css.detailList}>
              <dt>{t('version')}</dt><dd>{t('versionLine', { n: (detailVersion ?? selected.version).ordinal })}</dd>
              <dt>{t('size')}</dt><dd>{formatBytes((detailVersion ?? selected.version).size)}</dd>
              <dt>{t('updated')}</dt><dd>{formatDate(selected.updatedAt)}</dd>
            </dl>
            <div className={css.folderForm}>
              <input
                className={css.search}
                value={titleDraft}
                aria-label={t('rename')}
                onChange={(event) => { setTitleDraft(event.target.value) }}
              />
              <select className={css.search} value={moveTarget} aria-label={t('moveTo')} onChange={(event) => { setMoveTarget(event.target.value) }}>
                <option value="">{t('folderAll')}</option>
                {(overview?.folders ?? []).map(folder => (
                  <option key={folder.id} value={folder.id}>{folder.name}</option>
                ))}
              </select>
              <button type="button" className={css.button} onClick={() => { void saveEdit() }}>{t('save')}</button>
            </div>
            {preview?.kind === 'text' ? (
              <pre className={css.preview}>{preview.text ?? ''}</pre>
            ) : preview?.kind === 'image' ? (
              <img className={css.image} src={props.contentUrl((detailVersion ?? selected.version).id)} alt={selected.name} />
            ) : (
              <p className={css.hint}>{t('previewUnavailable')}</p>
            )}
            <div className={css.actions}>
              <button
                type="button"
                className={css.button}
                aria-pressed={selected.favorite}
                onClick={() => {
                  void props.update(selected.id, { favorite: !selected.favorite }, selected.revision).then(async () => {
                    const refreshed = await props.asset(selected.id)
                    setSelected(refreshed)
                    await reload()
                  })
                }}
              >
                {selected.favorite ? t('unfavorite') : t('favorite')}
              </button>
              <a className={css.button} href={props.downloadUrl((detailVersion ?? selected.version).id)} download={selected.name}>{t('download')}</a>
              {selected.status === 'trashed' ? (
                <button type="button" className={css.button} onClick={() => { void props.restore(selected.id).then(reload) }}>{t('restore')}</button>
              ) : (
                <button
                  type="button"
                  className={css.button}
                  onClick={() => {
                    void props.impact(selected.id).then((value) => { setImpact({ asset: selected, value }) })
                  }}
                >
                  {t('delete')}
                </button>
              )}
            </div>
            {impact === undefined ? null : (
              <section className={css.impact} role="alertdialog" aria-label={t('deleteConfirm')}>
                <p>{t('deleteConfirm')}</p>
                <p className={css.hint}>{t('impactCounts', { projects: impact.value.projectBindings.length, sessions: impact.value.sessionBindings.length })}</p>
                <div className={css.actions}>
                  <button type="button" className={css.button} onClick={() => { setImpact(undefined) }}>{t('cancel')}</button>
                  <button
                    type="button"
                    className={css.button}
                    onClick={() => {
                      const target = impact
                      setImpact(undefined)
                      void props.trash(target.asset.id, true, target.value.revision).then(async () => {
                        closeDetail()
                        await reload()
                      })
                    }}
                  >
                    {t('delete')}
                  </button>
                </div>
              </section>
            )}
          </aside>
        </div>
      )}
    </section>
  )
}

/**
 * Read the localized source label of one asset.
 * @param source - recorded origin.
 * @param t - locale translator.
 * @returns the label.
 */
function sourceLabel(source: SpaceSource, t: SpacePageProps['t']): string {
  switch (source) {
    case 'upload': return t('sourceUpload')
    case 'chat': return t('sourceChat')
    case 'delivery': return t('sourceDelivery')
    case 'answer': return t('sourceAnswer')
    case 'legacy': return t('sourceLegacy')
    default: return t('sourceUpload')
  }
}

/**
 * Format one byte count.
 * @param bytes - size in bytes.
 * @returns a short human-readable size.
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit] ?? 'KiB'}`
}

/**
 * Format one ISO timestamp for the active locale.
 * @param iso - ISO timestamp.
 * @returns the localized date and time.
 */
function formatDate(iso: string): string {
  const value = new Date(iso)
  if (Number.isNaN(value.getTime())) return iso
  return value.toLocaleString()
}
