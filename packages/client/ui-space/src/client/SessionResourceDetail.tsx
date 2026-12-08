/**
 * Expanded detail of one conversation-resource row: the immutable version
 * facts and the actions the server marked available. Downloads always target
 * the archived version id, previews use the platform's safe preview answer,
 * and locating asks the Conversation shell to reveal the archived event.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { SpacePreview } from './api.ts'
import type { SessionResourcesFace } from './session-resource-loader.ts'
import type { SessionResourceView } from './api.ts'
import css from './SessionResources.module.css'

/** Locate coordinates the platform archived for one resource. */
export interface SessionResourceOriginRef {
  readonly sessionId: string
  readonly eventSeq: number
  readonly itemIndex: number
}

/** Face the section hands to the detail: fetch guards plus fixed-version actions. */
export interface SessionResourceSectionFace extends SessionResourcesFace {
  /** Read the safe preview answer of one archived version. */
  preview(this: void, versionId: string): Promise<SpacePreview>
  /** Authenticated download URL of one archived version. */
  downloadUrl(this: void, versionId: string): string
  /** Open the library at one fixed asset version. */
  openAsset(this: void, assetId: string, versionId: string): void
  /** Scroll the Chat transcript to the archived event; false when the turn is not loaded. */
  locate(this: void, origin: SessionResourceOriginRef): boolean
  /** Stage this fixed version as a draft source; it becomes a source only after sending. */
  reuse(this: void, versionId: string): Promise<boolean>
  /** Revoke every conversation grant of this fixed version; the archived version stays. */
  revoke(this: void, versionId: string): Promise<{ revoked: number; projectGrants: number }>
}

/** Detail copy seat. */
export interface SessionResourceDetailProps {
  readonly item: SessionResourceView
  readonly face: SessionResourceSectionFace
  /** Localized copy. */
  readonly t: (key: import('./locales.ts').SpaceKey, params?: Record<string, string | number>) => string
}

type PreviewState = { readonly kind: 'idle' } | { readonly kind: 'loading' } | { readonly kind: 'failed' } | { readonly kind: 'ready'; readonly preview: SpacePreview }
type LocateState = 'idle' | 'locating' | 'located' | 'unavailable'

/** Poll one short window for the Chat view's location marker. */
const LOCATE_POLL_MS = 120

/**
 * Render the expanded detail of one resource row.
 * @param props - the resource, the fixed-version actions, and copy.
 * @returns the detail block.
 */
export function SessionResourceDetail({ item, face, t }: SessionResourceDetailProps): ReactNode {
  const [preview, setPreview] = useState<PreviewState>({ kind: 'idle' })
  const [locate, setLocate] = useState<LocateState>('idle')
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  const versionId = item.versionId
  const loadPreview = async (): Promise<void> => {
    if (versionId === null) return
    setPreview({ kind: 'loading' })
    try {
      const answer = await face.preview(versionId)
      if (mounted.current) setPreview({ kind: 'ready', preview: answer })
    } catch (error) {
      void error
      if (mounted.current) setPreview({ kind: 'failed' })
    }
  }

  const locateOrigin = (): void => {
    if (item.origin === undefined) return
    setLocate('locating')
    if (!face.locate(item.origin)) {
      setLocate('unavailable')
      return
    }
    const deadline = Date.now() + 8000
    const tick = (): void => {
      if (!mounted.current) return
      if (document.querySelector('[data-chat-located]') !== null) {
        setLocate('located')
        return
      }
      if (Date.now() >= deadline) {
        setLocate('unavailable')
        return
      }
      window.setTimeout(tick, LOCATE_POLL_MS)
    }
    tick()
  }

  const version = versionId === null ? '' : versionId
  return (
    <div className={css.detail} data-session-resource-detail={item.resourceId}>
      <dl className={css.detailFacts}>
        <dt>{t('resourcesKind')}</dt><dd>{t(`resourcesKind${kindSuffix(item.kind)}` as import('./locales.ts').SpaceKey)}</dd>
        <dt>{t('resourcesVersion')}</dt><dd className={css.mono}>{version === '' ? '—' : version}</dd>
        <dt>{t('resourcesSize')}</dt><dd>{item.size === null ? '—' : formatSize(item.size)}</dd>
        <dt>{t('resourcesSha')}</dt><dd className={css.mono}>{item.sha256 ?? '—'}</dd>
        <dt>{t('resourcesTime')}</dt><dd>{formatTime(item.createdAt)}</dd>
        <dt>{t('resourcesOrigin')}</dt><dd>{item.origin === undefined ? t('resourcesLocateUnavailable') : t('resourcesOriginLine', { seq: item.origin.eventSeq, index: item.origin.itemIndex })}</dd>
      </dl>
      <div className={css.detailActions}>
        {item.actions.download && versionId !== null ? (
          <a className={css.detailButton} href={face.downloadUrl(versionId)} download={item.name}>{t('resourcesDownload')}</a>
        ) : null}
        {item.actions.preview && versionId !== null ? (
          <button type="button" className={css.detailButton} onClick={() => { void loadPreview() }}>{t('resourcesPreview')}</button>
        ) : (
          <span className={css.detailHint}>{t('resourcesPreviewUnavailable')}</span>
        )}
        {item.assetId !== null && versionId !== null ? (
          <button type="button" className={css.detailButton} onClick={() => { face.openAsset(item.assetId ?? '', versionId) }}>{t('resourcesInLibrary')}</button>
        ) : null}
        {item.origin !== undefined && item.actions.locate ? (
          <button type="button" className={css.detailButton} disabled={locate === 'locating'} onClick={() => { locateOrigin() }}>{t('resourcesLocate')}</button>
        ) : (
          <span className={css.detailHint}>{t('resourcesLocateUnavailable')}</span>
        )}
        {item.actions.reuse && versionId !== null ? (
          <button type="button" className={css.detailButton} onClick={() => {
            void face.reuse(versionId).then((added) => {
              if (!mounted.current) return
              setNotice(added ? t('resourcesReuseAdded') : t('resourcesReuseFailed'))
              if (added) void face.load()
            }, () => { if (mounted.current) setNotice(t('resourcesReuseFailed')) })
          }}>{t('resourcesReuse')}</button>
        ) : null}
        {item.actions.detach && versionId !== null ? (
          <button type="button" className={css.detailButton} onClick={() => {
            void face.revoke(versionId).then((result) => {
              if (!mounted.current) return
              setNotice(result.projectGrants > 0
                ? t('resourcesRevokedWithProjects', { count: result.projectGrants })
                : t('resourcesRevoked'))
              void face.load()
            }, () => { if (mounted.current) setNotice(t('resourcesRevokeFailed')) })
          }}>{t('resourcesRevoke')}</button>
        ) : null}
      </div>
      {notice === undefined ? null : <p className={css.detailHint}>{notice}</p>}
      {locate === 'located' ? <p className={css.detailHint}>{t('resourcesLocated')}</p> : null}
      {locate === 'unavailable' ? <p className={css.detailHint}>{t('resourcesLocateUnavailable')}</p> : null}
      {preview.kind === 'loading' ? <p className={css.detailHint}>{t('resourcesLoading')}</p> : null}
      {preview.kind === 'failed' ? <p className={css.detailHint}>{t('resourcesPreviewFailed')}</p> : null}
      {preview.kind === 'ready' ? (
        preview.preview.kind === 'text' ? (
          <pre className={css.preview}>{preview.preview.text ?? ''}</pre>
        ) : preview.preview.kind === 'image' ? (
          <img className={css.previewImage} src={face.downloadUrl(version)} alt={item.name} />
        ) : (
          <p className={css.detailHint}>{t('resourcesPreviewUnavailable')}</p>
        )
      ) : null}
    </div>
  )
}

/** Copy-key suffix of one resource kind. */
function kindSuffix(kind: SessionResourceView['kind']): string {
  switch (kind) {
    case 'delivery': return 'Delivery'
    case 'chat': return 'Chat'
    case 'selection': return 'Selection'
    case 'project-prepared': return 'Prepared'
    case 'manual': return 'Manual'
    case 'answer': return 'Answer'
    case 'legacy': return 'Legacy'
  }
}

/**
 * Format a byte count for the detail facts.
 * @param bytes - archived size.
 * @returns a compact binary unit.
 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  const units = ['KB', 'MB', 'GB'] as const
  let value = bytes / 1024
  let unit: string = units[0]
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024
    unit = units[index] ?? unit
  }
  return `${value.toFixed(1)} ${unit}`
}

/**
 * Format one archive instant for the detail facts.
 * @param value - ISO-8601 instant.
 * @returns the local date and clock.
 */
function formatTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(date)
}
