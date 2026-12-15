/**
 * Project outputs tab: fixed-version deliveries of the conversations the Host
 * accounts to one project. The platform page checks project membership on every
 * request; this component only renders returned rows, pages with the opaque
 * cursor, and offers the returned download/locate/reuse actions.
 */
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ProjectOutputsPage, ProjectOutputView } from './api.ts'
import css from './ProjectOutputs.module.css'

/** One project-output page and its continuation cursor. */
export interface ProjectOutputsFace {
  /** Read one page of the trusted project listing. */
  load(this: void, workspaceId: string, cursor?: string): Promise<ProjectOutputsPage>
  /** Authenticated download URL of one fixed version. */
  downloadUrl(this: void, versionId: string): string
  /** Scroll to the source message after its conversation has opened. */
  locate(this: void, sessionId: string, eventSeq: number): Promise<boolean>
  /** Open a new conversation in the project with this version staged as a draft. */
  reuse(this: void, versionId: string, workspaceId: string): Promise<boolean>
}

/** Props of the project-outputs slot occupant. */
export type ProjectOutputsProps =
  PropsRuntime<'w3.project.outputs'>
  & InjectFace<ProjectOutputsFace>
  & PropsLocale<'space'>

/** Key of one output row inside the loaded project page. */
function rowKey(item: ProjectOutputView): string {
  return `${item.sessionId}:${item.resourceId}`
}

/** Status label for a not-ready archival row, or undefined for a ready version. */
function statusLabel(item: ProjectOutputView, t: ProjectOutputsProps['t']): string | undefined {
  if (item.status === 'ready') return undefined
  if (item.status === 'failed' || item.status === 'retryable') return t('resourcesStatusFailed')
  if (item.status === 'unavailable' || item.status === 'revoked') return t('resourcesStatusUnavailable')
  return t('resourcesStatusPending')
}

/** Render one stored instant in the reader's locale; malformed data stays verbatim. */
function timeText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

/**
 * Render the project-home outputs body.
 * @param props - project owner share, output actions, and locale seat.
 * @returns the output list, paging control, and empty/error states.
 */
export function ProjectOutputs(props: ProjectOutputsProps) {
  const { workspaceId, projectTitle, openSession, closeProjectHome, load, downloadUrl, locate, reuse, t } = props
  const generation = useRef(0)
  const [items, setItems] = useState<readonly ProjectOutputView[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reuseFailed, setReuseFailed] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const current = generation.current + 1
    generation.current = current
    setItems([])
    setNextCursor(null)
    setError(null)
    setReuseFailed(null)
    setLoadingMore(false)
    setLoading(true)
    load(workspaceId).then((page) => {
      if (generation.current !== current) return
      setItems(page.items)
      setNextCursor(page.nextCursor)
      setLoading(false)
    }, () => {
      if (generation.current !== current) return
      setError(t('projectOutputsError'))
      setLoading(false)
    })
    return () => { generation.current += 1 }
  }, [workspaceId, reload, load, t])

  const showMore = async (): Promise<void> => {
    if (nextCursor === null || loadingMore || loading) return
    const current = generation.current
    setLoadingMore(true)
    setError(null)
    try {
      const page = await load(workspaceId, nextCursor)
      if (generation.current !== current) return
      setItems((existing) => {
        const seen = new Set(existing.map(rowKey))
        return [...existing, ...page.items.filter(item => !seen.has(rowKey(item)))]
      })
      setNextCursor(page.nextCursor)
    } catch {
      if (generation.current !== current) return
      setError(t('projectOutputsError'))
    } finally {
      if (generation.current === current) setLoadingMore(false)
    }
  }

  const openItem = (item: ProjectOutputView): void => {
    if (item.origin === undefined) return
    openSession(brandString<SessionId>(item.sessionId))
    void locate(item.sessionId, item.origin.eventSeq)
  }

  const reuseItem = async (item: ProjectOutputView): Promise<void> => {
    if (item.versionId === null) return
    setReuseFailed(null)
    const opened = await reuse(item.versionId, workspaceId)
    if (opened) {
      closeProjectHome()
      return
    }
    setReuseFailed(item.resourceId)
  }

  if (loading) {
    return (
      <div className={css.pane} data-w3-project-outputs-list={workspaceId} aria-busy="true">
        <div className={css.loading} role="status">{t('loading')}</div>
      </div>
    )
  }
  return (
    <div className={css.pane} data-w3-project-outputs-list={workspaceId}>
      {error !== null && (
        <div className={css.error} role="alert">
          <span>{error}</span>
          <button type="button" className={css.action} onClick={() => { setReload(value => value + 1) }}>{t('retry')}</button>
        </div>
      )}
      {error === null && items.length === 0 && (
        <div className={css.empty} role="status">{t('projectOutputsEmpty')}</div>
      )}
      {items.length > 0 && (
        <ul className={css.list} aria-label={projectTitle}>
          {items.map((item) => {
            const state = statusLabel(item, t)
            const versionId = item.versionId
            const canDownload = item.actions.download && versionId !== null
            const canLocate = item.actions.locate && item.origin !== undefined
            const canReuse = item.actions.reuse && versionId !== null
            return (
              <li key={rowKey(item)} className={css.row} data-project-output={item.resourceId} data-output-session={item.sessionId}>
                <div className={css.main}>
                  <div className={css.titleRow}>
                    <span className={css.name}>{item.name}</span>
                    {state !== undefined && <span className={css.status}>{state}</span>}
                  </div>
                  <div className={css.meta}>
                    <span>{t('resourcesVersion')} {versionId !== null && <code>{versionId.slice(-8)}</code>}</span>
                    <span>{t('resourcesTime')} {timeText(item.createdAt)}</span>
                    <span>{t('projectOutputsSource')} <code>{item.sessionId.slice(-8)}</code></span>
                    {item.origin !== undefined && (
                      <span>{t('resourcesOriginLine', { seq: item.origin.eventSeq, index: item.origin.itemIndex })}</span>
                    )}
                  </div>
                  {reuseFailed === item.resourceId && <span className={css.rowError}>{t('reuseTargetFailed')}</span>}
                </div>
                <div className={css.actions}>
                  {canDownload && (
                    <a
                      className={css.actionLink}
                      href={downloadUrl(versionId)}
                      download={item.name}
                      data-output-download={item.resourceId}
                    >
                      {t('download')}
                    </a>
                  )}
                  {canLocate && (
                    <button type="button" className={css.action} onClick={() => { openItem(item) }}>
                      {t('resourcesLocate')}
                    </button>
                  )}
                  {canReuse && (
                    <button
                      type="button"
                      className={css.action}
                      disabled={loadingMore}
                      onClick={() => { void reuseItem(item) }}
                    >
                      {t('useInNewConversation')}
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {nextCursor !== null && error === null && (
        <button type="button" className={css.loadMore} disabled={loadingMore} onClick={() => { void showMore() }}>
          {loadingMore ? t('loading') : t('loadMore')}
        </button>
      )}
    </div>
  )
}
