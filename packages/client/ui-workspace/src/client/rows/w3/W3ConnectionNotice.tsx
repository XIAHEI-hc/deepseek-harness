/**
 * W3 Web V2 connection-status banner. The notice is frame-wide and reports that
 * the visible Session snapshots may be stale while the Client is offline or
 * reconnecting; it disappears once the connection is restored.
 *
 * @module dsh-client-ui-workspace/rows/w3/W3ConnectionNotice
 */
import { useEffect, useRef } from 'react'
import type { ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './W3ConnectionNotice.module.css'

/** Injected connection lifecycle for the frame-wide W3 status banner. */
export interface W3ConnectionNoticeInjected {
  readonly hooks: {
    /** Client connection lifecycle; undefined before the first outcome. */
    readonly connectionState: HostObservable<ConnectionState | undefined>
  }
}

/** Full props of the W3 connection-status banner registration. */
export type W3ConnectionNoticeProps =
  PropsRuntime<'shell.overlay'>
  & InjectFace<W3ConnectionNoticeInjected>
  & PropsLocale<'workspace'>

/**
 * Show a non-interactive warning while the connection is lost or reconnecting.
 * @param props - connection-state hook and locale seat.
 * @returns the banner, or null while the connection is healthy or first resolving.
 */
export function W3ConnectionNotice({ useConnectionState, t }: W3ConnectionNoticeProps) {
  const state = useConnectionState(value => value)
  const previous = useRef(state)
  const reconnecting = state === 'connecting'
    && (previous.current === 'disconnected' || previous.current === 'connected')
  useEffect(() => {
    previous.current = state
  }, [state])
  if (state !== 'disconnected' && !reconnecting) return null
  return (
    <div
      className={css.banner}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-w3-connection={state === 'disconnected' ? 'disconnected' : 'reconnecting'}
    >
      {state === 'disconnected' ? t('w3.connection.disconnected') : t('w3.connection.connecting')}
    </div>
  )
}
