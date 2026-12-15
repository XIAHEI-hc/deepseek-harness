/**
 * Browser HTTP surface of the asset space.
 *
 * The gateway authenticates the platform session and checks CSRF and Origin
 * before this router sees a request. The router then parses only documented
 * fields: it rejects any body that tries to name an owner, a workspace path, or
 * a trusted event coordinate. A request for another owner's object is answered
 * exactly like a missing object.
 *
 * @module @deepseek-ai/dsh-platform-services/space/http
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import type { ValidatedSession } from '../contracts.ts'
import { SpaceError, isSpaceError } from './errors.ts'
import { newRequestId, type SpaceActor, type SpaceService } from './service.ts'
import type { AssetListFilter } from './store.ts'
import type { ProjectOutputsQuery } from './project-outputs.ts'
import type { AssetStatus, BindingScope, SpaceSource } from './types.ts'

/** URL prefix owned by the asset space. */
export const SPACE_API_PREFIX = '/api/space/v1'

/** Internal prefix used by the per-user runtime capability. */
export const SPACE_INTERNAL_PREFIX = '/api/space/internal'

/** Largest buffered JSON body the space router accepts. */
const MAX_JSON_BYTES = 1024 * 1024

/** Report whether a path belongs to the asset-space surface. */
export function isSpacePath(pathname: string): boolean {
  return pathname === SPACE_API_PREFIX || pathname.startsWith(`${SPACE_API_PREFIX}/`)
    || pathname === SPACE_INTERNAL_PREFIX || pathname.startsWith(`${SPACE_INTERNAL_PREFIX}/`)
}

/** Browser router of the asset space. */
export class SpaceHttp {
  private readonly service: SpaceService | undefined

  /**
   * @param service - ready service, or undefined when the feature is disabled.
   */
  constructor(service: SpaceService | undefined) {
    this.service = service
  }

  /**
   * Handle one `/api/space/v1` request.
   * @param request - authenticated request.
   * @param response - browser response.
   * @param url - parsed request URL.
   * @param session - validated platform session.
   * @returns a promise settling after the response is written.
   */
  async handle(request: IncomingMessage, response: ServerResponse, url: URL, session: ValidatedSession): Promise<void> {
    const requestId = requestIdOf(request)
    const method = (request.method ?? 'GET').toUpperCase()
    const segments = url.pathname.slice(SPACE_API_PREFIX.length).split('/').filter(segment => segment !== '')
    const actor: SpaceActor = { ownerId: session.user.id, sessionId: session.sessionId, requestId }
    try {
      if (this.service === undefined) {
        if (segments.length === 1 && segments[0] === 'capabilities' && method === 'GET') {
          sendJson(response, 200, {
            enabled: false,
            maxBytes: 0,
            quota: { usedBytes: 0, reservedBytes: 0, limitBytes: 0 },
            features: { folders: false, preview: false, trash: false, projects: false, outbox: false },
          }, requestId)
          return
        }
        throw new SpaceError('space-disabled', 503, 'The asset space is not enabled on this deployment.')
      }
      await this.route(method, segments, request, response, url, actor)
    } catch (error) {
      this.fail(response, error, requestId)
    }
  }

  /**
   * Handle one `/api/space/internal/*` request from a per-user runtime.
   *
   * The gateway has already verified the runtime capability; the owner comes
   * from its claims, so no body field may select another user's resources.
   * @param request - runtime request.
   * @param response - runtime response.
   * @param url - parsed request URL.
   * @param ownerId - user id from the verified capability.
   * @returns a promise settling after the response is written.
   */
  async handleInternal(request: IncomingMessage, response: ServerResponse, url: URL, ownerId: string): Promise<void> {
    const requestId = requestIdOf(request)
    const method = (request.method ?? 'GET').toUpperCase()
    const segments = url.pathname.slice(SPACE_INTERNAL_PREFIX.length).split('/').filter(segment => segment !== '')
    const actor: SpaceActor = { ownerId, sessionId: `runtime:${ownerId}`, requestId }
    try {
      if (this.service === undefined) throw new SpaceError('space-disabled', 503, 'The asset space is not enabled on this deployment.')
      const [head, id, tail] = segments
      if (head === 'sessions' && id !== undefined && tail === 'deleted' && segments.length === 3) {
        expectMethod(method, ['POST'])
        sendJson(response, 200, { marked: this.service.markSessionDeletedInternal(ownerId, id) }, actor.requestId)
        return
      }
      if (head === 'sessions' && id !== undefined && tail === 'inherit' && segments.length === 3) {
        expectMethod(method, ['POST'])
        const body = await readJson(request)
        rejectIdentityFields(body)
        const sourceSessionId = stringField(body, 'sourceSessionId')
        const endSeq = numberField(body, 'endSeq')
        if (sourceSessionId === undefined || endSeq === undefined) throw new SpaceError('invalid-request', 400, 'sourceSessionId and endSeq are required.')
        sendJson(response, 200, await this.service.inheritSessionResources(ownerId, id, sourceSessionId, endSeq), actor.requestId)
        return
      }
      if (head === 'sessions' && id !== undefined && tail === 'restored' && segments.length === 3) {
        expectMethod(method, ['POST'])
        sendJson(response, 200, { cleared: this.service.restoreSessionInternal(ownerId, id) }, actor.requestId)
        return
      }
      if (head === 'versions' && id !== undefined && tail === 'content' && segments.length === 3) {
        expectMethod(method, ['GET'])
        const version = await this.service.readVersionBytes(ownerId, id)
        response.writeHead(200, {
          'content-type': version.mime,
          'content-length': String(version.size),
          'x-content-sha256': version.sha256,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        response.end(Buffer.from(version.bytes))
        return
      }
      if (head === 'deliveries') {
        if (id === 'stage' && tail === undefined) {
          expectMethod(method, ['POST'])
          const sessionId = requiredQuery(url, 'sessionId')
          const seq = queryInteger(url, 'seq')
          const itemIndex = queryInteger(url, 'index')
          const name = requiredQuery(url, 'name')
          const mime = url.searchParams.get('mime') ?? 'application/octet-stream'
          const bytes = await readBodyBytes(request, this.service.config.maxAssetBytes)
          const source = url.searchParams.get('source') === 'chat' ? 'chat' as const : 'delivery' as const
          const staged = await this.service.stageDelivery({ ownerId, sessionId, seq, itemIndex, name, mime, bytes, source })
          sendJson(response, 201, staged, requestId)
          return
        }
        if (id === 'retry' && tail === undefined) {
          expectMethod(method, ['POST'])
          const sessionId = requiredQuery(url, 'sessionId')
          const seq = queryInteger(url, 'seq')
          const itemIndex = queryInteger(url, 'index')
          sendJson(response, 202, { requeued: this.service.retryDelivery(ownerId, sessionId, seq, itemIndex) }, requestId)
          return
        }
        if (id === undefined && tail === undefined) {
          expectMethod(method, ['GET'])
          const sessionId = requiredQuery(url, 'sessionId')
          const seq = queryInteger(url, 'seq')
          const itemIndex = queryInteger(url, 'index')
          const status = this.service.deliveryStatus(ownerId, sessionId, seq, itemIndex)
          if (status === undefined) throw new SpaceError('not-found', 404, 'The delivery does not exist.')
          sendJson(response, 200, status, requestId)
          return
        }
      }
      if (head === 'runs' && tail === undefined) {
        const body = await readJson(request)
        rejectIdentityFields(body)
        if (id === 'prepare') {
          expectMethod(method, ['POST'])
          const projectId = stringField(body, 'projectId')
          const inputs = this.service.prepareRunInternal(ownerId, {
            runId: requiredString(body, 'runId'),
            sessionId: requiredString(body, 'sessionId'),
            workspaceId: requiredString(body, 'workspaceId'),
            generation: requiredInteger(body, 'generation'),
            ...(projectId === undefined ? {} : { projectId }),
          })
          sendJson(response, 201, { items: inputs }, requestId)
          return
        }
        if (id === 'authorize') {
          expectMethod(method, ['POST'])
          const inputs = this.service.authorizeRunInternal(ownerId, requiredString(body, 'runId'), requiredInteger(body, 'generation'))
          sendJson(response, 200, { items: inputs }, requestId)
          return
        }
      }
      if (head === 'projects' && id !== undefined && tail === 'answers' && segments.length === 3) {
        expectMethod(method, ['POST'])
        const body = await readJson(request)
        rejectIdentityFields(body)
        const saved = await this.service.saveAnswerInternal(ownerId, {
          projectId: id,
          sessionId: requiredString(body, 'sessionId'),
          messageId: requiredString(body, 'messageId'),
          revision: requiredInteger(body, 'revision'),
          markdown: requiredString(body, 'markdown'),
          ...(stringField(body, 'title') === undefined ? {} : { title: stringField(body, 'title') }),
        })
        sendJson(response, 201, saved, requestId)
        return
      }
      if (head === 'projects' && id !== undefined && tail === 'assets' && segments.length === 3) {
        expectMethod(method, ['GET'])
        sendJson(response, 200, { items: this.service.projectBindingsInternal(ownerId, id) }, requestId)
        return
      }
      if (head === 'sessions' && id !== undefined && tail === 'assets' && segments.length === 3) {
        if (method === 'GET') {
          sendJson(response, 200, { items: this.service.sessionBindings(ownerId, id) }, requestId)
          return
        }
        expectMethod(method, ['POST'])
        const body = await readJson(request)
        rejectIdentityFields(body)
        const binding = this.service.bindSessionInternal(ownerId, id, requiredString(body, 'assetId'), requiredString(body, 'versionId'))
        sendJson(response, 201, binding, requestId)
        return
      }
      if (head === 'sessions' && id !== undefined && tail === 'revoke' && segments.length === 3) {
        expectMethod(method, ['POST'])
        const revoked = await this.service.revokeSessionAccess(actor, id)
        sendJson(response, 200, { revoked }, requestId)
        return
      }
      throw new SpaceError('not-found', 404, 'The internal route does not exist.')
    } catch (error) {
      this.fail(response, error, requestId)
    }
  }

  /**
   * Dispatch one request to its route.
   * @param method - upper-case method.
   * @param segments - path segments after the prefix.
   * @param request - incoming request.
   * @param response - browser response.
   * @param url - parsed URL carrying the query.
   * @param actor - authenticated actor.
   * @param session - validated platform session.
   */
  private async route(method: string, segments: string[], request: IncomingMessage, response: ServerResponse, url: URL, actor: SpaceActor): Promise<void> {
    const service = this.service
    if (service === undefined) throw new SpaceError('space-disabled', 503, 'The asset space is not enabled on this deployment.')
    const [head, id, tail] = segments
    if (head === 'capabilities' && id === undefined) {
      expectMethod(method, ['GET'])
      sendJson(response, 200, service.capabilities(actor.ownerId), actor.requestId)
      return
    }
    if (head === 'folders') {
      if (id === undefined) {
        if (method === 'GET') {
          sendJson(response, 200, { items: service.folders(actor.ownerId) }, actor.requestId)
          return
        }
        expectMethod(method, ['POST'])
        const body = await readJson(request)
        rejectIdentityFields(body)
        const folder = service.createFolder(actor, { parentId: stringField(body, 'parentId') ?? '', name: stringField(body, 'name') ?? '' })
        sendJson(response, 201, folder, actor.requestId)
        return
      }
      if (tail === undefined) {
        if (method === 'PATCH') {
          const body = await readJson(request)
          rejectIdentityFields(body)
          const folder = service.updateFolder(actor, id, { name: optionalString(body, 'name'), parentId: optionalString(body, 'parentId') }, ifMatch(request))
          sendJson(response, 200, folder, actor.requestId)
          return
        }
        if (method === 'DELETE') {
          service.deleteFolder(actor, id, ifMatch(request))
          response.writeHead(204, { 'cache-control': 'no-store' })
          response.end()
          return
        }
        throw new SpaceError('not-found', 404, 'The route does not exist.')
      }
    }
    if (head === 'assets') {
      if (id === undefined) {
        expectMethod(method, ['GET'])
        sendJson(response, 200, service.assets(actor.ownerId, parseFilter(url), parseLimit(url), url.searchParams.get('cursor') ?? undefined), actor.requestId)
        return
      }
      if (tail === 'origins') {
        expectMethod(method, ['GET'])
        sendJson(response, 200, { items: service.origins(actor.ownerId, id) }, actor.requestId)
        return
      }
      if (tail === undefined) {
        if (method === 'GET') {
          sendJson(response, 200, service.asset(actor.ownerId, id), actor.requestId)
          return
        }
        if (method === 'PATCH') {
          const body = await readJson(request)
          rejectIdentityFields(body)
          const view = service.updateAsset(actor, id, {
            name: optionalString(body, 'name'),
            folderId: optionalString(body, 'folderId'),
            favorite: optionalBoolean(body, 'favorite'),
            revision: ifMatch(request),
          })
          sendJson(response, 200, view, actor.requestId)
          return
        }
        if (method === 'DELETE') {
          const detach = url.searchParams.get('detach') === '1' || url.searchParams.get('detach') === 'true'
          const impactRevision = url.searchParams.get('impactRevision')
          const revoked = service.trashAsset(actor, id, {
            detach,
            ...(impactRevision === null ? {} : { impactRevision: Number(impactRevision) }),
          })
          sendJson(response, 200, { assetId: id, status: 'trashed', revokedBindings: revoked }, actor.requestId)
          return
        }
        throw new SpaceError('not-found', 404, 'The route does not exist.')
      }
      if (tail === 'versions' && segments.length === 3) {
        expectMethod(method, ['GET'])
        sendJson(response, 200, { items: service.versions(actor.ownerId, id) }, actor.requestId)
        return
      }
      if (tail === 'impact' && segments.length === 3) {
        expectMethod(method, ['GET'])
        sendJson(response, 200, service.impact(actor.ownerId, id), actor.requestId)
        return
      }
      if (tail === 'restore' && segments.length === 3) {
        expectMethod(method, ['POST'])
        sendJson(response, 200, service.restoreAsset(actor, id), actor.requestId)
        return
      }
    }
    if (head === 'deliveries') {
      const sessionId = requiredQuery(url, 'sessionId')
      const seq = queryInteger(url, 'seq')
      const itemIndex = queryInteger(url, 'index')
      if (id === undefined) {
        expectMethod(method, ['GET'])
        const status = service.deliveryStatus(actor.ownerId, sessionId, seq, itemIndex)
        if (status === undefined) throw new SpaceError('not-found', 404, 'The delivery does not exist.')
        sendJson(response, 200, status, actor.requestId)
        return
      }
      if (id === 'retry' && tail === undefined) {
        expectMethod(method, ['POST'])
        const requeued = service.retryDelivery(actor.ownerId, sessionId, seq, itemIndex)
        sendJson(response, 202, { requeued }, actor.requestId)
        return
      }
    }
    if (head === 'uploads') {
      if (id === undefined) {
        expectMethod(method, ['POST'])
        const body = await readJson(request)
        rejectIdentityFields(body)
        const upload = service.createUpload(actor, {
          name: stringField(body, 'name') ?? '',
          size: numberField(body, 'size'),
          sha256: stringField(body, 'sha256') ?? '',
          folderId: stringField(body, 'folderId') ?? '',
          ...(stringField(body, 'assetId') === undefined ? {} : { assetId: stringField(body, 'assetId') }),
          ...(stringField(body, 'baseVersionId') === undefined ? {} : { baseVersionId: stringField(body, 'baseVersionId') }),
        }, idempotencyKey(request))
        sendJson(response, 201, { uploadId: upload.id, expiresAt: upload.expiresAt, maxBytes: service.config.maxAssetBytes }, actor.requestId)
        return
      }
      if (tail === 'content' && segments.length === 3) {
        expectMethod(method, ['PUT'])
        const received = await service.receiveUpload(actor, id, request)
        response.writeHead(204, { 'cache-control': 'no-store', 'x-content-sha256': received.sha256 })
        response.end()
        return
      }
      if (tail === 'commit' && segments.length === 3) {
        expectMethod(method, ['POST'])
        const result = await service.commitUpload(actor, id, idempotencyKey(request))
        sendJson(response, 201, result, actor.requestId)
        return
      }
      if (tail === undefined) {
        expectMethod(method, ['DELETE'])
        await service.abortUpload(actor, id)
        response.writeHead(204, { 'cache-control': 'no-store' })
        response.end()
        return
      }
    }
    if (head === 'versions' && id !== undefined && tail !== undefined && segments.length === 3) {
      expectMethod(method, ['GET'])
      if (tail === 'download') {
        const download = await service.download(actor, id)
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(download.size),
          'content-disposition': download.disposition,
          'cache-control': 'private, max-age=0, must-revalidate',
          etag: download.etag,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        })
        pipeBody(response, download.stream)
        return
      }
      if (tail === 'preview') {
        const preview = await service.preview(actor, id)
        if (preview.kind === 'text') {
          sendJson(response, 200, { kind: 'text', mime: preview.mime, name: preview.name, sha256: preview.sha256, size: preview.size, text: preview.text ?? '' }, actor.requestId)
          return
        }
        if (preview.kind === 'image') {
          sendJson(response, 200, { kind: 'image', mime: preview.mime, name: preview.name, sha256: preview.sha256, size: preview.size }, actor.requestId)
          return
        }
        if (preview.stream !== undefined) {
          response.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(preview.size),
            'content-disposition': 'attachment',
            'cache-control': 'private, max-age=0, must-revalidate',
            'x-content-type-options': 'nosniff',
          })
          pipeBody(response, preview.stream)
          return
        }
        throw new SpaceError('not-ready', 409, 'The preview is not available.')
      }
    }
    if ((head === 'projects' || head === 'sessions') && id !== undefined) {
      const scopeKind: BindingScope = head === 'projects' ? 'project' : 'session'
      if (head === 'projects' && tail === 'outputs' && segments.length === 3) {
        expectMethod(method, ['GET'])
        sendJson(
          response,
          200,
          await service.projectOutputs(actor, id, parseProjectOutputsQuery(url, service.config.listMaxLimit)),
          actor.requestId,
        )
        return
      }
      if (head === 'sessions' && tail === 'resources' && segments.length === 3) {
        expectMethod(method, ['GET'])
        const query = parseResourcesQuery(url, service.config.listMaxLimit)
        sendJson(response, 200, await service.sessionResources(actor, id, query), actor.requestId)
        return
      }
      if (head === 'sessions' && tail === 'selections' && segments.length === 3) {
        if (method === 'GET') {
          sendJson(response, 200, { items: service.selections(actor.ownerId, id) }, actor.requestId)
          return
        }
        expectMethod(method, ['POST'])
        const body = await readJson(request)
        rejectIdentityFields(body)
        const versionIds = stringArrayField(body, 'versionIds')
        const draftId = optionalString(body, 'draftId')
        const items = service.addSelections(actor.ownerId, id, versionIds, draftId)
        sendJson(response, 201, { items }, actor.requestId)
        return
      }
      if (head === 'sessions' && tail === 'selections' && segments.length === 4 && segments[3] === 'validate') {
        expectMethod(method, ['POST'])
        const body = await readJson(request)
        rejectIdentityFields(body)
        sendJson(response, 200, { items: service.validateSelections(actor.ownerId, stringArrayField(body, 'versionIds')) }, actor.requestId)
        return
      }
      if (head === 'sessions' && tail === 'selections' && segments.length === 4) {
        expectMethod(method, ['DELETE'])
        const selectionId = segments[3]
        if (selectionId === undefined) throw new SpaceError('not-found', 404, 'The selection does not exist.')
        sendJson(response, 200, { removed: service.removeSelection(actor.ownerId, id, selectionId) }, actor.requestId)
        return
      }
      if (tail === 'assets' && segments.length === 3) {
        if (method === 'DELETE') {
          if (scopeKind !== 'session') throw new SpaceError('invalid-request', 400, 'Only conversation grants can be revoked by version.')
          const versionId = requiredQuery(url, 'versionId')
          sendJson(response, 200, await service.revokeSessionVersion(actor, id, versionId), actor.requestId)
          return
        }
        if (method === 'GET') {
          const bindings = scopeKind === 'project' ? service.projectBindings(actor.ownerId, id) : service.sessionBindings(actor.ownerId, id)
          sendJson(response, 200, { items: bindings }, actor.requestId)
          return
        }
        if (method === 'POST') {
          const body = await readJson(request)
          rejectIdentityFields(body)
          const assetId = stringField(body, 'assetId')
          const versionId = stringField(body, 'versionId')
          if (assetId === undefined || versionId === undefined) throw new SpaceError('invalid-request', 400, 'assetId and versionId are required.')
          const binding = scopeKind === 'project' ? await service.bindProject(actor, id, assetId, versionId) : await service.bindSession(actor, id, assetId, versionId)
          sendJson(response, 201, binding, actor.requestId)
          return
        }
      }
      if (tail === 'assets' && segments.length === 4) {
        const bindingId = segments[3]
        if (bindingId === undefined) throw new SpaceError('not-found', 404, 'The route does not exist.')
        expectMethod(method, ['DELETE'])
        if (bindingId === undefined) throw new SpaceError('not-found', 404, 'The route does not exist.')
        if (scopeKind === 'project') await service.revokeProjectBinding(actor, id, bindingId)
        else await service.revokeSessionBinding(actor, id, bindingId)
        response.writeHead(204, { 'cache-control': 'no-store' })
        response.end()
        return
      }
    }
    throw new SpaceError('not-found', 404, 'The route does not exist.')
  }

  /**
   * Write a typed failure.
   * @param response - browser response.
   * @param error - thrown value.
   * @param requestId - request id echoed to the client.
   */
  private fail(response: ServerResponse, error: unknown, requestId: string): void {
    if (response.headersSent) {
      response.destroy()
      return
    }
    if (isSpaceError(error)) {
      sendJson(response, error.status, { code: error.code, message: error.message, requestId, ...error.detail }, requestId)
      return
    }
    sendJson(response, 500, { code: 'internal', message: 'The asset space failed to answer this request.', requestId }, requestId)
  }
}

/** Assert the method is one of the allowed ones. */
function expectMethod(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) throw new SpaceError('method-not-allowed', 405, 'The method is not allowed for this route.')
}

/** Read one request id from the header or generate one. */
function requestIdOf(request: IncomingMessage): string {
  const header = request.headers['x-request-id']
  const value = Array.isArray(header) ? header[0] : header
  return value !== undefined && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : newRequestId()
}

/** Read `Idempotency-Key` from the request. */
function idempotencyKey(request: IncomingMessage): string | undefined {
  const header = request.headers['idempotency-key']
  const value = Array.isArray(header) ? header[0] : header
  if (value === undefined) return undefined
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw new SpaceError('invalid-request', 400, 'The idempotency key is not valid.')
  return value
}

/** Parse `If-Match` into a revision number. */
function ifMatch(request: IncomingMessage): number | undefined {
  const header = request.headers['if-match']
  const value = Array.isArray(header) ? header[0] : header
  if (value === undefined || value === '') return undefined
  const normalized = value.replace(/^W\//, '').replace(/"/g, '')
  if (!/^\d+$/.test(normalized)) throw new SpaceError('invalid-request', 400, 'If-Match must name a revision.')
  return Number(normalized)
}

/** Read a bounded JSON object body. */
async function readJson(request: IncomingMessage): Promise<Readonly<Record<string, unknown>>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size > MAX_JSON_BYTES) throw new SpaceError('invalid-request', 413, 'The request body is too large.')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new SpaceError('invalid-request', 400, 'The request body is not valid JSON.')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new SpaceError('invalid-request', 400, 'The request body must be a JSON object.')
  return parsed as Readonly<Record<string, unknown>>
}

/** Reject identity fields a browser must never assert. */
function rejectIdentityFields(body: Readonly<Record<string, unknown>>): void {
  for (const field of ['ownerId', 'owner_id', 'owner', 'userId', 'user_id', 'subject', 'permissionVersion']) {
    if (field in body) throw new SpaceError('invalid-request', 400, `The request may not set ${field}.`)
  }
}

/** Read one required-or-optional string field. */
function stringField(body: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new SpaceError('invalid-request', 400, `${field} must be a string.`)
  return value
}

/** Read one optional string field. */
function optionalString(body: Readonly<Record<string, unknown>>, field: string): string | undefined {
  return stringField(body, field)
}

/** Read one required non-negative integer field. */
function numberField(body: Readonly<Record<string, unknown>>, field: string): number {
  const value = body[field]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new SpaceError('invalid-request', 400, `${field} must be a non-negative integer.`)
  return value
}

/** Read one optional boolean field. */
function optionalBoolean(body: Readonly<Record<string, unknown>>, field: string): boolean | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new SpaceError('invalid-request', 400, `${field} must be a boolean.`)
  return value
}

/** Parse the listing filters from the query string. */
function parseFilter(url: URL): AssetListFilter {
  const source = url.searchParams.get('source') ?? undefined
  if (source !== undefined && !['upload', 'chat', 'delivery', 'answer', 'legacy'].includes(source)) {
    throw new SpaceError('invalid-request', 400, 'The source filter is not recognized.')
  }
  const status = url.searchParams.get('status') ?? undefined
  if (status !== undefined && status !== 'ready' && status !== 'trashed') {
    throw new SpaceError('invalid-request', 400, 'The status filter is not recognized.')
  }
  const favorite = url.searchParams.get('favorite')
  return {
    q: url.searchParams.get('q') ?? undefined,
    source: source as SpaceSource | undefined,
    type: url.searchParams.get('type') ?? undefined,
    folderId: url.searchParams.get('folderId') ?? undefined,
    favorite: favorite === null ? undefined : favorite === 'true',
    status: status as AssetStatus | undefined,
  }
}

/** Parse the requested page size. */
function parseLimit(url: URL): number | undefined {
  const raw = url.searchParams.get('limit')
  if (raw === null) return undefined
  if (!/^\d+$/.test(raw)) throw new SpaceError('invalid-request', 400, 'limit must be a positive integer.')
  return Number(raw)
}


/** One parsed conversation-resources query. */
interface ResourcesQuery {
  readonly role: 'all' | 'output' | 'source'
  readonly limit: number
  readonly outputCursor?: string
  readonly sourceCursor?: string
}

/**
 * Validate the conversation-resources query string.
 *
 * The role filter and both role cursors are independent so each role can page
 * without re-reading the other. A page size outside the deployment bound is
 * refused instead of silently clamped.
 * @param url - parsed request URL.
 * @param maxLimit - largest page the deployment accepts.
 * @returns the validated query.
 * @throws {SpaceError} `invalid-request` for an unknown role, malformed size, or out-of-range size.
 */
function parseResourcesQuery(url: URL, maxLimit: number): ResourcesQuery {
  const roleRaw = url.searchParams.get('role') ?? 'all'
  if (roleRaw !== 'all' && roleRaw !== 'output' && roleRaw !== 'source') {
    throw new SpaceError('invalid-request', 400, 'role must be all, output, or source.')
  }
  const limitRaw = url.searchParams.get('limit')
  let limit = 50
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) throw new SpaceError('invalid-request', 400, 'limit must be a positive integer.')
    limit = Number(limitRaw)
    if (limit < 1 || limit > maxLimit) throw new SpaceError('invalid-request', 400, `limit must be between 1 and ${String(maxLimit)}.`)
  }
  const outputCursor = url.searchParams.get('outputCursor')
  const sourceCursor = url.searchParams.get('sourceCursor')
  return {
    role: roleRaw,
    limit,
    ...(outputCursor === null || outputCursor === '' ? {} : { outputCursor }),
    ...(sourceCursor === null || sourceCursor === '' ? {} : { sourceCursor }),
  }
}

/**
 * Validate one project-outputs query string.
 * @param url - parsed request URL.
 * @param maxLimit - largest page the deployment accepts.
 * @returns the validated page size and optional continuation cursor.
 * @throws {SpaceError} `invalid-request` for a malformed or out-of-range limit.
 */
function parseProjectOutputsQuery(url: URL, maxLimit: number): ProjectOutputsQuery {
  const limitRaw = url.searchParams.get('limit')
  let limit = 20
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) throw new SpaceError('invalid-request', 400, 'limit must be a positive integer.')
    limit = Number(limitRaw)
    if (limit < 1 || limit > maxLimit) throw new SpaceError('invalid-request', 400, `limit must be between 1 and ${String(maxLimit)}.`)
  }
  const cursor = url.searchParams.get('cursor')
  return { limit, ...(cursor === null || cursor === '' ? {} : { cursor }) }
}

/** Read one required query parameter. */
function requiredQuery(url: URL, name: string): string {
  const value = url.searchParams.get(name)
  if (value === null || value === '') throw new SpaceError('invalid-request', 400, `${name} is required.`)
  return value
}

/** Read one required non-negative integer query parameter. */
function queryInteger(url: URL, name: string): number {
  const value = requiredQuery(url, name)
  if (!/^\d+$/.test(value)) throw new SpaceError('invalid-request', 400, `${name} must be a non-negative integer.`)
  return Number(value)
}

/** Read one required string body field. */
function requiredString(body: Readonly<Record<string, unknown>>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value === '') throw new SpaceError('invalid-request', 400, `${field} is required.`)
  return value
}

/** Read one required array of non-empty strings. */
function stringArrayField(body: Readonly<Record<string, unknown>>, field: string): string[] {
  const value = body[field]
  if (!Array.isArray(value) || value.length === 0 || value.some(item => typeof item !== 'string' || item === '')) {
    throw new SpaceError('invalid-request', 400, `${field} must be a non-empty array of ids.`)
  }
  return value
}

/** Read one required non-negative integer body field. */
function requiredInteger(body: Readonly<Record<string, unknown>>, field: string): number {
  const value = body[field]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new SpaceError('invalid-request', 400, `${field} must be a non-negative integer.`)
  return value
}

/** Read one raw request body with a hard size limit. */
async function readBodyBytes(request: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size > maxBytes) throw new SpaceError('upload-too-large', 413, 'The delivery body exceeds the maximum asset size.')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/** Write one JSON response. */
function sendJson(response: ServerResponse, status: number, value: unknown, requestId: string): void {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-request-id': requestId,
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

/** Pipe one body stream and destroy it on a client abort. */
function pipeBody(response: ServerResponse, stream: Readable): void {
  stream.once('error', () => {
    response.destroy()
  })
  response.once('close', () => {
    stream.destroy()
  })
  stream.pipe(response)
}
