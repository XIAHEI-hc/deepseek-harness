/**
 * Browser client of the W3 asset space.
 *
 * Every request targets `/api/space/v1`; the browser never sends an owner id,
 * a host path, or a project path. Mutating requests echo the non-HttpOnly
 * `dsh_csrf` cookie in `x-csrf-token`. The API returns opaque ids only.
 *
 * @module @deepseek-ai/dsh-client-ui-space/client/api
 */

import { randomUUID } from '@deepseek-ai/dsh-util-crypto'

/** API prefix owned by the platform gateway. */
const PREFIX = '/api/space/v1'

/** Non-HttpOnly CSRF cookie the platform sets for mutating requests. */
export const CSRF_COOKIE = 'dsh_csrf'

/** Where one version originally came from. */
export type SpaceSource = 'upload' | 'chat' | 'delivery' | 'answer' | 'legacy'

/** Lifecycle state of one asset. */
export type SpaceAssetStatus = 'ready' | 'trashed'

/** Anonymous capability report. */
export interface SpaceCapabilities {
  readonly enabled: boolean
  readonly maxBytes: number
  readonly quota: {
    readonly usedBytes: number
    readonly reservedBytes: number
    readonly limitBytes: number
  }
  readonly features: {
    readonly folders: boolean
    readonly preview: boolean
    readonly trash: boolean
    readonly projects: boolean
    readonly outbox: boolean
  }
}

/** One asset row with its current version. */
export interface SpaceAssetView {
  readonly id: string
  readonly name: string
  readonly source: SpaceSource
  readonly folderId: string
  readonly favorite: boolean
  readonly status: SpaceAssetStatus
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: {
    readonly id: string
    readonly ordinal: number
    readonly size: number
    readonly mime: string
    readonly sha256: string
    readonly createdAt: string
  }
}

/** One immutable file version of an asset. */
export interface SpaceVersionView {
  readonly id: string
  readonly ordinal: number
  readonly size: number
  readonly mime: string
  readonly sha256: string
  readonly createdAt: string
}

/** One folder row. */
export interface SpaceFolderView {  readonly id: string
  readonly parentId: string
  readonly name: string
  readonly revision: number
  readonly updatedAt: string
}

/** One cursor page. */
export interface SpacePage<T> {
  readonly items: readonly T[]
  readonly nextCursor: string | null
}

/** One preview answer. */
export interface SpacePreview {
  readonly kind: 'text' | 'image' | 'download'
  readonly mime: string
  readonly name: string
  readonly sha256: string
  readonly size: number
  readonly text?: string
}

/** Result of committing one upload. */
export interface SpaceCommitResult {
  readonly assetId: string
  readonly versionId: string
  readonly ordinal: number
  readonly sha256: string
  readonly size: number
  readonly created: boolean
}

/** Impact of trashing one asset. */
export interface SpaceImpact {
  readonly assetId: string
  readonly name: string
  readonly projectBindings: readonly { readonly id: string; readonly scopeId: string }[]
  readonly sessionBindings: readonly { readonly id: string; readonly scopeId: string }[]
  readonly revision: number
}

/** Archival status of one presented file. */
export interface SpaceDeliveryStatus {
  readonly eventKey: string
  readonly sessionId: string
  readonly seq: number
  readonly itemIndex: number
  readonly state: 'pending' | 'copying' | 'ready' | 'retryable' | 'failed'
  readonly assetId: string | null
  readonly versionId: string | null
  readonly lastError: string | null
}

/** One draft conversation selection. */
export interface SpaceSelection {
  readonly id: string
  readonly sessionId: string
  readonly assetId: string
  readonly versionId: string
  readonly draftId: string | null
  readonly expiresAt: string
  readonly createdAt: string
}

/** One version validation outcome. */
export interface SelectionOutcome {
  readonly versionId: string
  readonly ok: boolean
  readonly reason?: string
}

/** Role one conversation resource plays. */
export type SessionResourceRole = 'output' | 'source'

/** How a conversation resource entered the conversation. */
export type SessionResourceKind = 'delivery' | 'chat' | 'selection' | 'project-prepared' | 'manual' | 'answer' | 'legacy'

/** Lifecycle the conversation panel shows for one resource. */
export type SessionResourceStatus = 'pending' | 'copying' | 'ready' | 'retryable' | 'failed' | 'unavailable' | 'revoked'

/** Evidence kinds behind a source row. */
export type SessionResourceEvidenceKind = 'uploaded' | 'submitted' | 'prepared' | 'read'

/** One conversation-resource row returned by the resources endpoint. */
export interface SessionResourceView {
  readonly resourceId: string
  readonly role: SessionResourceRole
  readonly kind: SessionResourceKind
  readonly assetId: string | null
  readonly versionId: string | null
  readonly name: string
  readonly mime: string
  readonly size: number | null
  readonly sha256: string | null
  readonly createdAt: string
  readonly status: SessionResourceStatus
  readonly origin?: {
    readonly sessionId: string
    readonly eventSeq: number
    readonly itemIndex: number
  }
  readonly evidence?: readonly { readonly kind: SessionResourceEvidenceKind; readonly at: string; readonly runId?: string }[]
  readonly actions: {
    readonly download: boolean
    readonly preview: boolean
    readonly locate: boolean
    readonly reuse: boolean
    readonly detach: boolean
    readonly retry: boolean
  }
}

/** One role page of conversation resources. */
export interface SessionResourcePage {
  readonly items: readonly SessionResourceView[]
  readonly nextCursor: string | null
}

/** The conversation resources response. */
export interface SessionResourcesView {
  readonly sessionId: string
  readonly outputs: SessionResourcePage
  readonly sources: SessionResourcePage
  readonly draftSources: SessionResourcePage
  readonly counts: {
    readonly outputs: number | null
    readonly sources: number | null
    readonly draftSources: number | null
  }
}

/** One output row in the project outputs listing. */
export interface ProjectOutputView extends SessionResourceView {
  /** Conversation that produced this fixed version. */
  readonly sessionId: string
}

/** One page of a project's outputs. */
export interface ProjectOutputsPage {
  readonly projectId: string
  readonly items: readonly ProjectOutputView[]
  readonly nextCursor: string | null
}

/** Query of one conversation resources request. */
export interface SessionResourcesQuery {
  readonly role?: 'all' | 'output' | 'source'
  readonly limit?: number
  readonly outputCursor?: string
  readonly sourceCursor?: string
}

/** One public origin of an asset version. */
export interface SpaceOriginView {
  readonly kind: SpaceSource
  readonly sessionId: string | null
  readonly turnId: string | null
  readonly sourceDeleted: boolean
}

/** Asset listing filters. */
export interface SpaceAssetFilter {
  readonly q?: string | undefined
  readonly source?: SpaceSource | undefined
  readonly type?: string | undefined
  readonly folderId?: string | undefined
  readonly favorite?: boolean | undefined
  readonly status?: SpaceAssetStatus | undefined
  readonly limit?: number | undefined
}

/** Typed API failure. */
export class SpaceApiError extends Error {
  /** HTTP status of the failed request. */
  readonly status: number
  /** Stable failure code returned by the space service. */
  readonly code: string

  /**
   * @param status - HTTP status.
   * @param code - stable failure code.
   * @param message - actionable message.
   */
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'SpaceApiError'
    this.status = status
    this.code = code
  }
}

/** The asset-space API surface used by the panel. */
export interface SpaceApi {
  capabilities(): Promise<SpaceCapabilities>
  folders(): Promise<readonly SpaceFolderView[]>
  createFolder(name: string, parentId: string): Promise<SpaceFolderView>
  assets(filter: SpaceAssetFilter, cursor?: string): Promise<SpacePage<SpaceAssetView>>
  asset(id: string): Promise<SpaceAssetView>
  versions(id: string): Promise<readonly SpaceVersionView[]>
  origins(id: string): Promise<readonly SpaceOriginView[]>
  impact(id: string): Promise<SpaceImpact>
  preview(versionId: string): Promise<SpacePreview>
  downloadUrl(versionId: string): string
  selections(sessionId: string): Promise<readonly SpaceSelection[]>
  sessionResources(sessionId: string, query: SessionResourcesQuery): Promise<SessionResourcesView>
  projectOutputs(projectId: string, cursor?: string): Promise<ProjectOutputsPage>
  addSelections(sessionId: string, versionIds: readonly string[], draftId?: string): Promise<readonly SpaceSelection[]>
  validateSelections(sessionId: string, versionIds: readonly string[]): Promise<readonly SelectionOutcome[]>
  removeSelection(sessionId: string, selectionId: string): Promise<boolean>
  revokeSessionVersion(sessionId: string, versionId: string): Promise<{ revoked: number; projectGrants: number }>
  delivery(sessionId: string, seq: number, itemIndex: number): Promise<SpaceDeliveryStatus>
  retryDelivery(sessionId: string, seq: number, itemIndex: number): Promise<boolean>
  upload(file: File, folderId: string): Promise<SpaceCommitResult>
  updateAsset(id: string, patch: { name?: string; folderId?: string; favorite?: boolean }, revision: number): Promise<SpaceAssetView>
  trashAsset(id: string, options: { detach: boolean; impactRevision?: number }): Promise<void>
  restoreAsset(id: string): Promise<void>
}

/**
 * Read one non-HttpOnly browser cookie.
 * @param name - cookie name.
 * @returns the decoded value, or undefined when absent.
 */
export function readCookie(name: string): string | undefined {
  const cookie = (globalThis as { document?: { cookie?: string } }).document?.cookie
  if (cookie === undefined) return undefined
  const prefix = `${name}=`
  for (const part of cookie.split(';')) {
    const entry = part.trim()
    if (entry.startsWith(prefix)) return decodeURIComponent(entry.slice(prefix.length))
  }
  return undefined
}

/**
 * Build the browser API bound to the current page origin.
 * @returns the API value.
 */
export function browserSpaceApi(): SpaceApi {
  return {
    capabilities: () => request<SpaceCapabilities>('/capabilities'),
    folders: async () => (await request<{ items: readonly SpaceFolderView[] }>('/folders')).items,
    createFolder: async (name, parentId) => await request<SpaceFolderView>('/folders', {
      method: 'POST',
      body: JSON.stringify({ name, parentId }),
    }, true),
    assets: (filter, cursor) => request<SpacePage<SpaceAssetView>>(`/assets${query(filter, cursor)}`),
    asset: id => request<SpaceAssetView>(`/assets/${encodeURIComponent(id)}`),
    versions: async id => (await request<{ items: readonly SpaceVersionView[] }>(`/assets/${encodeURIComponent(id)}/versions`)).items,
    origins: async id => (await request<{ items: readonly SpaceOriginView[] }>(`/assets/${encodeURIComponent(id)}/origins`)).items,
    impact: id => request<SpaceImpact>(`/assets/${encodeURIComponent(id)}/impact`),
    preview: versionId => request<SpacePreview>(`/versions/${encodeURIComponent(versionId)}/preview`),
    downloadUrl: versionId => `${PREFIX}/versions/${encodeURIComponent(versionId)}/download`,
    selections: async sessionId => (await request<{ items: readonly SpaceSelection[] }>(`/sessions/${encodeURIComponent(sessionId)}/selections`)).items,
    sessionResources: (sessionId, query) => {
      const params = new URLSearchParams()
      if (query.role !== undefined) params.set('role', query.role)
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      if (query.outputCursor !== undefined) params.set('outputCursor', query.outputCursor)
      if (query.sourceCursor !== undefined) params.set('sourceCursor', query.sourceCursor)
      const text = params.toString()
      return request<SessionResourcesView>(`/sessions/${encodeURIComponent(sessionId)}/resources${text === '' ? '' : `?${text}`}`)
    },
    projectOutputs: (projectId, cursor) => {
      const params = new URLSearchParams()
      if (cursor !== undefined) params.set('cursor', cursor)
      const text = params.toString()
      return request<ProjectOutputsPage>(`/projects/${encodeURIComponent(projectId)}/outputs${text === '' ? '' : `?${text}`}`)
    },
    addSelections: async (sessionId, versionIds, draftId) => (await request<{ items: readonly SpaceSelection[] }>(`/sessions/${encodeURIComponent(sessionId)}/selections`, {
      method: 'POST',
      body: JSON.stringify({ versionIds, ...(draftId === undefined ? {} : { draftId }) }),
    }, true)).items,
    validateSelections: async (sessionId, versionIds) => (await request<{ items: readonly { versionId: string; ok: boolean; reason?: string }[] }>(`/sessions/${encodeURIComponent(sessionId)}/selections/validate`, {
      method: 'POST',
      body: JSON.stringify({ versionIds }),
    }, true)).items,
    removeSelection: async (sessionId, selectionId) => (await request<{ removed: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/selections/${encodeURIComponent(selectionId)}`, { method: 'DELETE' }, true)).removed,
    revokeSessionVersion: (sessionId, versionId) => request<{ revoked: number; projectGrants: number }>(`/sessions/${encodeURIComponent(sessionId)}/assets?versionId=${encodeURIComponent(versionId)}`, { method: 'DELETE' }, true),
    delivery: (sessionId, seq, itemIndex) => request<SpaceDeliveryStatus>(`/deliveries?${new URLSearchParams({ sessionId, seq: String(seq), index: String(itemIndex) }).toString()}`),
    retryDelivery: async (sessionId, seq, itemIndex) => {
      const result = await request<{ requeued: boolean }>(`/deliveries/retry?${new URLSearchParams({ sessionId, seq: String(seq), index: String(itemIndex) }).toString()}`, { method: 'POST' }, true)
      return result.requeued
    },
    upload: async (file, folderId) => {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const digest = await sha256Hex(bytes)
      const key = `space-${randomUUID()}`
      const reservation = await request<{ uploadId: string }>('/uploads', {
        method: 'POST',
        body: JSON.stringify({ name: file.name, size: file.size, sha256: digest, folderId }),
      }, true, key)
      const put = await fetch(`${PREFIX}/uploads/${encodeURIComponent(reservation.uploadId)}/content`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': readCookie(CSRF_COOKIE) ?? '' },
        body: file,
      })
      if (!put.ok) throw await failure(put)
      return await request<SpaceCommitResult>(`/uploads/${encodeURIComponent(reservation.uploadId)}/commit`, {
        method: 'POST',
      }, true, key)
    },
    updateAsset: async (id, patch, revision) => await request<SpaceAssetView>(`/assets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'if-match': `"${String(revision)}"` },
      body: JSON.stringify(patch),
    }, true),
    trashAsset: async (id, options) => {
      const detach = options.detach ? '1' : '0'
      const impact = options.impactRevision === undefined ? '' : `&impactRevision=${String(options.impactRevision)}`
      await request<void>(`/assets/${encodeURIComponent(id)}?detach=${detach}${impact}`, { method: 'DELETE' }, true)
    },
    restoreAsset: async (id) => {
      await request<void>(`/assets/${encodeURIComponent(id)}/restore`, { method: 'POST' }, true)
    },
  }
}

/**
 * Send one JSON request to the space API.
 * @param path - path after the prefix.
 * @param init - fetch options.
 * @param mutate - whether to add the CSRF header.
 * @param idempotencyKey - optional idempotency key.
 * @returns the decoded response.
 */
async function request<T>(path: string, init: RequestInit = {}, mutate = false, idempotencyKey?: string): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('accept', 'application/json')
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  if (mutate) headers.set('x-csrf-token', readCookie(CSRF_COOKIE) ?? '')
  if (idempotencyKey !== undefined) headers.set('idempotency-key', idempotencyKey)
  const response = await fetch(`${PREFIX}${path}`, { ...init, credentials: 'same-origin', headers })
  if (!response.ok) throw await failure(response)
  if (response.status === 204) return undefined as T
  return await response.json() as T
}

/**
 * Decode one failure response.
 * @param response - non-success response.
 * @returns the typed error.
 */
async function failure(response: Response): Promise<SpaceApiError> {
  let code = 'unavailable'
  let message = code
  try {
    const body = await response.json() as { code?: string; message?: string; error?: { code?: string } }
    code = body.code ?? body.error?.code ?? code
    message = body.message ?? message
  } catch {
    // A non-JSON gateway failure carries no code; the status remains authoritative.
  }
  return new SpaceApiError(response.status, code, message)
}

/**
 * Compute the lowercase hex SHA-256 of one buffer.
 * @param bytes - content bytes.
 * @returns the hex digest.
 */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Build the query string of one asset listing.
 * @param filter - listing filters.
 * @param cursor - next page cursor.
 * @returns the query string including its leading `?`, or an empty string.
 */
function query(filter: SpaceAssetFilter, cursor: string | undefined): string {
  const params = new URLSearchParams()
  if (filter.q !== undefined && filter.q !== '') params.set('q', filter.q)
  if (filter.source !== undefined) params.set('source', filter.source)
  if (filter.type !== undefined) params.set('type', filter.type)
  if (filter.folderId !== undefined && filter.folderId !== '') params.set('folderId', filter.folderId)
  if (filter.favorite !== undefined) params.set('favorite', String(filter.favorite))
  if (filter.status !== undefined) params.set('status', filter.status)
  if (filter.limit !== undefined) params.set('limit', String(filter.limit))
  if (cursor !== undefined) params.set('cursor', cursor)
  const text = params.toString()
  return text === '' ? '' : `?${text}`
}
