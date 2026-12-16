/** Controlled-host checks for the assistant embed shell's handshake, inner channel, and retry. */
import { describe, expect, it, vi } from 'vitest'
import { TextEncoder } from 'node:util'
import { runInNewContext } from 'node:vm'
import type { EmbedConfig } from '../src/embed/config.ts'
import { renderEmbedShell, type EmbedShellMode } from '../src/embed/page.ts'

const PARENT = 'http://127.0.0.1:5173'
const ORIGIN = 'http://127.0.0.1:8080'
const CHANNEL = 'channel-0001'

const config: EmbedConfig = {
  enabled: true,
  instanceId: 'dsh-a',
  issuer: 'dsh-issuer',
  parentOrigins: [PARENT],
  maxMessageBytes: 16 * 1024,
  handshakeTimeoutMs: 1000,
  innerReadyTimeoutMs: 1000,
  defaultActionDelayMs: 50,
  controlHost: '127.0.0.1',
  controlPort: 0,
  controlSecret: 's'.repeat(32),
  grantTtlMs: 5000,
  sessionTtlMs: 60_000,
  sessionCookieName: 'dsh_embed_session',
}

interface Frame {
  readonly type: string
  readonly seq: number
  readonly requestId: string
  readonly payload: Record<string, unknown>
}

interface FakeElement {
  textContent: string
  hidden: boolean
  style: Record<string, string>
  addEventListener(type: string, listener: () => void): void
  click(): void
}

function element(hidden = false): FakeElement & { click(): void } {
  const listeners = new Map<string, Set<() => void>>()
  return {
    textContent: '',
    hidden,
    style: {},
    addEventListener(type, listener) {
      let set = listeners.get(type)
      if (set === undefined) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    click() { for (const listener of listeners.get('click') ?? []) listener() },
  }
}

function extractScript(html: string): string {
  const match = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)
  if (match === null) throw new Error('embed shell has no inline script')
  return match[1] ?? ''
}

async function settle(rounds = 12): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

function harness(mode: EmbedShellMode = 'assistant') {
  const script = extractScript(renderEmbedShell(config, mode).html)
  const elements = {
    status: element(),
    detail: element(),
    retry: element(true),
    notice: element(true),
  }
  const main = element()
  const parent = { postMessage: vi.fn() }
  const frameMessages: { source: unknown; origin: string; data: string }[] = []
  const timers = new Map<number, { handler: () => void; delay: number }>()
  let nextTimer = 1
  let nextUuid = 1
  let randomCounter = 0
  const created: {
    src: string
    removed: boolean
    style: Record<string, string>
    contentWindow: { postMessage: ReturnType<typeof vi.fn> }
  }[] = []
  const requests: { url: string; body: unknown }[] = []
  const windowListeners = new Set<(event: unknown) => void>()

  const fakeWindow = {
    parent,
    location: { origin: ORIGIN, hash: '', search: '', replace: vi.fn() },
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (type === 'message') windowListeners.add(listener)
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      if (type === 'message') windowListeners.delete(listener)
    },
    setTimeout(handler: () => void, delay: number) {
      const id = nextTimer
      nextTimer += 1
      timers.set(id, { handler, delay })
      return id
    },
    clearTimeout(id: number) { timers.delete(id) },
  }

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    requests.push({ url, body })
    if (url === '/api/embed/v1/redeem') {
      return new Response(JSON.stringify({ embedSessionRef: 'embed-1', contextRef: 'context-ok' }), { status: 200 })
    }
    if (url === '/api/embed/v1/resolve') {
      if (body?.threadRef === 'thread-ok') {
        return new Response(JSON.stringify({ ok: true, kind: 'thread', sessionId: 'sess-1' }), { status: 200 })
      }
      if (body?.contextRef === 'context-ok') {
        return new Response(JSON.stringify({ ok: true, kind: 'context' }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { code: 'REF_NOT_FOUND', retryable: false } }), { status: 404 })
    }
    return new Response('{}', { status: 404 })
  }

  const context = {
    window: fakeWindow,
    document: {
      getElementById: (id: string) => id === 'status' ? elements.status
        : id === 'detail' ? elements.detail
          : id === 'retry' ? elements.retry
            : id === 'notice' ? elements.notice : null,
      querySelector: (selector: string) => selector === 'main' ? main : null,
      createElement: (tag: string) => {
        if (tag !== 'iframe') throw new Error(`unexpected element ${tag}`)
        const frame = {
          src: '',
          title: '',
          removed: false,
          style: {} as Record<string, string>,
          contentWindow: { postMessage: vi.fn() },
          remove() { frame.removed = true },
        }
        created.push(frame)
        return frame
      },
      body: { appendChild: () => {} },
    },
    fetch: fetchImpl,
    crypto: {
      randomUUID: () => `00000000-0000-4000-8000-${String(nextUuid++).padStart(12, '0')}`,
      getRandomValues: (values: Uint8Array) => {
        randomCounter += 1
        for (let index = 0; index < values.length; index += 1) values[index] = (index + randomCounter) % 256
        return values
      },
    },
    TextEncoder,
    setTimeout: (handler: () => void, delay: number) => fakeWindow.setTimeout(handler, delay),
    clearTimeout: (id: number) => { timers.delete(id) },
  }

  runInNewContext(script, context, { timeout: 1000 })

  let requestSeq = 0
  let requestSerial = 0
  function frame(type: string, seq: number, payload: Record<string, unknown>, requestId = `req-${String(++requestSerial).padStart(4, '0')}`): string {
    return JSON.stringify({
      protocol: 'dsh.embed', version: '2.0', type, channelId: CHANNEL,
      requestId, seq, revision: 0, payload,
    })
  }
  function deliver(source: unknown, origin: string, data: string): void {
    frameMessages.push({ source, origin, data })
    for (const listener of [...windowListeners]) listener({ source, origin, data })
  }
  function fromParent(type: string, seq: number, payload: Record<string, unknown>, requestId?: string): void {
    deliver(parent, PARENT, frame(type, seq, payload, requestId))
  }
  function parentFrames(): Frame[] {
    return parent.postMessage.mock.calls.map((call) => JSON.parse(call[0] as string) as Frame)
  }
  function frameById(requestId: string): Frame | undefined {
    return parentFrames().find(frameValue => frameValue.requestId === requestId)
  }
  function lastFrame(type: string): Frame {
    const matches = parentFrames().filter(candidate => candidate.type === type)
    const found = matches.at(-1)
    if (found === undefined) throw new Error(`missing parent frame ${type}`)
    return found
  }
  function channelOf(frameValue: { src: string }): string {
    const parsed = /dsh-embed-inner=([A-Za-z0-9_-]+)/.exec(frameValue.src)
    if (parsed?.[1] === undefined) throw new Error('inner frame has no channel')
    return parsed[1]
  }
  function innerMessage(frameValue: { contentWindow: unknown }, channel: string, message: Record<string, unknown>): void {
    deliver(frameValue.contentWindow, ORIGIN, JSON.stringify({
      protocol: 'dsh.embed.inner', version: 1, channel, ...message,
    }))
  }
  function runTimers(): void {
    for (const [id, timer] of [...timers]) {
      timers.delete(id)
      timer.handler()
    }
  }
  async function handshake(includeAck = true) {
    fromParent('HELLO', 1, { mode, theme: 'light', locale: 'zh-CN' })
    await settle()
    const ready = lastFrame('READY')
    const nonce = String(ready.payload.frameNonce)
    let seq = 2
    if (includeAck) {
      fromParent('ACK', seq++, { replyTo: ready.requestId })
    }
    fromParent('AUTH', seq, { code: 'a'.repeat(32), frameNonce: nonce })
    await settle()
    if (mode !== 'assistant') return {}
    const inner = created.at(-1)
    if (inner === undefined) return {}
    return { innerFrame: inner, channel: channelOf(inner) }
  }
  function requestCount(url: string): number {
    return requests.filter(request => request.url === url).length
  }
  return {
    elements, main, parent, created, requests, windowListeners, timers, window: fakeWindow,
    frame, fromParent, deliver, parentFrames, lastFrame, frameById, channelOf, innerMessage, runTimers, handshake,
    requestCount, nextSeq: () => ++requestSeq,
  }
}

describe('embed assistant shell', () => {
  it('preserves query parameters across the workspace auth redirect and inner iframe', async () => {
    const workspace = harness('workspace')
    workspace.window.location.search = '?settings=account&keep=1'
    await workspace.handshake()
    workspace.runTimers()
    await settle()
    expect(workspace.window.location.replace).toHaveBeenCalledWith('/?settings=account&keep=1#dsh-embed-workspace')

    const assistant = harness('assistant')
    assistant.window.location.search = '?settings=account'
    const { innerFrame } = await assistant.handshake()
    expect(innerFrame?.src).toContain('?settings=account#dsh-embed-inner=')
  })

  it('accepts the host ACK and sequence, opens one default personal chat with no button matching', async () => {
    const h = harness()
    const { innerFrame, channel } = await h.handshake()
    expect(innerFrame).toBeDefined()
    expect(h.parentFrames().map(entry => entry.type)).toEqual(['READY', 'AUTH_OK'])
    expect(innerFrame?.src).toContain('#dsh-embed-inner=')
    if (channel === undefined || innerFrame === undefined) return
    h.innerMessage(innerFrame, channel, { type: 'INNER_READY' })
    h.innerMessage(innerFrame, channel, { type: 'INNER_READY' })
    await settle()
    expect(h.main.hidden).toBe(true)
    h.runTimers()
    await settle()
    const commands = innerFrame.contentWindow.postMessage.mock.calls.map(call => JSON.parse(call[0] as string) as Record<string, unknown>)
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({ type: 'NAVIGATE', action: 'new' })
    expect(h.requestCount('/api/embed/v1/redeem')).toBe(1)
    // A second timer pass never repeats the default action.
    h.runTimers()
    await settle()
    expect(innerFrame.contentWindow.postMessage.mock.calls).toHaveLength(1)
  })

  it('queues OPEN_THREAD before inner readiness, rejects its duplicate, and reports ACK', async () => {
    const h = harness()
    h.fromParent('HELLO', 1, { mode: 'assistant', theme: 'light', locale: 'zh-CN' })
    await settle()
    const ready = h.lastFrame('READY')
    h.fromParent('ACK', 2, { replyTo: ready.requestId })
    h.fromParent('AUTH', 3, { code: 'a'.repeat(32), frameNonce: String(ready.payload.frameNonce) })
    const openFrame = h.frame('OPEN_THREAD', 4, { threadRef: 'thread-ok' }, 'req-open-0001')
    h.deliver(h.parent, PARENT, openFrame)
    h.deliver(h.parent, PARENT, openFrame)
    await settle()
    expect(h.parentFrames().some(entry => entry.type === 'AUTH_OK')).toBe(true)
    const inner = h.created.at(-1)
    if (inner === undefined) throw new Error('no inner frame')
    const channel = h.channelOf(inner)
    // The reference resolution ran once for the queued command, not for its duplicate.
    expect(h.requestCount('/api/embed/v1/resolve')).toBe(1)
    h.innerMessage(inner, channel, { type: 'INNER_READY' })
    await settle()
    const commands = inner.contentWindow.postMessage.mock.calls.map(call => JSON.parse(call[0] as string) as Record<string, unknown>)
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({ type: 'NAVIGATE', action: 'open', sessionId: 'sess-1' })
    const innerRequestId = String(commands[0]?.requestId)
    h.innerMessage(inner, channel, { type: 'NAV_RESULT', requestId: innerRequestId, ok: true })
    await settle()
    expect(h.parentFrames()).toContainEqual(expect.objectContaining({
      type: 'ACK',
      payload: expect.objectContaining({ replyTo: 'req-open-0001' }),
    }))
    expect(h.timers.size).toBe(0)
  })

  it('shows a visible error for an invalid NEW_CHAT and never implicitly creates a Session', async () => {
    const h = harness()
    const { innerFrame, channel } = await h.handshake()
    if (innerFrame === undefined || channel === undefined) throw new Error('no inner frame')
    h.innerMessage(innerFrame, channel, { type: 'INNER_READY' })
    await settle()
    h.fromParent('NEW_CHAT', 4, { contextRef: 'context-bad' }, 'req-new-bad')
    await settle()
    expect(h.parentFrames()).toContainEqual(expect.objectContaining({
      type: 'ERROR',
      payload: expect.objectContaining({ replyTo: 'req-new-bad', code: 'REF_NOT_FOUND' }),
    }))
    expect(innerFrame.contentWindow.postMessage.mock.calls).toHaveLength(0)
    h.runTimers()
    await settle()
    expect(innerFrame.contentWindow.postMessage.mock.calls).toHaveLength(0)
    h.fromParent('NEW_CHAT', 5, { contextRef: 'context-ok' }, 'req-new-ok')
    await settle()
    const commands = innerFrame.contentWindow.postMessage.mock.calls.map(call => JSON.parse(call[0] as string) as Record<string, unknown>)
    expect(commands).toEqual([expect.objectContaining({ type: 'NAVIGATE', action: 'new' })])
    const innerRequestId = String(commands[0]?.requestId)
    h.innerMessage(innerFrame, channel, { type: 'NAV_RESULT', requestId: innerRequestId, ok: false, code: 'WORKSPACE_UNAVAILABLE' })
    await settle()
    expect(h.parentFrames()).toContainEqual(expect.objectContaining({
      type: 'ERROR',
      payload: expect.objectContaining({ replyTo: 'req-new-ok', code: 'WORKSPACE_UNAVAILABLE' }),
    }))
  })

  it('accepts AUTH without the host ACK and ignores foreign origins and channels', async () => {
    const h = harness()
    h.fromParent('HELLO', 1, { mode: 'assistant', theme: 'light', locale: 'zh-CN' })
    await settle()
    const ready = h.lastFrame('READY')
    h.deliver(h.parent, 'http://evil.test', h.frame('AUTH', 2, { code: 'a'.repeat(32), frameNonce: String(ready.payload.frameNonce) }))
    h.fromParent('AUTH', 2, { code: 'a'.repeat(32), frameNonce: 'wrong-nonce' })
    await settle()
    expect(h.parentFrames().map(entry => entry.type)).toEqual(['READY', 'ERROR'])
    expect(h.lastFrame('ERROR').payload).toMatchObject({ code: 'AUTH_INVALID', retryable: false })
    h.fromParent('AUTH', 3, { code: 'a'.repeat(32), frameNonce: String(ready.payload.frameNonce) })
    await settle()
    expect(h.parentFrames().map(entry => entry.type)).toEqual(['READY', 'ERROR', 'AUTH_OK'])
  })

  it('times out a silent inner page and retries with one listener and one new iframe', async () => {
    const h = harness()
    const { innerFrame } = await h.handshake()
    expect(innerFrame).toBeDefined()
    expect(h.windowListeners.size).toBe(1)
    h.runTimers()
    await settle()
    expect(h.elements.status.textContent).toBe('加载超时')
    expect(h.elements.retry.hidden).toBe(false)
    h.elements.retry.click()
    expect(h.created).toHaveLength(2)
    expect(h.created[0]?.removed).toBe(true)
    expect(h.windowListeners.size).toBe(1)
    const next = h.created[1]
    if (next === undefined) throw new Error('retry created no frame')
    const channel = h.channelOf(next)
    expect(channel).not.toBe(h.channelOf(h.created[0]!))
    h.innerMessage(next, channel, { type: 'INNER_READY' })
    await settle()
    h.runTimers()
    await settle()
    expect(next.contentWindow.postMessage.mock.calls).toHaveLength(1)
    expect(h.created[0]?.contentWindow.postMessage.mock.calls).toHaveLength(0)
  })
})
