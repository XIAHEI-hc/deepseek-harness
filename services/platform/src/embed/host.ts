/**
 * Framework-free browser host for the `dsh.embed` 2.0 iframe.
 *
 * The host owns the iframe node and the message listener. It validates that a
 * frame comes from the exact child `contentWindow` and configured child origin,
 * validates the protocol envelope, and rejects duplicate/out-of-order frames.
 * `destroy()` removes exactly the listener and timers it created, so mounting
 * and destroying a host repeatedly leaves no listeners behind.
 *
 * @module @deepseek-ai/dsh-platform-services/embed/host
 */

import {
  EmbedProtocolError,
  EmbedSequence,
  createEnvelope,
  parseEnvelope,
  type EmbedEnvelope,
} from './protocol.ts'

/** Minimal window surface the host uses; tests can inject a fake. */
export interface EmbedWindowLike {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  setTimeout(handler: () => void, timeout: number): number
  clearTimeout(handle: number): void
}

/** Ready facts returned after the child accepts HELLO. */
export interface EmbedReady {
  readonly frameNonce: string
  readonly channelId: string
  readonly revision: number
}

/** Event delivered after a validated child frame. */
export interface EmbedHostEvent {
  readonly envelope: EmbedEnvelope
}

/** Options accepted by {@link EmbedHost}. */
export interface EmbedHostOptions {
  /** Iframe the parent owns. Its `contentWindow` is the only accepted source. */
  readonly iframe: HTMLIFrameElement
  /** Exact origin of the iframe document, for example `https://ai.example.internal`. */
  readonly frameOrigin: string
  /** Mode the child shell should render. */
  readonly mode: 'workspace' | 'assistant'
  /** Optional UI theme and locale copied into HELLO. */
  readonly theme?: 'light' | 'dark' | undefined
  readonly locale?: string | undefined
  /** Byte cap for one frame. */
  readonly maxMessageBytes?: number | undefined
  /** HELLO-to-READY deadline in milliseconds. */
  readonly handshakeTimeoutMs?: number | undefined
  /** Injected window/time source for tests. */
  readonly windowRef?: EmbedWindowLike | undefined
  /** Unique request id factory; defaults to `crypto.randomUUID()`. */
  readonly requestIdFactory?: (() => string) | undefined
  /** Receives validated child frames after READY. */
  readonly onEvent?: ((event: EmbedHostEvent) => void) | undefined
}

const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000

/** Parent-side embed host. */
export class EmbedHost {
  readonly channelId: string
  private readonly iframe: HTMLIFrameElement
  private readonly frameOrigin: string
  private readonly windowRef: EmbedWindowLike
  private readonly maxMessageBytes: number
  private readonly handshakeTimeoutMs: number
  private readonly requestIdFactory: () => string
  private readonly onEvent: ((event: EmbedHostEvent) => void) | undefined
  private readonly mode: 'workspace' | 'assistant'
  private readonly theme: 'light' | 'dark'
  private readonly locale: string
  private readonly sequence = new EmbedSequence()
  private handler: ((event: MessageEvent) => void) | undefined
  private timer: number | undefined
  private seq = 0
  private state: 'idle' | 'helloing' | 'ready' | 'destroyed' = 'idle'
  private resolveReady: ((ready: EmbedReady) => void) | undefined
  private rejectReady: ((error: Error) => void) | undefined
  private revision = 0
  private frameNonce = ''

  /** Create a host; no listener is attached until {@link mount}. */
  constructor(options: EmbedHostOptions) {
    this.iframe = options.iframe
    this.frameOrigin = exactOrigin(options.frameOrigin)
    this.windowRef = options.windowRef ?? window
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.requestIdFactory = options.requestIdFactory ?? (() => crypto.randomUUID())
    this.onEvent = options.onEvent
    this.mode = options.mode
    this.theme = options.theme ?? 'light'
    this.locale = options.locale ?? 'zh-CN'
    this.channelId = randomId(this.requestIdFactory)
  }

  /**
   * Attach the listener and send HELLO; resolves only after a valid READY.
   * Calling `mount` twice without `destroy` rejects with `ALREADY_MOUNTED`.
   * @returns READY facts from the child shell.
   */
  mount(): Promise<EmbedReady> {
    if (this.state !== 'idle') return Promise.reject(new EmbedProtocolError('ALREADY_MOUNTED'))
    this.state = 'helloing'
    const handler = (event: MessageEvent): void => { this.handleMessage(event) }
    this.handler = handler
    this.windowRef.addEventListener('message', handler)
    const promise = new Promise<EmbedReady>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    this.timer = this.windowRef.setTimeout(() => {
      if (this.state !== 'helloing') return
      this.fail(new EmbedProtocolError('HANDSHAKE_TIMEOUT'))
    }, this.handshakeTimeoutMs)
    this.post({
      type: 'HELLO',
      payload: {
        mode: this.mode,
        theme: this.theme,
        locale: this.locale,
      },
    })
    return promise
  }

  /**
   * Send one parent-to-frame frame after READY.
   * @param type - parent-to-frame message type.
   * @param payload - validated payload fields for that type.
   */
  send(type: 'SET_CONTEXT' | 'SET_MODE' | 'OPEN_THREAD' | 'NEW_CHAT' | 'ATTACH_RESOURCE'
    | 'OPEN_LIBRARY' | 'THEME_CHANGED' | 'LOGOUT', payload: Readonly<Record<string, unknown>> = {}): void {
    if (this.state !== 'ready') throw new EmbedProtocolError('NOT_READY')
    this.post({ type, payload })
  }

  /**
   * Send the one-time code to the shell after READY.
   * @param code - short-lived code returned by the PixLab launch endpoint.
   */
  authorize(code: string): void {
    if (this.state !== 'ready') throw new EmbedProtocolError('NOT_READY')
    if (this.frameNonce === '') throw new EmbedProtocolError('FRAME_NONCE_MISSING')
    this.post({ type: 'AUTH', payload: { code, frameNonce: this.frameNonce } })
  }

  /** Remove the listener and timer; idempotent. */
  destroy(): void {
    if (this.state === 'destroyed') return
    this.state = 'destroyed'
    if (this.handler !== undefined) {
      this.windowRef.removeEventListener('message', this.handler)
      this.handler = undefined
    }
    if (this.timer !== undefined) {
      this.windowRef.clearTimeout(this.timer)
      this.timer = undefined
    }
    this.rejectReady?.(new EmbedProtocolError('DESTROYED'))
    this.resolveReady = undefined
    this.rejectReady = undefined
  }

  /** Current lifecycle state. */
  get lifecycle(): 'idle' | 'helloing' | 'ready' | 'destroyed' {
    return this.state
  }

  private post(input: {
    readonly type: Parameters<typeof createEnvelope>[0]['type']
    readonly payload: Readonly<Record<string, unknown>>
  }): void {
    const target = this.iframe.contentWindow
    if (target === null) throw new EmbedProtocolError('FRAME_UNAVAILABLE')
    this.seq += 1
    const envelope = createEnvelope({
      type: input.type,
      channelId: this.channelId,
      requestId: this.requestIdFactory(),
      seq: this.seq,
      revision: this.revision,
      payload: input.payload,
    })
    target.postMessage(JSON.stringify(envelope), this.frameOrigin)
  }

  private handleMessage(event: MessageEvent): void {
    const frame = this.iframe.contentWindow
    if (frame === null || event.source !== frame) return
    if (event.origin !== this.frameOrigin) return
    let envelope: EmbedEnvelope
    try {
      envelope = parseEnvelope(event.data, {
        direction: 'frame-to-parent',
        maxBytes: this.maxMessageBytes,
        channelId: this.channelId,
      })
      this.sequence.accept(envelope)
    } catch (error) {
      if (error instanceof EmbedProtocolError) {
        this.onEvent?.({ envelope: createEnvelope({
          type: 'ERROR',
          channelId: this.channelId,
          requestId: this.requestIdFactory(),
          seq: this.seq + 1,
          revision: this.revision,
          payload: { replyTo: 'unknown', code: error.code, retryable: false },
        }) })
        return
      }
      return
    }
    this.revision = envelope.revision
    if (envelope.type === 'READY' && this.state === 'helloing') {
      const frameNonce = envelope.payload.frameNonce
      if (typeof frameNonce !== 'string' || frameNonce.length < 16) {
        this.fail(new EmbedProtocolError('INVALID_FRAME_NONCE'))
        return
      }
      if (this.timer !== undefined) {
        this.windowRef.clearTimeout(this.timer)
        this.timer = undefined
      }
      this.state = 'ready'
      this.frameNonce = frameNonce
      this.resolveReady?.({ frameNonce, channelId: this.channelId, revision: envelope.revision })
      this.resolveReady = undefined
      this.rejectReady = undefined
      // Acknowledge READY; the child never treats ACK as another READY.
      this.post({ type: 'ACK', payload: { replyTo: envelope.requestId } })
      return
    }
    if (envelope.type === 'ERROR') this.fail(new EmbedProtocolError('CHILD_ERROR'))
    this.onEvent?.({ envelope })
  }

  private fail(error: Error): void {
    if (this.state === 'ready' || this.state === 'destroyed') return
    this.rejectReady?.(error)
    this.resolveReady = undefined
    this.rejectReady = undefined
    this.destroy()
  }
}

function randomId(factory: () => string): string {
  const value = factory()
  if (value.length < 8) throw new EmbedProtocolError('INVALID_REQUEST_ID')
  return value
}

function exactOrigin(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new EmbedProtocolError('INVALID_ORIGIN')
  }
  if (parsed.origin === 'null' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new EmbedProtocolError('INVALID_ORIGIN')
  }
  return parsed.origin
}
