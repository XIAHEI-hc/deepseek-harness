/**
 * Private control listener for PixLab-issued embed grants.
 *
 * This listener is separate from the public gateway and must bind a private
 * address. Every request carries a shared service secret; codes are returned
 * only over this private channel and are never logged. The public gateway
 * answers 404 for `/embed-control/*`.
 *
 * @module @deepseek-ai/dsh-platform-services/embed/control
 */

import { createServer, type IncomingMessage, type Server } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import type { EmbedConfig } from './config.ts'
import type { EmbedGrantRequest, EmbedRuntime } from './runtime.ts'

/** Control server handle. */
export interface EmbedControlHandle {
  /** Not listening until {@link listen}. */
  readonly server: Server
  /**
   * Bind the configured private host and port.
   * @returns the actual bound host and port.
   */
  listen(): Promise<{ host: string; port: number }>
  /** Stop the listener. */
  close(): Promise<void>
}

/** Optional audit sink; receives no codes, cookies, or raw request bodies. */
export type EmbedControlAudit = (event: {
  readonly action: 'embed.grant.issue' | 'embed.grant.revoke'
  readonly outcome: 'success' | 'denied' | 'error'
  readonly subject?: string | undefined
  readonly sessionRef?: string | undefined
  readonly reason?: string | undefined
}) => void

const MAX_CONTROL_BODY_BYTES = 64 * 1024

/**
 * Create the private control listener.
 * @param config - validated embed configuration.
 * @param runtime - shared grant/session store.
 * @param options - audience and audit sink.
 * @returns the control handle, not yet listening.
 */
export function createEmbedControl(
  config: EmbedConfig,
  runtime: EmbedRuntime,
  options: { readonly audience: string; readonly audit?: EmbedControlAudit | undefined },
): EmbedControlHandle {
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'CONTROL_FAILED' } }))
    })
  })

  async function handle(request: IncomingMessage, response: ResponseLike): Promise<void> {
    const url = new URL(request.url ?? '/', `http://${config.controlHost}:${String(config.controlPort)}`)
    const method = (request.method ?? 'GET').toUpperCase()
    if (url.pathname === '/health' && method === 'GET') {
      send(response, 200, { ok: true })
      return
    }
    if (!url.pathname.startsWith('/embed-control/v1/')) {
      send(response, 404, { error: { code: 'NOT_FOUND' } })
      return
    }
    if (!authorized(request, config.controlSecret)) {
      send(response, 401, { error: { code: 'CONTROL_UNAUTHORIZED' } })
      return
    }
    let body: unknown
    try {
      body = await readJson(request)
    } catch {
      send(response, 413, { error: { code: 'BODY_REJECTED' } })
      return
    }
    if (url.pathname === '/embed-control/v1/grants' && method === 'POST') {
      issue(body, response)
      return
    }
    if (url.pathname === '/embed-control/v1/revoke' && method === 'POST') {
      revoke(body, response)
      return
    }
    send(response, 404, { error: { code: 'NOT_FOUND' } })
  }

  function issue(body: unknown, response: ResponseLike): void {
    const request = parseGrantRequest(body, config, options.audience)
    if (request === undefined) {
      options.audit?.({ action: 'embed.grant.issue', outcome: 'denied' })
      send(response, 422, { error: { code: 'GRANT_REQUEST_INVALID' } })
      return
    }
    const grant = runtime.issue(request)
    options.audit?.({
      action: 'embed.grant.issue', outcome: 'success',
      subject: request.subject, sessionRef: request.sessionRef,
    })
    send(response, 200, {
      code: grant.code,
      grantRef: grant.grantRef,
      expiresAt: grant.expiresAt,
      contextRef: grant.contextRef,
      revision: grant.revision,
    })
  }

  function revoke(body: unknown, response: ResponseLike): void {
    if (typeof body !== 'object' || body === null) {
      send(response, 422, { error: { code: 'REVOKE_REQUEST_INVALID' } })
      return
    }
    const record = body as Record<string, unknown>
    const sessionRef = typeof record.sessionRef === 'string' ? record.sessionRef : undefined
    const subject = typeof record.subject === 'string' ? record.subject : undefined
    const reason = typeof record.reason === 'string' ? record.reason.slice(0, 200) : 'unspecified'
    if (sessionRef === undefined && subject === undefined) {
      send(response, 422, { error: { code: 'REVOKE_REQUEST_INVALID' } })
      return
    }
    const result = sessionRef !== undefined
      ? runtime.revokeBySessionRef(sessionRef, reason)
      : runtime.revokeBySubject(subject as string, reason)
    options.audit?.({
      action: 'embed.grant.revoke', outcome: 'success',
      subject, sessionRef, reason,
    })
    send(response, 200, { revoked: true, grants: result.grants, sessions: result.sessions })
  }

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.controlPort, config.controlHost, () => {
        const address = server.address()
        if (address === null || typeof address === 'string') {
          reject(new Error('embed control bound without an address'))
          return
        }
        resolve({ host: address.address, port: address.port })
      })
    }),
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
    }),
  }
}

interface ResponseLike {
  writeHead(status: number, headers: Record<string, string>): void
  end(body: string): void
  headersSent: boolean
}

function send(response: ResponseLike, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function authorized(request: IncomingMessage, secret: string): boolean {
  const header = request.headers.authorization
  if (typeof header !== 'string') return false
  const expected = Buffer.from(`Bearer ${secret}`, 'utf8')
  const actual = Buffer.from(header, 'utf8')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const declared = request.headers['content-length']
  if (typeof declared === 'string' && Number(declared) > MAX_CONTROL_BODY_BYTES) throw new Error('too large')
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    total += buffer.byteLength
    if (total > MAX_CONTROL_BODY_BYTES) throw new Error('too large')
    chunks.push(buffer)
  }
  if (total === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function parseGrantRequest(body: unknown, config: EmbedConfig, audience: string): EmbedGrantRequest | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const record = body as Record<string, unknown>
  const fields = [
    'issuer', 'subject', 'sessionRef', 'instanceId', 'audience', 'parentOrigin',
    'channelId', 'frameNonce', 'mode', 'contextRef',
  ] as const
  for (const field of fields) {
    if (typeof record[field] !== 'string' || (record[field] as string).length === 0 || (record[field] as string).length > 512) {
      return undefined
    }
  }
  if (record.issuer !== config.issuer) return undefined
  if (record.instanceId !== config.instanceId) return undefined
  if (record.audience !== audience) return undefined
  if (!config.parentOrigins.includes(record.parentOrigin as string)) return undefined
  if (record.mode !== 'workspace' && record.mode !== 'assistant') return undefined
  if (typeof record.permissionVersion !== 'number' || !Number.isInteger(record.permissionVersion)) return undefined
  return {
    issuer: record.issuer as string,
    subject: record.subject as string,
    sessionRef: record.sessionRef as string,
    permissionVersion: record.permissionVersion,
    instanceId: record.instanceId as string,
    audience: record.audience as string,
    parentOrigin: record.parentOrigin as string,
    channelId: record.channelId as string,
    frameNonce: record.frameNonce as string,
    mode: record.mode,
    contextRef: record.contextRef as string,
  }
}
