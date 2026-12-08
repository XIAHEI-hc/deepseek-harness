// @vitest-environment jsdom
/** Parent-side host lifecycle, source/origin checks, and zero-leak teardown. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EmbedHost } from '../src/embed/host.ts'

const FRAME_ORIGIN = 'https://ai.pixlab.test'

/** Fake event target with listener accounting. */
class FakeWindow {
  listeners = new Set<(event: MessageEvent) => void>()
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>()
  private nextTimer = 0
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void {
    expect(type).toBe('message')
    this.listeners.add(listener)
  }
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void {
    expect(type).toBe('message')
    this.listeners.delete(listener)
  }
  setTimeout(handler: () => void, timeout: number): number {
    this.nextTimer += 1
    this.timers.set(this.nextTimer, setTimeout(handler, timeout))
    return this.nextTimer
  }
  clearTimeout(handle: number): void {
    const timer = this.timers.get(handle)
    if (timer !== undefined) clearTimeout(timer)
    this.timers.delete(handle)
  }
  dispatch(event: MessageEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}

function fakeIframe(): { iframe: HTMLIFrameElement; posted: ReturnType<typeof vi.fn>; frameWindow: object } {
  const frameWindow = { postMessage: vi.fn() }
  return { iframe: { contentWindow: frameWindow } as unknown as HTMLIFrameElement, posted: frameWindow.postMessage, frameWindow }
}

function readyMessage(channelId: string, overrides: Record<string, unknown> = {}): MessageEvent {
  return new MessageEvent('message', {
    origin: FRAME_ORIGIN,
    source: null,
    data: JSON.stringify({
      protocol: 'dsh.embed',
      version: '2.0',
      type: 'READY',
      channelId,
      requestId: 'frame-ready-0001',
      seq: 1,
      revision: 0,
      payload: { frameNonce: 'nonce-0123456789abcdef' },
      ...overrides,
    }),
  })
}

describe('EmbedHost', () => {
  afterEach(() => vi.restoreAllMocks())

  it('mounts, receives READY, and leaves no listeners after destroy', async () => {
    const windowRef = new FakeWindow()
    const { iframe, posted, frameWindow } = fakeIframe()
    const host = new EmbedHost({
      iframe, frameOrigin: FRAME_ORIGIN, mode: 'workspace',
      windowRef, requestIdFactory: () => crypto.randomUUID(),
    })
    const mounted = host.mount()
    expect(windowRef.listeners.size).toBe(1)
    const hello = JSON.parse(posted.mock.calls[0]?.[0] as string) as Record<string, unknown>
    expect(hello.type).toBe('HELLO')
    const event = readyMessage(String(hello.channelId))
    Object.defineProperty(event, 'source', { value: frameWindow })
    windowRef.dispatch(event)
    await expect(mounted).resolves.toMatchObject({ frameNonce: 'nonce-0123456789abcdef' })
    expect(host.lifecycle).toBe('ready')
    host.destroy()
    expect(windowRef.listeners.size).toBe(0)
    host.destroy()
    expect(windowRef.listeners.size).toBe(0)
  })

  it('repeats mount/destroy 20 times without leaking listeners', async () => {
    const windowRef = new FakeWindow()
    for (let index = 0; index < 20; index += 1) {
      const { iframe, posted, frameWindow } = fakeIframe()
      const host = new EmbedHost({ iframe, frameOrigin: FRAME_ORIGIN, mode: 'workspace', windowRef })
      const mounted = host.mount()
      const hello = JSON.parse(posted.mock.calls[0]?.[0] as string) as Record<string, unknown>
      const event = readyMessage(String(hello.channelId))
      Object.defineProperty(event, 'source', { value: frameWindow })
      windowRef.dispatch(event)
      await expect(mounted).resolves.toBeDefined()
      host.destroy()
      expect(windowRef.listeners.size).toBe(0)
    }
  })

  it('ignores a forged origin and does not resolve', async () => {
    const windowRef = new FakeWindow()
    const { iframe, frameWindow } = fakeIframe()
    const host = new EmbedHost({ iframe, frameOrigin: FRAME_ORIGIN, mode: 'workspace', windowRef, handshakeTimeoutMs: 30 })
    const mounted = host.mount()
    const event = readyMessage(host.channelId, {})
    Object.defineProperty(event, 'origin', { value: 'https://attacker.test' })
    Object.defineProperty(event, 'source', { value: frameWindow })
    windowRef.dispatch(event)
    await expect(mounted).rejects.toBeDefined()
    expect(windowRef.listeners.size).toBe(0)
  })

  it('ignores another window with the same child origin', async () => {
    const windowRef = new FakeWindow()
    const { iframe } = fakeIframe()
    const host = new EmbedHost({ iframe, frameOrigin: FRAME_ORIGIN, mode: 'workspace', windowRef, handshakeTimeoutMs: 30 })
    const mounted = host.mount()
    const event = readyMessage(host.channelId)
    Object.defineProperty(event, 'source', { value: { postMessage: vi.fn() } })
    windowRef.dispatch(event)
    await expect(mounted).rejects.toBeDefined()
  })

  it('rejects a stale channel, old protocol, and oversize payload', async () => {
    const windowRef = new FakeWindow()
    const { iframe, frameWindow } = fakeIframe()
    const host = new EmbedHost({ iframe, frameOrigin: FRAME_ORIGIN, mode: 'workspace', windowRef, handshakeTimeoutMs: 30 })
    const mounted = host.mount()
    for (const data of [
      readyMessage('other-channel-0001'),
      readyMessage(host.channelId, { version: '1.0' }),
      readyMessage(host.channelId, { payload: { frameNonce: 'x'.repeat(20000) } }),
    ]) {
      Object.defineProperty(data, 'source', { value: frameWindow })
      windowRef.dispatch(data)
    }
    await expect(mounted).rejects.toBeDefined()
    expect(windowRef.listeners.size).toBe(0)
  })
})
