/**
 * Self-contained embed shell for the `dsh.embed` 2.0 handshake.
 *
 * The shell carries no user data, loads no external resource, and performs no
 * API request. It answers exactly one validated HELLO with READY and a fresh
 * frame nonce. Later phases replace the status card with the real workspace
 * after a one-time grant is redeemed.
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
.dot { width: 28px; height: 28px; border: 3px solid #c8d3e4; border-top-color: #4d6bfe; border-radius: 50%;
  animation: spin 1s linear infinite; }
p { margin: 0; font-size: 14px; }
small { color: #748198; font-size: 12px; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
</style>
</head>
<body>
<main role="status" aria-live="polite">
  <div class="dot" aria-hidden="true"></div>
  <p id="status">${hint}</p>
  <small id="detail"></small>
</main>
<script nonce="${nonce}">
(() => {
  'use strict';
  const PROTOCOL = 'dsh.embed';
  const VERSION = '2.0';
  const PARENT_ORIGINS = ${parentOrigins};
  const MODE = ${JSON.stringify(mode)};
  const status = document.getElementById('status');
  const detail = document.getElementById('detail');
  let accepted = false;
  function reply(type, requestId, payload) {
    const envelope = {
      protocol: PROTOCOL,
      version: VERSION,
      type,
      channelId: channelId,
      requestId: crypto.randomUUID(),
      seq: replySeq++,
      revision: 0,
      payload
    };
    window.parent.postMessage(JSON.stringify(envelope), parentOrigin);
  }
  let channelId = '';
  let parentOrigin = '';
  let nonce = '';
  let replySeq = 1;
  let nativeFrame = null;
  function clickNewChat() {
    if (nativeFrame === null) return false;
    try {
      const doc = nativeFrame.contentDocument;
      if (doc === null) return false;
      const buttons = Array.from(doc.querySelectorAll('button'));
      const target = buttons.find((button) => {
        const label = button.getAttribute('aria-label') || '';
        return label.includes('新建会话') || label.includes('新会话') || (button.textContent || '').includes('新会话');
      });
      if (!target) return false;
      target.click();
      return true;
    } catch {
      return false;
    }
  }
  function openNativeAssistant() {
    nativeFrame = document.createElement('iframe');
    nativeFrame.title = 'DSH 原生助手';
    nativeFrame.src = '/';
    nativeFrame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff';
    document.body.replaceChildren(nativeFrame);
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      if (clickNewChat() || attempts > 60) window.clearInterval(timer);
    }, 200);
  }
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (!PARENT_ORIGINS.includes(event.origin)) return;
    if (typeof event.data !== 'string' || event.data.length > 16384) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return;
    if (message.protocol !== PROTOCOL || message.version !== VERSION) return;
    if (typeof message.channelId !== 'string' || message.channelId.length < 8) return;
    if (typeof message.requestId !== 'string' || message.requestId.length < 8) return;
    if (message.type === 'HELLO') {
      if (message.seq !== 1 || message.revision !== 0) return;
      const payload = message.payload;
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return;
      if (payload.mode !== MODE) return;
      if (accepted) return;
      accepted = true;
      channelId = message.channelId;
      parentOrigin = event.origin;
      nonce = crypto.randomUUID();
      reply('READY', message.requestId, { frameNonce: nonce });
      status.textContent = '已连接，等待授权';
      detail.textContent = '未登录的空壳不会加载任何资料。';
      return;
    }
    if (message.type !== 'AUTH' || !accepted) return;
    if (message.channelId !== channelId || message.seq !== 2) return;
    const payload = message.payload;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return;
    if (payload.frameNonce !== nonce) return;
    if (typeof payload.code !== 'string' || payload.code.length < 32 || payload.code.length > 512) return;
    const code = payload.code;
    status.textContent = '正在校验授权';
    fetch('/api/embed/v1/redeem', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, channelId, frameNonce: nonce, parentOrigin })
    }).then((response) => response.json().then((body) => ({ response, body }))).then(({ response, body }) => {
      if (!response.ok) {
        const errorCode = body && body.error && typeof body.error.code === 'string' ? body.error.code : 'REDEEM_FAILED';
        reply('ERROR', message.requestId, { replyTo: message.requestId, code: errorCode, retryable: response.status === 410 || response.status === 503 });
        status.textContent = '授权失败';
        detail.textContent = errorCode;
        return;
      }
      reply('AUTH_OK', message.requestId, {});
      status.textContent = '授权成功，正在加载工作台';
      detail.textContent = '';
      if (MODE === 'assistant') {
        openNativeAssistant();
      } else {
        window.setTimeout(() => { window.location.replace('/'); }, 120);
      }
    }).catch(() => {
      reply('ERROR', message.requestId, { replyTo: message.requestId, code: 'REDEEM_UNAVAILABLE', retryable: true });
      status.textContent = '授权服务不可用';
    });
  });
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
