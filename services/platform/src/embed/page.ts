/**
 * Self-contained embed shell for the `dsh.embed` 2.0 handshake.
 *
 * The shell carries no user data, loads no external resource, and performs no
 * API request. It answers exactly one validated HELLO with READY and a fresh
 * frame nonce. After the one-time grant is redeemed it either enters the native
 * workspace directly or hosts the native assistant in a same-origin inner
 * iframe. The inner iframe receives navigation only through a channel token it
 * never exposes to the outer parent; the outer parent's opaque references are
 * resolved server-side before the inner page sees a Session id.
 *
 * @module @deepseek-ai/dsh-platform-services/embed/page
 */

import type { EmbedConfig } from './config.ts'

/** One rendered shell response. */
export interface EmbedShellDocument {
  readonly html: string
  /** Content-Security-Policy value, including the exact `frame-ancestors` list. */
  readonly contentSecurityPolicy: string
}

/** Supported shell modes. */
export type EmbedShellMode = 'workspace' | 'assistant'

/**
 * Render the empty handshake shell.
 * @param config - validated embed configuration.
 * @param mode - workspace or assistant layout hint.
 * @returns a complete HTML document and its CSP.
 */
export function renderEmbedShell(config: EmbedConfig, mode: EmbedShellMode): EmbedShellDocument {
  if (!config.enabled) throw new Error('embed shell requested while disabled')
  const nonce = randomNonce()
  const parentOrigins = JSON.stringify(config.parentOrigins)
  const frameAncestors = config.parentOrigins.length === 0 ? "'none'" : config.parentOrigins.join(' ')
  const contentSecurityPolicy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "img-src 'none'",
    "connect-src 'self'",
    "frame-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ')
  const title = mode === 'assistant' ? 'DSH 助手' : 'DSH 工作台'
  const hint = mode === 'assistant' ? '正在连接分析助手' : '正在连接工作台'
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; display: grid; place-items: center; background: #f5f7fa; color: #253044;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif; }
main { display: grid; justify-items: center; gap: 10px; padding: 24px; text-align: center; }
main[hidden], #retry[hidden], #notice[hidden] { display: none; }
.dot { width: 28px; height: 28px; border: 3px solid #c8d3e4; border-top-color: #4d6bfe; border-radius: 50%;
  animation: spin 1s linear infinite; }
p { margin: 0; font-size: 14px; }
small { color: #748198; font-size: 12px; }
#retry { padding: 8px 16px; border: 1px solid #b8c3d6; border-radius: 8px; background: #ffffff; color: #253044;
  font: inherit; cursor: pointer; }
#notice { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); max-width: calc(100% - 32px);
  padding: 8px 12px; border-radius: 8px; background: #253044; color: #ffffff; font-size: 12px; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
</style>
</head>
<body>
<main role="status" aria-live="polite">
  <div class="dot" aria-hidden="true"></div>
  <p id="status">${hint}</p>
  <small id="detail"></small>
  <button id="retry" type="button" hidden>重试</button>
</main>
<div id="notice" role="status" aria-live="polite" hidden></div>
<script nonce="${nonce}">
(() => {
  'use strict';
  const PROTOCOL = 'dsh.embed';
  const VERSION = '2.0';
  const PARENT_ORIGINS = ${parentOrigins};
  const MODE = ${JSON.stringify(mode)};
  const MAX_MESSAGE_BYTES = ${JSON.stringify(config.maxMessageBytes)};
  const INNER_TIMEOUT_MS = ${JSON.stringify(config.innerReadyTimeoutMs)};
  const DEFAULT_ACTION_DELAY_MS = ${JSON.stringify(config.defaultActionDelayMs)};
  const status = document.getElementById('status');
  const detail = document.getElementById('detail');
  const main = typeof document.querySelector === 'function' ? document.querySelector('main') : null;
  const retry = document.getElementById('retry');
  const notice = document.getElementById('notice');
  const INNER_PROTOCOL = 'dsh.embed.inner';
  const INNER_VERSION = 1;
  const PARENT_TYPES = ['HELLO', 'AUTH', 'SET_CONTEXT', 'SET_MODE', 'OPEN_THREAD', 'NEW_CHAT',
    'ATTACH_RESOURCE', 'OPEN_LIBRARY', 'THEME_CHANGED', 'LOGOUT', 'ACK', 'ERROR'];
  const PAYLOAD_FIELDS = {
    HELLO: ['mode', 'theme', 'locale'], AUTH: ['code', 'frameNonce'],
    SET_CONTEXT: ['contextRef'], SET_MODE: ['mode'], OPEN_THREAD: ['threadRef'], NEW_CHAT: ['contextRef'],
    ATTACH_RESOURCE: ['resourceRef'], OPEN_LIBRARY: [], THEME_CHANGED: ['theme'], LOGOUT: [],
    ACK: ['replyTo'], ERROR: ['replyTo', 'code', 'retryable']
  };
  const ENVELOPE_FIELDS = ['protocol', 'version', 'type', 'channelId', 'requestId', 'seq', 'revision', 'payload'];
  let accepted = false;
  let authState = 'none';
  let channelId = '';
  let parentOrigin = '';
  let frameNonce = '';
  let replySeq = 1;
  let lastSeq = 0;
  let revision = 0;
  let noticeTimer = null;
  const seenRequests = new Set();
  let innerFrame = null;
  let innerChannel = '';
  let innerReady = false;
  let innerTimer = null;
  let innerGeneration = 0;
  let pendingNav = null;
  let navGeneration = 0;
  let explicitNavSeen = false;
  let defaultTimer = null;
  let defaultTriggered = false;
  const queuedAfterAuth = [];
  const navRequests = new Map();

  function isString(value, min, max) {
    return typeof value === 'string' && value.length >= min && value.length <= max;
  }
  function byteLength(value) {
    return typeof TextEncoder === 'function' ? new TextEncoder().encode(value).byteLength : value.length;
  }
  function randomHex(bytes) {
    const values = new Uint8Array(bytes);
    crypto.getRandomValues(values);
    let out = '';
    for (let i = 0; i < values.length; i += 1) out += values[i].toString(16).padStart(2, '0');
    return out;
  }
  function showNotice(text) {
    if (notice === null) return;
    notice.textContent = text;
    notice.hidden = false;
    if (noticeTimer !== null) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.hidden = true; notice.textContent = ''; noticeTimer = null; }, 5000);
  }
  function sendFrame(type, payload) {
    if (parentOrigin === '') return;
    const envelope = {
      protocol: PROTOCOL, version: VERSION, type: type,
      channelId: channelId, requestId: crypto.randomUUID(), seq: replySeq++, revision: revision, payload: payload
    };
    window.parent.postMessage(JSON.stringify(envelope), parentOrigin);
  }
  function sendError(replyTo, code, retryable) {
    sendFrame('ERROR', { replyTo: replyTo, code: code, retryable: retryable });
  }
  function parseFrame(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return null;
    const keys = Object.keys(message);
    for (const key of keys) if (!ENVELOPE_FIELDS.includes(key)) return null;
    if (message.protocol !== PROTOCOL || message.version !== VERSION) return null;
    if (typeof message.type !== 'string' || !PARENT_TYPES.includes(message.type)) return null;
    const fields = PAYLOAD_FIELDS[message.type];
    if (!isString(message.channelId, 1, 128) || !isString(message.requestId, 1, 128)) return null;
    if (!Number.isSafeInteger(message.seq) || message.seq < 1) return null;
    if (!Number.isSafeInteger(message.revision) || message.revision < 0) return null;
    const payload = message.payload;
    if (payload === undefined) {
      if (fields.length !== 0) return null;
    } else {
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
      for (const key of Object.keys(payload)) if (!fields.includes(key)) return null;
      for (const field of fields) if (!(field in payload)) return null;
      for (const field of fields) {
        if (message.type === 'ERROR' && field === 'retryable') continue;
        if (!isString(payload[field], 1, 512)) return null;
      }
      if (message.type === 'ERROR' && typeof payload.retryable !== 'boolean') return null;
    }
    return message;
  }
  function resolveRef(kind, ref) {
    const requestBody = kind === 'thread' ? { threadRef: ref } : { contextRef: ref };
    return fetch('/api/embed/v1/resolve', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(requestBody)
    }).then((response) => response.json().then(
      (body) => ({ ok: response.ok, body: body })
    ).catch(() => ({ ok: false, body: {} }))).catch(() => ({ ok: false, body: {} }));
  }
  function supersedePending() {
    if (pendingNav !== null && pendingNav.outerRequestId !== undefined) {
      sendError(pendingNav.outerRequestId, 'SUPERSEDED', true);
    }
    pendingNav = null;
  }
  function clearDefaultTimer() {
    if (defaultTimer !== null) { clearTimeout(defaultTimer); defaultTimer = null; }
  }
  function enqueueNavigation(outerRequestId, navType, ref) {
    explicitNavSeen = true;
    clearDefaultTimer();
    const generation = ++navGeneration;
    supersedePending();
    resolveRef(navType === 'open' ? 'thread' : 'context', ref).then((result) => {
      if (generation !== navGeneration) {
        sendError(outerRequestId, 'SUPERSEDED', true);
        return;
      }
      const body = result.body || {};
      const expectedKind = navType === 'open' ? 'thread' : 'context';
      if (!result.ok || body.ok !== true || body.kind !== expectedKind) {
        const errorCode = body.error && typeof body.error.code === 'string' ? body.error.code : 'REF_NOT_FOUND';
        sendError(outerRequestId, errorCode, false);
        showNotice('无法打开引用的会话或上下文');
        return;
      }
      const nav = { outerRequestId: outerRequestId, navType: navType, generation: generation };
      if (navType === 'open') nav.sessionId = body.sessionId;
      if (innerReady) dispatchNavigation(nav);
      else { pendingNav = nav; }
    });
  }
  function dispatchNavigation(nav) {
    if (innerFrame === null || innerFrame.contentWindow === null) return;
    if (!innerReady) { pendingNav = nav; return; }
    const requestId = crypto.randomUUID();
    if (nav.outerRequestId !== undefined) {
      navRequests.set(requestId, { outerRequestId: nav.outerRequestId, navType: nav.navType });
    }
    const command = nav.navType === 'open'
      ? { protocol: INNER_PROTOCOL, version: INNER_VERSION, channel: innerChannel, type: 'NAVIGATE',
        requestId: requestId, action: 'open', sessionId: nav.sessionId }
      : { protocol: INNER_PROTOCOL, version: INNER_VERSION, channel: innerChannel, type: 'NAVIGATE',
        requestId: requestId, action: 'new' };
    innerFrame.contentWindow.postMessage(JSON.stringify(command), window.location.origin);
  }
  function flushPendingNav() {
    if (pendingNav !== null && innerReady) {
      const nav = pendingNav;
      pendingNav = null;
      dispatchNavigation(nav);
    }
  }
  function scheduleDefault() {
    if (defaultTriggered || explicitNavSeen || defaultTimer !== null) return;
    defaultTimer = setTimeout(() => {
      defaultTimer = null;
      if (innerReady !== true || explicitNavSeen !== false || defaultTriggered !== false) return;
      defaultTriggered = true;
      dispatchNavigation({ outerRequestId: undefined, navType: 'new', generation: ++navGeneration });
    }, DEFAULT_ACTION_DELAY_MS);
  }
  function startInner() {
    if (MODE !== 'assistant') return;
    innerGeneration += 1;
    const generation = innerGeneration;
    innerReady = false;
    if (innerTimer !== null) { clearTimeout(innerTimer); innerTimer = null; }
    if (innerFrame !== null) { innerFrame.remove(); innerFrame = null; }
    innerChannel = randomHex(32);
    const frame = document.createElement('iframe');
    frame.title = 'DSH 助手';
    frame.src = '/' + window.location.search + '#dsh-embed-inner=' + innerChannel;
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:#f5f7fa;display:none';
    innerFrame = frame;
    document.body.appendChild(frame);
    if (main !== null) main.hidden = false;
    if (retry !== null) retry.hidden = true;
    status.textContent = '正在加载助手';
    detail.textContent = '';
    innerTimer = setTimeout(() => {
      if (generation !== innerGeneration || innerReady) return;
      innerTimer = null;
      status.textContent = '加载超时';
      detail.textContent = '助手页面未在限定时间内就绪。';
      if (main !== null) main.hidden = false;
      if (retry !== null) retry.hidden = false;
      showNotice('助手页面加载超时，可重试');
    }, INNER_TIMEOUT_MS);
  }
  function handleParentCommand(frame) {
    const type = frame.type;
    if (type === 'OPEN_THREAD') {
      enqueueNavigation(frame.requestId, 'open', frame.payload.threadRef);
      return;
    }
    if (type === 'NEW_CHAT') {
      enqueueNavigation(frame.requestId, 'new', frame.payload.contextRef);
      return;
    }
    if (type === 'SET_CONTEXT') {
      const requestId = frame.requestId;
      const ref = frame.payload.contextRef;
      resolveRef('context', ref).then((result) => {
        const body = result.body || {};
        if (result.ok && body.ok === true && body.kind === 'context') {
          sendFrame('CONTEXT_APPLIED', { contextRef: ref });
        } else {
          const errorCode = body.error && typeof body.error.code === 'string' ? body.error.code : 'REF_NOT_FOUND';
          sendError(requestId, errorCode, false);
        }
      });
      return;
    }
    if (type === 'SET_MODE' || type === 'THEME_CHANGED' || type === 'LOGOUT') {
      sendFrame('ACK', { replyTo: frame.requestId });
      return;
    }
    if (type === 'ATTACH_RESOURCE' || type === 'OPEN_LIBRARY') {
      sendError(frame.requestId, 'UNSUPPORTED', false);
      return;
    }
  }
  function handleParent(event) {
    if (event.source !== window.parent) return;
    if (!PARENT_ORIGINS.includes(event.origin)) return;
    if (typeof event.data !== 'string' || byteLength(event.data) > MAX_MESSAGE_BYTES) return;
    let raw;
    try { raw = JSON.parse(event.data); } catch (error) { return; }
    const frame = parseFrame(raw);
    if (frame === null) return;
    if (!accepted) {
      if (frame.type !== 'HELLO') return;
      if (frame.seq !== 1 || frame.revision !== 0) return;
      if (frame.payload.mode !== MODE) return;
      accepted = true;
      channelId = frame.channelId;
      parentOrigin = event.origin;
      frameNonce = crypto.randomUUID();
      lastSeq = 1;
      revision = 0;
      seenRequests.add(frame.requestId);
      sendFrame('READY', { frameNonce: frameNonce });
      status.textContent = '已连接，等待授权';
      detail.textContent = '未登录的空壳不会加载任何资料。';
      return;
    }
    if (event.origin !== parentOrigin || frame.channelId !== channelId) return;
    if (seenRequests.has(frame.requestId)) return;
    if (frame.seq !== lastSeq + 1 || frame.revision < revision) return;
    // The transport guard consumes every in-order frame, including one whose
    // business validation fails; otherwise one rejected frame would leave a
    // sequence gap that blocks every later command.
    lastSeq = frame.seq;
    revision = frame.revision;
    seenRequests.add(frame.requestId);
    if (authState === 'none' || authState === 'failed') {
      if (frame.type === 'ACK') return;
      if (frame.type !== 'AUTH') return;
      if (frame.payload.frameNonce !== frameNonce
        || frame.payload.code.length < 32 || frame.payload.code.length > 512) {
        sendError(frame.requestId, 'AUTH_INVALID', false);
        return;
      }
      authState = 'pending';
      status.textContent = '正在校验授权';
      detail.textContent = '';
      const authRequestId = frame.requestId;
      const code = frame.payload.code;
      fetch('/api/embed/v1/redeem', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: code, channelId: channelId, frameNonce: frameNonce, parentOrigin: parentOrigin })
      }).then((response) => response.json().then(
        (body) => ({ response: response, body: body })
      )).then(({ response, body }) => {
        if (!response.ok) {
          const errorCode = body && body.error && typeof body.error.code === 'string' ? body.error.code : 'REDEEM_FAILED';
          authState = 'failed';
          queuedAfterAuth.length = 0;
          sendError(authRequestId, errorCode, response.status === 410 || response.status === 503);
          status.textContent = '授权失败';
          detail.textContent = errorCode;
          return;
        }
        authState = 'ok';
        sendFrame('AUTH_OK', {});
        status.textContent = MODE === 'assistant' ? '授权成功，正在加载助手' : '授权成功，正在加载工作台';
        detail.textContent = '';
        if (MODE === 'assistant') {
          startInner();
          const queued = queuedAfterAuth.slice();
          queuedAfterAuth.length = 0;
          for (const queuedFrame of queued) handleParentCommand(queuedFrame);
        } else {
          // Preserve the embed posture and any settings deep link across the
          // authenticated navigation; the application reads the marker before
          // its first frame render.
          setTimeout(() => { window.location.replace('/' + window.location.search + '#dsh-embed-workspace'); }, 120);
        }
      }).catch(() => {
        authState = 'failed';
        queuedAfterAuth.length = 0;
        sendError(authRequestId, 'REDEEM_UNAVAILABLE', true);
        status.textContent = '授权服务不可用';
        detail.textContent = '';
      });
      return;
    }
    if (authState === 'pending') {
      if (frame.type !== 'ACK' && frame.type !== 'AUTH') {
        if (frame.type === 'OPEN_THREAD' || frame.type === 'NEW_CHAT') {
          explicitNavSeen = true;
          clearDefaultTimer();
        }
        queuedAfterAuth.push(frame);
      }
      return;
    }
    if (authState !== 'ok') return;
    handleParentCommand(frame);
  }
  function handleInner(event) {
    if (innerFrame === null || event.source !== innerFrame.contentWindow) return;
    if (event.origin !== window.location.origin) return;
    if (typeof event.data !== 'string' || event.data.length > MAX_MESSAGE_BYTES) return;
    let message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return;
    if (message.protocol !== INNER_PROTOCOL || message.version !== INNER_VERSION) return;
    if (message.channel !== innerChannel) return;
    if (message.type === 'INNER_READY') {
      if (innerReady) return;
      innerReady = true;
      if (innerTimer !== null) { clearTimeout(innerTimer); innerTimer = null; }
      if (main !== null) main.hidden = true;
      if (retry !== null) retry.hidden = true;
      if (innerFrame !== null) innerFrame.style.display = 'block';
      flushPendingNav();
      scheduleDefault();
      return;
    }
    if (message.type === 'THREAD_CHANGED') {
      if (authState === 'ok' && isString(message.threadRef, 8, 256)) {
        sendFrame('THREAD_CHANGED', { threadRef: message.threadRef });
      }
      return;
    }
    if (message.type === 'NAV_RESULT' && isString(message.requestId, 1, 128)) {
      const pending = navRequests.get(message.requestId);
      if (pending === undefined) return;
      navRequests.delete(message.requestId);
      const ok = message.ok === true;
      const code = typeof message.code === 'string' && message.code.length > 0 ? message.code : 'NAVIGATION_FAILED';
      if (pending.outerRequestId !== undefined) {
        if (ok) sendFrame('ACK', { replyTo: pending.outerRequestId });
        else sendError(pending.outerRequestId, code, false);
      } else if (!ok) {
        showNotice('无法开始在指定上下文中对话');
      }
    }
  }
  window.addEventListener('message', (event) => {
    if (event.source === window.parent) {
      handleParent(event);
    } else if (innerFrame !== null && event.source === innerFrame.contentWindow) {
      handleInner(event);
    }
  });
  if (retry !== null) {
    retry.addEventListener('click', () => {
      if (authState !== 'ok' || MODE !== 'assistant') return;
      startInner();
    });
  }
})();
</script>
</body>
</html>`
  return { html: body, contentSecurityPolicy }
}

function randomNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}
