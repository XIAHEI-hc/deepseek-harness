/**
 * Public gateway for the DSH multi-user platform.
 *
 * The gateway is the only public entry point. It authenticates every request
 * against the platform identity service, resolves the session user's private
 * runtime through the runtime manager, and proxies HTTP/SSE/WebSocket traffic
 * to that runtime only, attaching a fresh short-lived Ed25519 version 2
 * assertion. It also owns the platform surfaces that must never be proxied:
 * the login page, `/health`, `/auth/*`, and `/api/runtime/*`.
 *
 * Browser-supplied identity facts never select a route: the target always comes
 * from the validated session's user and the runtime manager's record of it.
 *
 * @module @deepseek-ai/dsh-platform-services/gateway
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { ensureGatewayKeyPair, type PlatformConfig } from '../config.ts'
import { renderEmbedShell, type EmbedShellMode } from '../embed/page.ts'
import type { EmbedRuntime } from '../embed/runtime.ts'
import { findPlatformUserStateBySubject } from '../identity/lookup.ts'
import type {
  IdentityService,
  IntegrationService,
  PlatformHttpRequest,
  RuntimeEnsureResult,
  RuntimeManager,
  RuntimeStatusView,
  SessionLookup,
  ValidatedSession,
} from '../contracts.ts'
import { INTEGRATION_API_PREFIX } from '../integration/service.ts'
import { SPACE_API_PREFIX, SPACE_INTERNAL_PREFIX, SpaceHttp } from '../space/http.ts'
import type { SpaceRuntimeCapability } from '../space/capability.ts'
import { parseCookieHeader } from './cookies.ts'
import { hashUserId, noopGatewayLogger, type GatewayLogger } from './log.ts'
import {
  PAGE_SECURITY_HEADERS,
  normalizeReturnTo,
  renderLoginPage,
  renderStatusPage,
  resolvePageLanguage,
  type StatusPageOptions,
} from './pages.ts'
import { proxyHttpRequest, type ProxyFacts } from './proxy.ts'
import {
  BodyTooLargeError,
  headerValue,
  readRequestBody,
  sendApiError,
  sendHtml,
  sendIdentityResult,
  sendJson,
} from './responses.ts'
import { createAssertionSigner, type AssertionSigner } from './signer.ts'
import { proxyWebSocketUpgrade, refuseUpgrade } from './websocket.ts'

/** Deployment health path. */
const HEALTH_PATH = '/health'
/** Deployment readiness path. */
const READY_PATH = '/ready'
/** Platform runtime status API prefix. */
const RUNTIME_API_PREFIX = '/api/runtime/'
/** Runtime status API returning the caller's own runtime state. */
const RUNTIME_ME_PATH = '/api/runtime/me'
/** Runtime wake API. */
const RUNTIME_WAKE_PATH = '/api/runtime/wake'
/** Runtime retry API. */
const RUNTIME_RETRY_PATH = '/api/runtime/retry'
/** Internal service surface; never reachable from the public listener. */
const INTERNAL_PREFIX = '/internal'
/** Identity surface handled by the identity service. */
const AUTH_PREFIX = '/auth'
/** Identity endpoint the native client uses to decide whether to show login. */
const AUTH_ME_PATH = '/auth/me'
/** Runtime-capability fusion surface; bearer token instead of a browser session. */
const INTEGRATION_RUNTIME_PREFIX = `${INTEGRATION_API_PREFIX}/runtime`
/** Embed shell path for the complete workspace layout. */
const EMBED_WORKSPACE_PATH = '/embed/workspace'
/** Embed shell path for the right-hand assistant layout. */
const EMBED_ASSISTANT_PATH = '/embed/assistant'
/** Private grant/revoke control prefix; must never be publicly proxied. */
const EMBED_CONTROL_PREFIX = '/embed-control'
/** Same-origin one-time code redemption. */
const EMBED_REDEEM_PATH = '/api/embed/v1/redeem'
/** Bound embed-session status. */
const EMBED_STATUS_PATH = '/api/embed/v1/status'
/** Opaque thread references minted by the trusted inner page. */
const EMBED_REFS_PATH = '/api/embed/v1/refs'
/** Server-side resolution of opaque thread and context references. */
const EMBED_RESOLVE_PATH = '/api/embed/v1/resolve'
/** SSE connection that closes when the bound grant is revoked. */
const EMBED_EVENTS_PATH = '/api/embed/v1/events'

/** Dependencies composed into the gateway. */
export interface GatewayDeps {
  /** Platform identity service. */
  readonly identity: IdentityService
  /** Per-user runtime lifecycle owner. */
  readonly runtime: RuntimeManager
  /** Optional system-fusion API; absent when fusion is disabled. */
  readonly integration?: IntegrationService | undefined
  /** Asset-space router; always present so the prefix never reaches a user runtime. */
  readonly space?: SpaceHttp | undefined
  /** Verifier for runtime capability tokens on the internal space surface. */
  readonly spaceCapability?: SpaceRuntimeCapability | undefined
  /** Grant/session store shared with the private control listener. */
  readonly embed?: EmbedRuntime | undefined
  /**
   * Injected signer; tests and embedded deployments may supply one instead of
   * the key pair named by the gateway configuration.
   */
  readonly signer?: AssertionSigner | undefined
  /** Stable-code log sink; the default discards every event. */
  readonly log?: GatewayLogger | undefined
}

/** Running public gateway handle. */
export interface GatewayHandle {
  /** The HTTP server; not listening until {@link GatewayHandle.listen}. */
  readonly server: Server
  /**
   * Bind the configured host and port.
   * @returns the actual bound host and port (the OS-chosen port when 0 was configured).
   */
  listen(): Promise<{ host: string; port: number }>
  /** Stop the listener and destroy every connection it owns. */
  close(): Promise<void>
  /** Assertion signer this gateway issues identity assertions with. */
  readonly signer: AssertionSigner
}

/**
 * Report whether a request is an API request that must receive JSON errors
 * instead of the login redirect.
 * @param request - incoming request.
 * @param pathname - request pathname.
 * @returns true for `/api/` paths and JSON-accepting requests.
 */
function wantsJson(request: IncomingMessage, pathname: string): boolean {
  if (pathname === '/api' || pathname.startsWith('/api/')) return true
  const accept = headerValue(request.headers, 'accept')
  return accept !== undefined && accept.includes('application/json')
}

/**
 * Report whether a method reads state.
 * @param method - upper-case request method.
 * @returns true for GET and HEAD.
 */
function isReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD'
}

/**
 * Project a runtime status into the only fields a browser may see.
 * @param status - runtime status or ensure result.
 * @returns the four public fields, never the private target.
 */
function publicRuntimeStatus(status: RuntimeStatusView): {
  state: RuntimeStatusView['state']
  generation: number
  retryable: boolean
  errorCode: string | null
} {
  return {
    state: status.state,
    generation: status.generation,
    retryable: status.retryable,
    errorCode: status.errorCode,
  }
}

/**
 * Compare a browser `Origin` header with the deployment's public origin.
 * @param origin - raw header value, or undefined when absent.
 * @param publicOrigin - deployment origin.
 * @returns true only for an exact same-origin value.
 */
function isSameOrigin(origin: string | undefined, publicOrigin: URL): boolean {
  if (origin === undefined || origin === '' || origin === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch (error) {
    // An unparsable Origin names no origin this deployment serves.
    void error
    return false
  }
  return parsed.origin === publicOrigin.origin
}

/** Resolved per-gateway facts routing needs. */
interface GatewayRuntimeFacts {
  readonly publicOrigin: URL
  readonly publicAuthority: string
  readonly publicProtocol: 'http:' | 'https:'
  readonly loginPath: string
  readonly sessionCookieName: string
  readonly csrfCookieName: string
  readonly maxBodyBytes: number
  readonly wsRevalidateSeconds: number
}

/**
 * Build the gateway handle from resolved configuration and composed services.
 * @param config - resolved platform configuration.
 * @param deps - identity service, runtime manager, and optional signer/logger.
 * @returns the handle, not yet listening.
 * @throws {PlatformConfigError} when the signing key is missing or unusable and
 * no signer was injected.
 */
export async function createGateway(config: PlatformConfig, deps: GatewayDeps): Promise<GatewayHandle> {
  const log = deps.log ?? noopGatewayLogger
  const signer = deps.signer ?? createAssertionSigner({
    ...ensureGatewayKeyPair(config.gateway),
    issuer: config.gateway.issuer,
    audience: config.gateway.audience,
    keyId: config.gateway.keyId,
    assertionTtlSeconds: config.gateway.assertionTtlSeconds,
  })
  const publicOrigin = new URL(config.gateway.publicOrigin)
  const facts: GatewayRuntimeFacts = {
    publicOrigin,
    publicAuthority: config.runtime.publicAuthority === '' ? publicOrigin.host : config.runtime.publicAuthority,
    publicProtocol: publicOrigin.protocol === 'https:' ? 'https:' : 'http:',
    loginPath: config.gateway.loginPath,
    sessionCookieName: config.identity.sessionCookieName,
    csrfCookieName: config.identity.csrfCookieName,
    maxBodyBytes: config.gateway.maxBodyBytes,
    wsRevalidateSeconds: config.gateway.wsRevalidateSeconds,
  }
  const sockets = new Set<Duplex>()

  const track = (socket: Duplex): void => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
    })
  }

  /** Parse the cookies one request presented. */
  const requestCookies = (request: IncomingMessage): Readonly<Record<string, string>> =>
    parseCookieHeader(headerValue(request.headers, 'cookie'))

  /**
   * Resolve the platform session one request presented.
   * @param request - incoming request.
   * @returns the session lookup result.
   */
  const authenticate = async (request: IncomingMessage): Promise<SessionLookup> => {
    const cookies = requestCookies(request)
    const platform = await deps.identity.authenticate(cookies[facts.sessionCookieName])
    if (platform.ok || deps.embed === undefined) return platform
    const embed = deps.embed.resolve(cookies[config.embed.sessionCookieName])
    if (embed === undefined) return platform
    const state = findPlatformUserStateBySubject(config.identity, embed.subject)
    if (state === undefined) return { ok: false, code: 'session-invalid' }
    return {
      ok: true,
      session: {
        user: state.user,
        sessionId: `embed:${embed.embedSessionRef}`,
        permissionVersion: state.permissionVersion,
        expiresAt: embed.expiresAt,
        absoluteExpiresAt: embed.expiresAt,
      },
    }
  }

  /** Render the login page for one request. */
  const sendLoginPage = (request: IncomingMessage, response: ServerResponse, url: URL): void => {
    const language = resolvePageLanguage(headerValue(request.headers, 'accept-language'))
    sendHtml(response, 200, renderLoginPage({
      language,
      returnTo: normalizeReturnTo(url.searchParams.get('return_to'), config.gateway.publicOrigin),
      errorCode: url.searchParams.get('error') ?? undefined,
    }))
  }

  /** Render and send a status page for a non-READY runtime. */
  const sendStatusPage = (request: IncomingMessage, response: ServerResponse, status: RuntimeStatusView, httpStatus = 200): void => {
    const options: StatusPageOptions = {
      language: resolvePageLanguage(headerValue(request.headers, 'accept-language')),
      status,
    }
    sendHtml(response, httpStatus, renderStatusPage(options))
  }

  /**
   * Answer one `/api/runtime/*` request; the caller has already matched the path.
   * @returns a promise settling after the response is written.
   */
  const handleRuntimeApi = async (request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> => {
    const method = (request.method ?? 'GET').toUpperCase()
    const cookies = requestCookies(request)
    let lookup: SessionLookup
    try {
      lookup = await authenticate(request)
    } catch (error) {
      void error
      log({ code: 'identity-unavailable' })
      sendApiError(response, 502, 'identity-unavailable')
      return
    }
    if (!lookup.ok) {
      sendApiError(response, 401, lookup.code)
      return
    }
    const session = lookup.session
    if (pathname === RUNTIME_ME_PATH) {
      if (method !== 'GET') {
        sendApiError(response, 405, 'method-not-allowed')
        return
      }
      try {
        const status = await deps.runtime.status(session.user.id)
        sendJson(response, 200, publicRuntimeStatus(status))
      } catch (error) {
        void error
        log({ code: 'runtime-unavailable', userIdHash: hashUserId(session.user.id) })
        sendApiError(response, 502, 'runtime-unavailable')
      }
      return
    }
    if (method !== 'POST') {
      sendApiError(response, 405, 'method-not-allowed')
      return
    }
    const csrfHeader = headerValue(request.headers, 'x-csrf-token')
    const csrfCookie = cookies[facts.csrfCookieName]
    if (!deps.identity.verifyCsrf(session, csrfHeader, csrfCookie)) {
      log({ code: 'csrf-invalid', userIdHash: hashUserId(session.user.id) })
      sendApiError(response, 403, 'csrf-invalid')
      return
    }
    deps.runtime.touch(session.user.id)
    let ensured: RuntimeEnsureResult
    try {
      ensured = pathname === RUNTIME_WAKE_PATH
        ? await deps.runtime.ensure(session.user.id)
        : await deps.runtime.retry(session.user.id)
    } catch (error) {
      void error
      log({ code: 'runtime-unavailable', userIdHash: hashUserId(session.user.id) })
      sendApiError(response, 502, 'runtime-unavailable')
      return
    }
    sendJson(response, 200, publicRuntimeStatus(ensured))
  }

  /**
   * Forward one request to the platform identity service.
   * @param request - incoming request.
   * @param response - browser response.
   * @param url - parsed request URL.
   */
  const handleIdentity = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    let body: string | undefined
    try {
      body = await readRequestBody(request, facts.maxBodyBytes)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendApiError(response, 413, 'body-too-large')
        return
      }
      throw error
    }
    const cookies = requestCookies(request)
    const logoutPath = url.pathname === '/auth/logout' || url.pathname === '/auth/logout-all'
    let logoutUserId: string | undefined
    if (logoutPath) {
      try {
        const lookup = await authenticate(request)
        if (lookup.ok) logoutUserId = lookup.session.user.id
      } catch (error) {
        void error
      }
    }
    const identityRequest: PlatformHttpRequest = {
      method: request.method ?? 'GET',
      url,
      headers: request.headers,
      cookies,
      body,
      clientAddress: request.socket.remoteAddress ?? undefined,
    }
    let result
    try {
      result = await deps.identity.handle(identityRequest)
    } catch (error) {
      void error
      log({ code: 'identity-unavailable' })
      sendApiError(response, 502, 'identity-unavailable')
      return
    }
    if (result === undefined) {
      sendApiError(response, 404, 'not-found')
      return
    }
    if (logoutPath && logoutUserId !== undefined && result.status === 200) {
      try {
        await deps.runtime.stop(logoutUserId)
      } catch (error) {
        void error
        log({ code: 'runtime-stop-failed', userIdHash: hashUserId(logoutUserId) })
      }
    }
    sendIdentityResult(response, result)
  }

  /**
   * Answer one `/api/integration/*` request.
   *
   * The gateway authenticates and enforces CSRF/origin before the fusion
   * service sees a request. The service then performs every object-ownership
   * check; the route never falls through to the native runtime proxy.
   * @param request - incoming request.
   * @param response - browser response.
   * @param url - parsed request URL.
   */
  const handleIntegration = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const method = (request.method ?? 'GET').toUpperCase()
    let lookup: SessionLookup
    try {
      lookup = await authenticate(request)
    } catch (error) {
      void error
      log({ code: 'identity-unavailable' })
      sendApiError(response, 502, 'identity-unavailable')
      return
    }
    if (!lookup.ok) {
      sendApiError(response, 401, lookup.code)
      return
    }
    if (deps.integration === undefined) {
      sendApiError(response, 404, 'not-found')
      return
    }
    const cookies = requestCookies(request)
    if (!isReadMethod(method)) {
      const csrfHeader = headerValue(request.headers, 'x-csrf-token')
      if (!deps.identity.verifyCsrf(lookup.session, csrfHeader, cookies[facts.csrfCookieName])) {
        log({ code: 'csrf-invalid', userIdHash: hashUserId(lookup.session.user.id) })
        sendApiError(response, 403, 'csrf-invalid')
        return
      }
      const origin = headerValue(request.headers, 'origin')
      if (origin !== undefined && !isSameOrigin(origin, facts.publicOrigin)) {
        log({ code: 'integration-origin-refused', userIdHash: hashUserId(lookup.session.user.id) })
        sendApiError(response, 403, 'origin-invalid')
        return
      }
    }
    let body: string | undefined
    if (!isReadMethod(method)) {
      try {
        body = await readRequestBody(request, facts.maxBodyBytes)
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendApiError(response, 413, 'body-too-large')
          return
        }
        throw error
      }
    }
    const integrationRequest: PlatformHttpRequest = {
      method,
      url,
      headers: request.headers,
      cookies,
      ...(body === undefined ? {} : { body }),
      ...(request.socket.remoteAddress === undefined ? {} : { clientAddress: request.socket.remoteAddress }),
    }
    let result
    try {
      result = await deps.integration.handle(integrationRequest, lookup.session)
    } catch (error) {
      void error
      log({ code: 'integration-unavailable', userIdHash: hashUserId(lookup.session.user.id) })
      sendApiError(response, 502, 'integration-unavailable')
      return
    }
    if (result === undefined) {
      sendApiError(response, 404, 'not-found')
      return
    }
    sendIdentityResult(response, result)
  }

  /**
   * Answer one runtime-capability fusion request.
   *
   * The per-user DSH runtime presents a short-lived bearer token minted by the
   * platform; no browser session or CSRF token is involved. The route rewrites
   * the runtime prefix to the normal fusion path and still never enters the
   * native runtime proxy.
   * @param request - incoming request.
   * @param response - browser response.
   * @param url - parsed request URL.
   */
  const handleIntegrationRuntime = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    if (deps.integration === undefined) {
      sendApiError(response, 404, 'not-found')
      return
    }
    const authorization = headerValue(request.headers, 'authorization')
    const token = authorization !== undefined && authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    const session = deps.integration.authenticateRuntimeToken(token === '' ? undefined : token)
    if (session === undefined) {
      sendApiError(response, 401, 'session-invalid')
      return
    }
    const method = (request.method ?? 'GET').toUpperCase()
    let body: string | undefined
    if (!isReadMethod(method)) {
      try {
        body = await readRequestBody(request, facts.maxBodyBytes)
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendApiError(response, 413, 'body-too-large')
          return
        }
        throw error
      }
    }
    const relative = url.pathname.slice(INTEGRATION_RUNTIME_PREFIX.length)
    const innerUrl = new URL(`${INTEGRATION_API_PREFIX}${relative === '' ? '' : relative}${url.search}`, url.origin)
    const integrationRequest: PlatformHttpRequest = {
      method,
      url: innerUrl,
      headers: request.headers,
      cookies: {},
      ...(body === undefined ? {} : { body }),
      ...(request.socket.remoteAddress === undefined ? {} : { clientAddress: request.socket.remoteAddress }),
    }
    let result
    try {
      result = await deps.integration.handle(integrationRequest, session)
    } catch (error) {
      void error
      log({ code: 'integration-runtime-unavailable', userIdHash: hashUserId(session.user.id) })
      sendApiError(response, 502, 'integration-unavailable')
      return
    }
    if (result === undefined) {
      sendApiError(response, 404, 'not-found')
      return
    }
    sendIdentityResult(response, result)
  }

  /**
   * Answer one `/api/space/v1` request.
   *
   * The asset-space prefix is intercepted before the runtime proxy even when the
   * feature is disabled, so a turn-off cannot fall through to a user runtime.
   * The router receives the raw request stream for uploads; JSON and download
   * surfaces are bounded by the router itself.
   * @param request - incoming request.
   * @param response - browser response.
   * @param url - parsed request URL.
   */
  const handleSpace = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const method = (request.method ?? 'GET').toUpperCase()
    let lookup: SessionLookup
    try {
      lookup = await authenticate(request)
    } catch (error) {
      void error
      log({ code: 'identity-unavailable' })
      sendApiError(response, 502, 'identity-unavailable')
      return
    }
    if (!lookup.ok) {
      sendApiError(response, 401, lookup.code)
      return
    }
    if (!isReadMethod(method)) {
      const cookies = requestCookies(request)
      const csrfHeader = headerValue(request.headers, 'x-csrf-token')
      if (!deps.identity.verifyCsrf(lookup.session, csrfHeader, cookies[facts.csrfCookieName])) {
        log({ code: 'csrf-invalid', userIdHash: hashUserId(lookup.session.user.id) })
        sendApiError(response, 403, 'csrf-invalid')
        return
      }
      const origin = headerValue(request.headers, 'origin')
      if (origin !== undefined && !isSameOrigin(origin, facts.publicOrigin)) {
        log({ code: 'space-origin-refused', userIdHash: hashUserId(lookup.session.user.id) })
        sendApiError(response, 403, 'origin-invalid')
        return
      }
    }
    if (deps.space === undefined) {
      sendApiError(response, 503, 'space-disabled')
      return
    }
    await deps.space.handle(request, response, url, lookup.session)
  }

  /**
   * Answer one `/api/space/internal/*` request from a per-user runtime.
   *
   * No browser cookie or CSRF token participates; the runtime presents a
   * short-lived capability token, and the owner id comes from its verified
   * claims rather than the request body.
   * @param request - incoming request.
   * @param response - browser response.
   * @param url - parsed request URL.
   */
  const handleSpaceInternal = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    if (deps.space === undefined || deps.spaceCapability === undefined) {
      sendApiError(response, 503, 'space-disabled')
      return
    }
    const authorization = headerValue(request.headers, 'authorization')
    const token = authorization !== undefined && authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
    const claims = deps.spaceCapability.verify(token)
    if (claims === undefined) {
      sendApiError(response, 401, 'session-invalid')
      return
    }
    let live = deps.identity.isSessionActive(`runtime:${claims.userId}`, claims.userId, claims.permissionVersion)
      || (deps.embed !== undefined && deps.embed.hasLiveSessionFor(claims.subject))
    if (!live && config.embed.enabled) {
      // Embedded deployments sign the user in through the parent app, and that
      // embed session lives only in platform memory. A READY runtime is the
      // durable signal that this user still expects work to run; logout stops it.
      live = (await deps.runtime.status(claims.userId)).state === 'READY'
    }
    if (!live) {
      sendApiError(response, 401, 'session-invalid')
      return
    }
    await deps.space.handleInternal(request, response, url, claims.userId)
  }

  /**
   * Route one unauthenticated or authenticated non-platform request.
   * @param request - incoming request.
   * @param response - browser response.
   * @param url - parsed request URL.
   */
  const handleProxiedRoute = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const apiRequest = wantsJson(request, url.pathname)
    let lookup: SessionLookup
    try {
      lookup = await authenticate(request)
    } catch (error) {
      void error
      log({ code: 'identity-unavailable' })
      sendApiError(response, 502, 'identity-unavailable')
      return
    }
    if (!lookup.ok) {
      if (apiRequest) {
        sendApiError(response, 401, lookup.code)
        return
      }
      const relative = normalizeReturnTo(`${url.pathname}${url.search}`, config.gateway.publicOrigin) ?? '/'
      response.writeHead(302, {
        location: `${facts.loginPath}?return_to=${encodeURIComponent(relative)}`,
        'cache-control': 'no-store',
      })
      response.end()
      return
    }
    const session: ValidatedSession = lookup.session
    deps.runtime.touch(session.user.id)
    let ensured: RuntimeEnsureResult
    try {
      ensured = await deps.runtime.ensure(session.user.id)
    } catch (error) {
      void error
      log({ code: 'runtime-unavailable', userIdHash: hashUserId(session.user.id) })
      if (apiRequest) {
        sendApiError(response, 502, 'runtime-unavailable')
      } else {
        sendStatusPage(request, response, {
          state: 'FAILED',
          generation: 0,
          retryable: true,
          errorCode: 'RUNTIME_UNAVAILABLE',
        }, 502)
      }
      return
    }
    if (ensured.state !== 'READY' || ensured.target === undefined) {
      if (apiRequest) {
        sendApiError(response, 503, 'runtime-not-ready', {
          state: ensured.state,
          generation: ensured.generation,
          retryable: ensured.retryable,
          errorCode: ensured.errorCode,
        })
      } else {
        sendStatusPage(request, response, ensured)
      }
      return
    }
    const proxyFacts: ProxyFacts = {
      target: ensured.target,
      publicAuthority: facts.publicAuthority,
      publicProtocol: facts.publicProtocol,
      assertion: signer.sign({
        subject: session.user.id,
        sessionId: session.sessionId,
        permissionVersion: session.permissionVersion,
        generation: ensured.target.generation,
      }),
    }
    proxyHttpRequest(request, response, proxyFacts)
  }

  /** Send JSON and an optional embed cookie without leaking grant material. */
  const sendEmbedJson = (
    response: ServerResponse,
    status: number,
    value: unknown,
    cookie?: string | undefined,
  ): void => {
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }
    if (cookie !== undefined) headers['set-cookie'] = cookie
    response.writeHead(status, headers)
    response.end(JSON.stringify(value))
  }

  const embedCookie = (token: string, maxAgeSeconds: number): string => {
    return `${config.embed.sessionCookieName}=${token}; HttpOnly; Path=/; Max-Age=${String(maxAgeSeconds)}; SameSite=Lax${config.identity.cookieSecure ? '; Secure' : ''}`
  }

  const clearEmbedCookie = (): string => {
    return `${config.embed.sessionCookieName}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${config.identity.cookieSecure ? '; Secure' : ''}`
  }

  const embedRecovery = (): Readonly<Record<string, string>> => ({
    action: 'open_top_level',
    url: `${config.gateway.publicOrigin}/login?return_to=${encodeURIComponent(EMBED_WORKSPACE_PATH)}`,
  })

  const handleEmbedRedeem = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (deps.embed === undefined || !config.embed.enabled) {
      sendApiError(response, 404, 'not-found')
      return
    }
    if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
      sendApiError(response, 405, 'method-not-allowed')
      return
    }
    if (!isSameOrigin(headerValue(request.headers, 'origin'), facts.publicOrigin)) {
      sendApiError(response, 403, 'origin-rejected')
      return
    }
    let body: unknown
    try {
      const raw = await readRequestBody(request, config.gateway.maxBodyBytes)
      body = raw === undefined ? undefined : JSON.parse(raw)
    } catch {
      sendEmbedJson(response, 413, { error: { code: 'BODY_REJECTED' } })
      return
    }
    if (typeof body !== 'object' || body === null) {
      sendEmbedJson(response, 422, { error: { code: 'REDEEM_REQUEST_INVALID' }, recovery: embedRecovery() })
      return
    }
    const record = body as Record<string, unknown>
    if (typeof record.code !== 'string' || typeof record.channelId !== 'string'
      || typeof record.frameNonce !== 'string' || typeof record.parentOrigin !== 'string') {
      sendEmbedJson(response, 422, { error: { code: 'REDEEM_REQUEST_INVALID' }, recovery: embedRecovery() })
      return
    }
    const result = deps.embed.redeem(record.code, {
      instanceId: config.embed.instanceId,
      audience: config.gateway.audience,
      parentOrigin: record.parentOrigin,
      channelId: record.channelId,
      frameNonce: record.frameNonce,
    })
    if (!result.ok) {
      const status = result.code === 'CODE_EXPIRED' ? 410 : result.code === 'CODE_CONSUMED' ? 409 : 403
      sendEmbedJson(response, status, {
        error: { code: result.code, retryable: result.code === 'CODE_EXPIRED' },
        recovery: embedRecovery(),
      })
      return
    }
    sendEmbedJson(response, 200, {
      embedSessionRef: result.session.embedSessionRef,
      expiresAt: result.session.expiresAt,
      mode: result.session.mode,
      contextRef: result.session.contextRef,
      recovery: embedRecovery(),
    }, embedCookie(result.session.token, Math.max(60, Math.floor((result.session.expiresAt - Date.now()) / 1000))))
  }

  const handleEmbedStatus = (request: IncomingMessage, response: ServerResponse): void => {
    if (deps.embed === undefined || !config.embed.enabled) {
      sendApiError(response, 404, 'not-found')
      return
    }
    if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
      sendApiError(response, 405, 'method-not-allowed')
      return
    }
    const cookies = parseCookieHeader(headerValue(request.headers, 'cookie'))
    const view = deps.embed.resolve(cookies[config.embed.sessionCookieName])
    if (view === undefined) {
      sendEmbedJson(response, 401, { error: { code: 'EMBED_SESSION_REQUIRED' }, recovery: embedRecovery() }, clearEmbedCookie())
      return
    }
    sendEmbedJson(response, 200, { ok: true, ...view })
  }

  /**
   * Parse an embed-session browser POST with its same-origin and cookie checks.
   * @param request - incoming request.
   * @param response - browser response; gets the failure directly.
   * @returns the raw cookie token and parsed record, or undefined after answering.
   */
  const readEmbedPost = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<{ readonly token: string | undefined; readonly record: Record<string, unknown> } | undefined> => {
    if (deps.embed === undefined || !config.embed.enabled) {
      sendApiError(response, 404, 'not-found')
      return undefined
    }
    if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
      sendApiError(response, 405, 'method-not-allowed')
      return undefined
    }
    if (!isSameOrigin(headerValue(request.headers, 'origin'), facts.publicOrigin)) {
      sendApiError(response, 403, 'origin-rejected')
      return undefined
    }
    const cookies = parseCookieHeader(headerValue(request.headers, 'cookie'))
    const token = cookies[config.embed.sessionCookieName]
    if (deps.embed.resolve(token) === undefined) {
      sendEmbedJson(response, 401, { error: { code: 'EMBED_SESSION_REQUIRED' } }, clearEmbedCookie())
      return undefined
    }
    let body: unknown
    try {
      const raw = await readRequestBody(request, config.gateway.maxBodyBytes)
      body = raw === undefined ? undefined : JSON.parse(raw)
    } catch {
      sendEmbedJson(response, 413, { error: { code: 'BODY_REJECTED' } })
      return undefined
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      sendEmbedJson(response, 422, { error: { code: 'REQUEST_INVALID' } })
      return undefined
    }
    return { token, record: body as Record<string, unknown> }
  }

  const handleEmbedRefs = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const parsed = await readEmbedPost(request, response)
    if (parsed === undefined) return
    const { token, record } = parsed
    if (record.kind !== 'thread' || typeof record.sessionId !== 'string'
      || record.sessionId.length < 1 || record.sessionId.length > 256) {
      sendEmbedJson(response, 422, { error: { code: 'REQUEST_INVALID' } })
      return
    }
    const ref = deps.embed?.mintThreadRef(token, record.sessionId)
    if (ref === undefined) {
      sendEmbedJson(response, 401, { error: { code: 'EMBED_SESSION_REQUIRED' } }, clearEmbedCookie())
      return
    }
    sendEmbedJson(response, 200, { ok: true, kind: 'thread', ref })
  }

  const handleEmbedResolve = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const parsed = await readEmbedPost(request, response)
    if (parsed === undefined) return
    const { token, record } = parsed
    if (typeof record.threadRef === 'string' && record.threadRef.length >= 1 && record.threadRef.length <= 256) {
      const sessionId = deps.embed?.resolveThreadRef(token, record.threadRef)
      if (sessionId === undefined) {
        sendEmbedJson(response, 404, { error: { code: 'REF_NOT_FOUND', retryable: false } })
        return
      }
      sendEmbedJson(response, 200, { ok: true, kind: 'thread', sessionId })
      return
    }
    if (typeof record.contextRef === 'string' && record.contextRef.length >= 1 && record.contextRef.length <= 512) {
      const view = deps.embed?.resolve(token)
      if (view === undefined) {
        sendEmbedJson(response, 401, { error: { code: 'EMBED_SESSION_REQUIRED' } }, clearEmbedCookie())
        return
      }
      if (view.contextRef !== record.contextRef) {
        sendEmbedJson(response, 404, { error: { code: 'REF_NOT_FOUND', retryable: false } })
        return
      }
      sendEmbedJson(response, 200, { ok: true, kind: 'context' })
      return
    }
    sendEmbedJson(response, 422, { error: { code: 'REQUEST_INVALID' } })
  }

  const handleEmbedEvents = (request: IncomingMessage, response: ServerResponse): void => {
    if (deps.embed === undefined || !config.embed.enabled) {
      sendApiError(response, 404, 'not-found')
      return
    }
    if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
      sendApiError(response, 405, 'method-not-allowed')
      return
    }
    const cookies = parseCookieHeader(headerValue(request.headers, 'cookie'))
    const token = cookies[config.embed.sessionCookieName]
    if (deps.embed.resolve(token) === undefined) {
      sendApiError(response, 401, 'EMBED_SESSION_REQUIRED')
      return
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.write('event: ready\ndata: {}\n\n')
    const timer = setInterval(() => {
      if (deps.embed?.resolve(token) === undefined) {
        response.write('event: revoked\ndata: {}\n\n')
        response.end()
        clearInterval(timer)
        return
      }
      response.write(': heartbeat\n\n')
    }, 1000)
    timer.unref()
    request.on('close', () => {
      clearInterval(timer)
    })
  }

  /**
   * Dispatch one HTTP request.
   * @param request - incoming request.
   * @param response - browser response.
   */
  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', facts.publicOrigin)
    const pathname = url.pathname
    const method = (request.method ?? 'GET').toUpperCase()
    if (pathname === EMBED_CONTROL_PREFIX || pathname.startsWith(`${EMBED_CONTROL_PREFIX}/`)) {
      // The private control listener is a separate socket; never proxy this public path.
      sendApiError(response, 404, 'not-found')
      return
    }
    if (pathname === EMBED_REDEEM_PATH) {
      await handleEmbedRedeem(request, response)
      return
    }
    if (pathname === EMBED_STATUS_PATH) {
      handleEmbedStatus(request, response)
      return
    }
    if (pathname === EMBED_REFS_PATH) {
      await handleEmbedRefs(request, response)
      return
    }
    if (pathname === EMBED_RESOLVE_PATH) {
      await handleEmbedResolve(request, response)
      return
    }
    if (pathname === EMBED_EVENTS_PATH) {
      handleEmbedEvents(request, response)
      return
    }
    if (pathname === HEALTH_PATH || pathname === READY_PATH) {
      if (!isReadMethod(method)) {
        sendApiError(response, 405, 'method-not-allowed')
        return
      }
      if (pathname === HEALTH_PATH) {
        sendJson(response, 200, { ok: true, mode: deps.identity.mode, runtimeKind: config.runtime.kind })
      } else {
        sendJson(response, 200, { ok: true })
      }
      return
    }
    if (pathname === EMBED_WORKSPACE_PATH || pathname === EMBED_ASSISTANT_PATH) {
      if (!config.embed.enabled) {
        sendApiError(response, 404, 'not-found')
        return
      }
      if (!isReadMethod(method)) {
        sendApiError(response, 405, 'method-not-allowed')
        return
      }
      const mode: EmbedShellMode = pathname === EMBED_ASSISTANT_PATH ? 'assistant' : 'workspace'
      const shell = renderEmbedShell(config.embed, mode)
      response.writeHead(200, {
        ...PAGE_SECURITY_HEADERS,
        'content-security-policy': shell.contentSecurityPolicy,
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      response.end(shell.html)
      return
    }
    if (pathname === facts.loginPath) {
      if (!isReadMethod(method)) {
        sendApiError(response, 405, 'method-not-allowed')
        return
      }
      sendLoginPage(request, response, url)
      return
    }
    if (pathname === INTERNAL_PREFIX || pathname.startsWith(`${INTERNAL_PREFIX}/`)) {
      // Internal service routes stay in-process; the public listener never forwards them.
      sendApiError(response, 404, 'not-found')
      return
    }
    if (pathname === AUTH_ME_PATH && method === 'GET') {
      const lookup = await authenticate(request)
      if (lookup.ok && lookup.session.sessionId.startsWith('embed:')) {
        sendJson(response, 200, {
          user: {
            id: lookup.session.user.id,
            subject: lookup.session.user.subject,
            uid: lookup.session.user.uid,
            displayName: lookup.session.user.displayName,
            email: lookup.session.user.email,
          },
          sessionExpiresAt: new Date(lookup.session.absoluteExpiresAt).toISOString(),
        })
        return
      }
    }
    if (pathname === AUTH_PREFIX || pathname.startsWith(`${AUTH_PREFIX}/`)) {
      await handleIdentity(request, response, url)
      return
    }
    if (pathname === RUNTIME_ME_PATH || pathname === RUNTIME_WAKE_PATH || pathname === RUNTIME_RETRY_PATH) {
      await handleRuntimeApi(request, response, pathname)
      return
    }
    if (pathname.startsWith(RUNTIME_API_PREFIX)) {
      sendApiError(response, 404, 'not-found')
      return
    }
    if (pathname === INTEGRATION_RUNTIME_PREFIX || pathname.startsWith(`${INTEGRATION_RUNTIME_PREFIX}/`)) {
      await handleIntegrationRuntime(request, response, url)
      return
    }
    if (pathname === INTEGRATION_API_PREFIX || pathname.startsWith(`${INTEGRATION_API_PREFIX}/`)) {
      await handleIntegration(request, response, url)
      return
    }
    if (pathname === SPACE_INTERNAL_PREFIX || pathname.startsWith(`${SPACE_INTERNAL_PREFIX}/`)) {
      await handleSpaceInternal(request, response, url)
      return
    }
    if (pathname === SPACE_API_PREFIX || pathname.startsWith(`${SPACE_API_PREFIX}/`)) {
      await handleSpace(request, response, url)
      return
    }
    await handleProxiedRoute(request, response, url)
  }

  /**
   * Admit and forward one WebSocket upgrade.
   * @param request - upgrade request.
   * @param socket - client transport.
   * @param head - bytes the client already sent.
   */
  const handleUpgrade = async (request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    let lookup: SessionLookup
    try {
      lookup = await authenticate(request)
    } catch (error) {
      void error
      log({ code: 'identity-unavailable' })
      refuseUpgrade(socket, 502)
      return
    }
    if (!lookup.ok) {
      log({ code: 'ws-refused-session' })
      refuseUpgrade(socket, 401)
      return
    }
    const origin = headerValue(request.headers, 'origin')
    if (!isSameOrigin(origin, facts.publicOrigin)) {
      log({ code: 'ws-refused-origin', userIdHash: hashUserId(lookup.session.user.id) })
      refuseUpgrade(socket, 401)
      return
    }
    const session = lookup.session
    deps.runtime.touch(session.user.id)
    let ensured: RuntimeEnsureResult
    try {
      ensured = await deps.runtime.ensure(session.user.id)
    } catch (error) {
      void error
      log({ code: 'runtime-unavailable', userIdHash: hashUserId(session.user.id) })
      refuseUpgrade(socket, 502)
      return
    }
    if (ensured.state !== 'READY' || ensured.target === undefined) {
      log({ code: 'runtime-not-ready', userIdHash: hashUserId(session.user.id) })
      refuseUpgrade(socket, 503)
      return
    }
    const proxyFacts: ProxyFacts = {
      target: ensured.target,
      publicAuthority: facts.publicAuthority,
      publicProtocol: facts.publicProtocol,
      assertion: signer.sign({
        subject: session.user.id,
        sessionId: session.sessionId,
        permissionVersion: session.permissionVersion,
        generation: ensured.target.generation,
      }),
    }
    const sessionToken = requestCookies(request)[facts.sessionCookieName]
    proxyWebSocketUpgrade({
      request,
      clientSocket: socket,
      clientHead: head,
      session,
      sessionToken: sessionToken ?? '',
      identity: deps.identity,
      runtime: deps.runtime,
      facts: proxyFacts,
      revalidateSeconds: facts.wsRevalidateSeconds,
      log,
      track,
      untrack: (tracked) => {
        sockets.delete(tracked)
      },
    })
  }

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      void error
      log({ code: 'request-failed' })
      if (response.headersSent) {
        response.destroy()
        return
      }
      sendApiError(response, 500, 'internal-error')
    })
  })
  server.on('connection', (socket) => {
    track(socket)
  })
  server.on('upgrade', (request, socket, head) => {
    void handleUpgrade(request, socket, head).catch((error: unknown) => {
      void error
      log({ code: 'upgrade-failed' })
      socket.destroy()
    })
  })

  const listen = (): Promise<{ host: string; port: number }> => new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error)
    }
    server.once('error', onError)
    server.listen(config.gateway.listenPort, config.gateway.listenHost, () => {
      server.off('error', onError)
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('gateway: listener bound without a TCP address'))
        return
      }
      const bound = address as AddressInfo
      resolve({ host: bound.address, port: bound.port })
    })
  })

  const close = async (): Promise<void> => {
    const closed = new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
    server.closeAllConnections()
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    await closed
  }

  return { server, listen, close, signer }
}
