/**
 * Delivery-card action of the asset space: shows archival state for one
 * presented file and offers the download or a retry.
 *
 * The action receives the Host-owned authenticated route of the file, parses
 * only its session/sequence/index coordinates, and asks the platform for that
 * delivery's status. It never derives a path and never reads the file itself.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SpaceDeliveryStatus } from './api.ts'
import css from './SpacePage.module.css'

/** Injected face of the delivery action. */
export interface DeliverySpaceFace {
  lookup(this: void, actionUrl: string): Promise<SpaceDeliveryStatus | undefined>
  retry(this: void, actionUrl: string): Promise<boolean>
  downloadUrl(versionId: string): string
  openSource(actionUrl: string): void
  /** Workspaces the reader may open a new conversation in. */
  workspaces(): Promise<readonly { readonly workspaceId: string; readonly name: string }[]>
  /** Open the chosen workspace's new conversation with this version staged as a draft. */
  useInNewConversation(actionUrl: string, versionId: string, workspaceId: string): Promise<boolean>
}

/** Props of the delivery action. */
export type DeliverySpaceProps = PropsLocale<'space'> & InjectFace<DeliverySpaceFace> & {
  readonly actionUrl: string
}

/**
 * Render the archival state of one presented file.
 * @param props - localized copy, the injected face, and the Host action route.
 * @returns the action element, or null before a delivery row exists.
 */
export function DeliverySpaceAction(props: DeliverySpaceProps): ReactNode {
  const t = props.t
  const [status, setStatus] = useState<SpaceDeliveryStatus | 'loading' | undefined>('loading')
  const [retrying, setRetrying] = useState(false)
  const [workspaceOptions, setWorkspaceOptions] = useState<readonly { readonly workspaceId: string; readonly name: string }[]>([])
  const [targetWorkspace, setTargetWorkspace] = useState('')
  const [reuseFailed, setReuseFailed] = useState(false)
  const lookup = useRef(props.lookup)
  const retry = useRef(props.retry)
  lookup.current = props.lookup
  retry.current = props.retry
  const actionUrl = props.actionUrl
  useEffect(() => {
    let cancelled = false
    void lookup.current(actionUrl).then((value) => {
      if (!cancelled) setStatus(value)
    }, () => {
      if (!cancelled) setStatus(undefined)
    })
    return () => { cancelled = true }
  }, [actionUrl])
  useEffect(() => {
    let cancelled = false
    void props.workspaces().then((items) => {
      if (!cancelled) setWorkspaceOptions(items)
    }, () => {
      if (!cancelled) setWorkspaceOptions([])
    })
    return () => { cancelled = true }
  }, [props])
  if (status === 'loading' || status === undefined) return null
  if (status.state === 'ready' && status.versionId !== null) {
    return (
      <span className={css.deliveryAction}>
        <a href={props.downloadUrl(status.versionId)} download>{t('openInSpace')}</a>
        <select aria-label={t('reuseTargetWorkspace')} value={targetWorkspace} onChange={(event) => { setTargetWorkspace(event.target.value); setReuseFailed(false) }}>
          <option value="">{t('reuseChooseWorkspace')}</option>
          {workspaceOptions.map(workspace => (
            <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.name}</option>
          ))}
        </select>
        <button
          type="button"
          disabled={targetWorkspace === ''}
          onClick={() => {
            void props.useInNewConversation(actionUrl, status.versionId ?? '', targetWorkspace).then((opened) => {
              setReuseFailed(!opened)
            }, () => { setReuseFailed(true) })
          }}
        >{t('useInNewConversation')}</button>
        <button type="button" onClick={() => { props.openSource(actionUrl) }}>{t('returnToSource')}</button>
        {reuseFailed ? <span>{t('reuseTargetFailed')}</span> : null}
      </span>
    )
  }
  if (status.state === 'retryable' || status.state === 'failed') {
    return (
      <span className={css.deliveryAction}>
        <span>{t('deliveryFailed')}</span>
        <button
          type="button"
          disabled={retrying}
          onClick={() => {
            setRetrying(true)
            void retry.current(actionUrl).then(async (requeued) => {
              if (!requeued) return
              const next = await lookup.current(actionUrl)
              setStatus(next)
            }).finally(() => { setRetrying(false) })
          }}
        >
          {t('deliveryRetry')}
        </button>
      </span>
    )
  }
  return (
    <span className={css.deliveryAction}>
      {t('deliveryPending')}
      <button type="button" onClick={() => { props.openSource(actionUrl) }}>{t('returnToSource')}</button>
    </span>
  )
}
