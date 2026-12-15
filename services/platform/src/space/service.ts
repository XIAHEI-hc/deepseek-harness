/**
 * Business operations of the W3 asset space.
 *
 * The gateway authenticates the browser and derives `ownerId` from the session;
 * this service never accepts an owner from the request body. Object bytes move
 * before the metadata transaction commits, so a crash leaves an unreferenced
 * object for the cleanup sweep instead of an asset whose bytes are missing.
 *
 * @module @deepseek-ai/dsh-platform-services/space/service
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { SyncDatabase } from '../storage/database.ts'
import { SpaceBlobStore, prepareSpaceStorage } from './blob-store.ts'
import { ensureSpaceRoots, resolveSpacePaths, type SpaceConfig } from './config.ts'
import { SpaceError, isSpaceError } from './errors.ts'
import { migrateSpaceDatabase } from './migrations.ts'
import { attachmentDisposition, detectType, mayRenderInline, versionEtag } from './mime.ts'
import { SpaceQuotaStore } from './quota.ts'
import { SpaceLifecycle, type SweepReport } from './lifecycle.ts'
import { SpacePolicy, type SpaceScopeResolver } from './policy.ts'
import { SpaceOutboxWorker, deliveryEventKey, type StageDeliveryInput, type StageDeliveryResult } from './outbox.ts'
import { SpaceStore, type AssetListFilter, type RunInputRow, type SpaceSelectionRow } from './store.ts'
import { decodeSessionResourceCursor, projectSessionResourcePage, type SessionResourcesQuery, type SessionResourcesView } from './session-resources.ts'
import {
  decodeProjectOutputCursor,
  projectProjectOutput,
  type ProjectOutputPosition,
  type ProjectOutputsQuery,
  type ProjectOutputsView,
} from './project-outputs.ts'
import type { SpaceOriginView } from './types.ts'
import type {
  SpaceAssetView,
  SpaceBinding,
  SpaceCapabilities,
  SpaceCommitResult,
  SpaceFolderView,
  SpaceImpact,
  SpacePage,
  SpaceUpload,
  SpaceVersionView,
} from './types.ts'

/** The authenticated actor of one operation. */
export interface SpaceActor {
  /** Owning platform user; derived from the validated session, never from the body. */
  readonly ownerId: string
  /** Session id of the browser request. */
  readonly sessionId: string
  /** Per-request id written to the audit row. */
  readonly requestId: string
}

/** Input of an upload reservation. */
export interface CreateUploadInput {
  readonly name: string
  readonly size: number
  readonly sha256: string
  readonly folderId: string
  readonly assetId?: string | undefined
  readonly baseVersionId?: string | undefined
}

/** Input of an asset metadata update. */
export interface UpdateAssetInput {
  readonly name?: string | undefined
  readonly folderId?: string | undefined
  readonly favorite?: boolean | undefined
  readonly revision?: number | undefined
}

/** One downloadable version. */
export interface SpaceDownload {
  readonly stream: Readable
  readonly size: number
  readonly mime: string
  readonly name: string
  readonly sha256: string
  readonly disposition: string
  readonly etag: string
}

/** One preview answer. */
export interface SpacePreview {
  readonly kind: 'text' | 'image' | 'download'
  readonly mime: string
  readonly name: string
  readonly sha256: string
  /** Bytes of a text preview, truncated to the preview limit. */
  readonly text?: string | undefined
  readonly stream?: Readable | undefined
  readonly size: number
}

/** Limits of one text preview. */
const TEXT_PREVIEW_BYTES = 256 * 1024

/** Asset-space service. */
export class SpaceService {
  readonly config: SpaceConfig
  readonly store: SpaceStore
  readonly blobs: SpaceBlobStore
  readonly quota: SpaceQuotaStore
  readonly lifecycle: SpaceLifecycle
  readonly policy: SpacePolicy
  readonly outbox: SpaceOutboxWorker
  private readonly clock: () => Date
  /** Set when stored bytes fail their digest check; all later space calls fail until restart. */
  private halted: string | undefined
  /** Runtime pause override for the archival worker. */
  private outboxPaused: boolean
  /** Whether the current backlog already produced one alert. */
  private backlogAlerted = false

  /**
   * @param config - resolved space configuration.
   * @param database - open metadata database.
   * @param blobs - object store.
   * @param store - relational store.
   * @param quota - byte accounting.
   * @param policy - server-side scope policy.
   * @param clock - injectable clock for tests.
   */
  constructor(config: SpaceConfig, database: SyncDatabase, blobs: SpaceBlobStore, store: SpaceStore, quota: SpaceQuotaStore, policy: SpacePolicy, clock: () => Date) {
    this.config = config
    this.outboxPaused = config.outboxPaused
    this.blobs = blobs
    this.store = store
    this.quota = quota
    this.policy = policy
    this.outbox = new SpaceOutboxWorker(config, resolveSpacePaths(config), store, blobs, quota, clock)
    this.clock = clock
    this.lifecycle = new SpaceLifecycle(config, resolveSpacePaths(config), store, blobs, quota, clock)
    void database
  }

  /**
   * Report the browser-visible capabilities of the current user.
   * @param ownerId - owning user.
   * @returns enabled flag, limits, quota accounting, and feature switches.
   */
  capabilities(ownerId: string): SpaceCapabilities {
    if (!this.config.enabled) {
      return {
        enabled: false,
        maxBytes: 0,
        quota: { usedBytes: 0, reservedBytes: 0, limitBytes: 0 },
        features: { folders: false, preview: false, trash: false, projects: false, outbox: false },
      }
    }
    const quota = this.store.quota(ownerId, this.now())
    return {
      enabled: true,
      maxBytes: this.config.maxAssetBytes,
      quota: { usedBytes: quota.usedBytes, reservedBytes: quota.reservedBytes, limitBytes: quota.limitBytes },
      features: { folders: true, preview: true, trash: true, projects: true, outbox: true },
    }
  }

  /**
   * List folders of the current user.
   * @param ownerId - owning user.
   * @returns folder rows.
   */
  folders(ownerId: string): SpaceFolderView[] {
    return this.store.listFolders(ownerId).map(folder => ({
      id: folder.id,
      parentId: folder.parentId,
      name: folder.name,
      revision: folder.revision,
      updatedAt: folder.updatedAt,
    }))
  }

  /**
   * Create one folder.
   * @param actor - authenticated actor.
   * @param input - parent id and display name.
   * @returns the created folder.
   */
  createFolder(actor: SpaceActor, input: { readonly parentId: string; readonly name: string }): SpaceFolderView {
    this.assertEnabled()
    const now = this.now()
    const folder = this.store.createFolder(actor.ownerId, input, now)
    this.audit(actor, 'folder.create', folder.id, 'success')
    return { id: folder.id, parentId: folder.parentId, name: folder.name, revision: folder.revision, updatedAt: folder.updatedAt }
  }

  /**
   * Rename or move one folder.
   * @param actor - authenticated actor.
   * @param folderId - folder id.
   * @param patch - new name and/or parent id.
   * @returns the updated folder.
   */
  updateFolder(actor: SpaceActor, folderId: string, patch: { readonly name?: string | undefined; readonly parentId?: string | undefined }, revision: number | undefined): SpaceFolderView {
    this.assertEnabled()
    const folder = this.store.updateFolder(actor.ownerId, folderId, patch, revision, this.now())
    this.audit(actor, 'folder.update', folder.id, 'success')
    return { id: folder.id, parentId: folder.parentId, name: folder.name, revision: folder.revision, updatedAt: folder.updatedAt }
  }

  /**
   * Delete an empty folder.
   * @param actor - authenticated actor.
   * @param folderId - folder id.
   * @param revision - revision the caller observed.
   */
  deleteFolder(actor: SpaceActor, folderId: string, revision: number | undefined): void {
    this.assertEnabled()
    const folder = this.store.requireFolder(actor.ownerId, folderId)
    if (revision !== undefined && folder.revision !== revision) throw new SpaceError('stale-revision', 409, 'The folder changed since this page was loaded.')
    this.store.deleteFolder(actor.ownerId, folderId)
    this.audit(actor, 'folder.delete', folderId, 'success')
  }

  /**
   * List assets with filters and a cursor.
   * @param ownerId - owning user.
   * @param filter - listing filters.
   * @param limit - requested page size.
   * @param cursor - opaque cursor from the previous page.
   * @returns one page.
   */
  assets(ownerId: string, filter: AssetListFilter, limit: number | undefined, cursor: string | undefined): SpacePage<SpaceAssetView> {
    this.assertEnabled()
    const pageSize = limit ?? this.config.listDefaultLimit
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > this.config.listMaxLimit) {
      throw new SpaceError('invalid-request', 400, `The page size must be between 1 and ${String(this.config.listMaxLimit)}.`)
    }
    return this.store.listAssets(ownerId, filter, pageSize, cursor)
  }

  /**
   * Read one asset with its current version.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns the asset view.
   */
  asset(ownerId: string, assetId: string): SpaceAssetView {
    this.assertEnabled()
    return this.store.assetView(ownerId, assetId)
  }

  /**
   * List the recorded origins of an asset's current version.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns public origin rows; a deleted source conversation stays visible as a flag.
   */
  origins(ownerId: string, assetId: string): SpaceOriginView[] {
    this.assertEnabled()
    const view = this.store.assetView(ownerId, assetId)
    return this.store.listOrigins(ownerId, view.version.id).map(origin => ({
      kind: origin.kind,
      sessionId: origin.sessionId,
      turnId: origin.turnId,
      sourceDeleted: origin.sourceDeleted,
    }))
  }

  /**
   * List one conversation's outputs and sources after proving the browser owns it.
   *
   * The trusted scope bridge resolves the conversation from the owning runtime;
   * an unknown or foreign conversation is refused exactly like a missing one.
   * Outputs are formal delivery events; sources group chat uploads, explicit
   * session bindings, and prepared run inputs by fixed version. Draft selections
   * are reported separately and never counted as sources.
   * @param actor - authenticated actor.
   * @param sessionId - conversation id claimed by the browser.
   * @param query - role, page size, and the two role cursors.
   * @returns the conversation resources view.
   * @throws {SpaceError} `not-found` for an unknown or foreign conversation, `bridge-unavailable` when the runtime cannot answer,
   * `invalid-request` for a cursor minted for another listing.
   */
  async sessionResources(actor: SpaceActor, sessionId: string, query: SessionResourcesQuery): Promise<SessionResourcesView> {
    this.assertEnabled()
    const scope = await this.policy.session(actor.ownerId, sessionId)
    const now = this.now()
    const outputAfter = query.outputCursor === undefined
      ? undefined
      : this.resourceCursor(actor, scope.sessionId, 'output', query.outputCursor)
    const sourceAfter = query.sourceCursor === undefined
      ? undefined
      : this.resourceCursor(actor, scope.sessionId, 'source', query.sourceCursor)
    const emptyPage = { items: [], nextCursor: null } as const
    const outputs = query.role === 'source'
      ? emptyPage
      : projectSessionResourcePage(this.store.sessionOutputs(actor.ownerId, scope.sessionId, query.limit, outputAfter))
    const sources = query.role === 'output'
      ? emptyPage
      : projectSessionResourcePage(this.store.sessionSources(actor.ownerId, scope.sessionId, query.limit, sourceAfter))
    const draftSources = query.role === 'output'
      ? emptyPage
      : projectSessionResourcePage(this.store.sessionDraftSources(actor.ownerId, scope.sessionId, query.limit, undefined, now))
    return {
      sessionId: scope.sessionId,
      outputs,
      sources,
      draftSources,
      counts: this.store.sessionResourceCounts(actor.ownerId, scope.sessionId, now),
    }
  }

  /**
   * List the formal outputs of the conversations a trusted project currently accounts.
   *
   * The Host resolves the project and its member conversations from the owning
   * runtime before any archive row is read. Rows keep their fixed version and
   * origin; pagination is newest first and the cursor is bound to the owner and
   * project, so it cannot be replayed against another listing.
   * @param actor - authenticated actor.
   * @param projectId - project id claimed by the browser.
   * @param query - validated page size and optional continuation cursor.
   * @returns the project-output page and its next cursor.
   * @throws {SpaceError} `not-found` for an unknown or foreign project, `bridge-unavailable` when the runtime cannot answer,
   * `invalid-request` for a cursor minted for another owner or project.
   */
  async projectOutputs(actor: SpaceActor, projectId: string, query: ProjectOutputsQuery): Promise<ProjectOutputsView> {
    this.assertEnabled()
    const scope = await this.policy.project(actor.ownerId, projectId)
    const after = query.cursor === undefined ? undefined : this.projectOutputCursor(actor, scope.projectId, query.cursor)
    const page = this.store.projectOutputs(actor.ownerId, scope.projectId, scope.sessionIds, query.limit, after)
    return {
      projectId: scope.projectId,
      items: page.items.map(projectProjectOutput),
      nextCursor: page.nextCursor,
    }
  }

  /**
   * Decode one project-output cursor and refuse a token minted for another owner or project.
   * @param actor - authenticated actor.
   * @param projectId - trusted project id.
   * @param raw - browser cursor token.
   * @returns the keyset position.
   * @throws {SpaceError} `invalid-request` for an unrecognized or mismatched cursor.
   */
  private projectOutputCursor(actor: SpaceActor, projectId: string, raw: string): ProjectOutputPosition {
    const decoded = decodeProjectOutputCursor(raw)
    if (decoded === undefined || decoded.ownerId !== actor.ownerId || decoded.projectId !== projectId) {
      throw new SpaceError('invalid-request', 400, 'The cursor is not valid for this listing.')
    }
    return { createdAt: decoded.createdAt, key: decoded.key }
  }

  /**
   * Report the SQLite query plans of the conversation-resource page queries.
   *
   * Operators use this to prove the listing searches the existing conversation
   * indexes instead of scanning a user's whole archive.
   * @param ownerId - owning user.
   * @param sessionId - resolved conversation id.
   * @returns one plan detail list per role query.
   */
  sessionResourceQueryPlan(ownerId: string, sessionId: string): ReturnType<SpaceStore['sessionResourceQueryPlan']> {
    this.assertEnabled()
    return this.store.sessionResourceQueryPlan(ownerId, sessionId, this.now())
  }

  /**
   * Decode one cursor and refuse a token minted for another owner, conversation, or role.
   * @param actor - authenticated actor.
   * @param sessionId - resolved conversation id.
   * @param role - role the cursor must belong to.
   * @param raw - browser cursor token.
   * @returns the keyset position.
   * @throws {SpaceError} `invalid-request` for an unrecognized or mismatched cursor.
   */
  private resourceCursor(actor: SpaceActor, sessionId: string, role: 'output' | 'source', raw: string): { readonly createdAt: string; readonly key: string } {
    const decoded = decodeSessionResourceCursor(raw)
    if (decoded === undefined || decoded.ownerId !== actor.ownerId || decoded.sessionId !== sessionId || decoded.role !== role) {
      throw new SpaceError('invalid-request', 400, 'The cursor is not valid for this listing.')
    }
    return { createdAt: decoded.createdAt, key: decoded.key }
  }

  /**
   * Mark every origin of one deleted conversation without touching archived bytes.
   * @param ownerId - owning user.
   * @param sessionId - deleted conversation id.
   * @returns the number of marked origin rows.
   */
  markSessionDeletedInternal(ownerId: string, sessionId: string): number {
    this.assertEnabled()
    return this.store.markSourceDeleted(ownerId, sessionId, this.now())
  }

  /**
   * Clear the deleted-source flag when a conversation is restored from the archive.
   * @param ownerId - owning user.
   * @param sessionId - restored conversation id.
   * @returns the number of cleared origin rows.
   */
  restoreSessionInternal(ownerId: string, sessionId: string): number {
    this.assertEnabled()
    return this.store.clearSourceDeleted(ownerId, sessionId)
  }

  /**
   * List versions of one asset, newest first.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns version rows.
   */
  versions(ownerId: string, assetId: string): SpaceVersionView[] {
    this.assertEnabled()
    return this.store.listVersions(ownerId, assetId)
  }

  /**
   * Reserve one upload and return its id.
   * @param actor - authenticated actor.
   * @param input - declared size, digest, target, and name.
   * @param idempotencyKey - browser-supplied key for a safe retry.
   * @returns the open upload.
   */
  createUpload(actor: SpaceActor, input: CreateUploadInput, idempotencyKey: string | undefined): SpaceUpload {
    this.assertEnabled()
    if (input.size === 0) throw new SpaceError('upload-empty', 422, 'Empty files cannot be stored in the asset space.')
    if (input.size > this.config.maxAssetBytes) throw new SpaceError('upload-too-large', 413, 'The file exceeds the maximum asset size.')
    if (input.sha256 !== '' && !/^[0-9a-f]{64}$/i.test(input.sha256)) throw new SpaceError('invalid-request', 400, 'The declared digest is not a SHA-256 hex value.')
    const now = this.now()
    const name = input.name.trim()
    if (name === '') throw new SpaceError('invalid-name', 422, 'The file name is required.')
    if (input.folderId !== '') this.store.requireFolder(actor.ownerId, input.folderId)
    const requestHash = createHash('sha256').update(JSON.stringify([name, input.size, input.folderId, input.assetId ?? '', input.baseVersionId ?? '', input.sha256.toLowerCase()])).digest('hex')
    if (idempotencyKey !== undefined) {
      const existing = this.store.idempotency(actor.ownerId, 'upload.create', idempotencyKey)
      if (existing !== undefined) {
        if (existing.requestHash !== requestHash) throw new SpaceError('version-conflict', 409, 'The idempotency key was used for a different request.')
        if (existing.resultId !== null) return this.store.requireUpload(actor.ownerId, existing.resultId)
      }
    }
    if (input.assetId !== undefined) {
      const asset = this.store.requireAsset(actor.ownerId, input.assetId)
      if (asset.status !== 'ready') throw new SpaceError('not-ready', 409, 'The asset is in the trash.')
      if (input.baseVersionId !== undefined && asset.currentVersionId !== input.baseVersionId) {
        throw new SpaceError('version-conflict', 409, 'A newer version was stored while this upload was prepared.')
      }
    }
    const uploadId = SpaceBlobStore.newUploadId()
    this.quota.ensure(actor.ownerId, this.config.quotaBytes, now)
    this.quota.reserve(actor.ownerId, input.size, now)
    try {
      const upload: SpaceUpload = {
        ownerId: actor.ownerId,
        id: uploadId,
        name,
        folderId: input.folderId,
        assetId: input.assetId ?? null,
        baseVersionId: input.baseVersionId ?? null,
        expectedSize: input.size,
        reservedBytes: input.size,
        sha256: input.sha256.toLowerCase(),
        state: 'open',
        expiresAt: new Date(this.clock().getTime() + this.config.uploadTtlMs).toISOString(),
        createdAt: now,
        updatedAt: now,
      }
      this.store.insertUpload(upload)
      if (idempotencyKey !== undefined) this.store.recordIdempotency(actor.ownerId, 'upload.create', idempotencyKey, requestHash, uploadId, 'open', now)
      return upload
    } catch (error) {
      this.quota.release(actor.ownerId, input.size, now)
      throw error
    }
  }

  /**
   * Receive one upload body into staging.
   * @param actor - authenticated actor.
   * @param uploadId - upload id.
   * @param source - request body stream.
   * @returns the stored size and digest.
   */
  async receiveUpload(actor: SpaceActor, uploadId: string, source: AsyncIterable<Uint8Array>): Promise<{ size: number; sha256: string }> {
    this.assertEnabled()
    const upload = this.store.requireUpload(actor.ownerId, uploadId)
    if (upload.state !== 'open') throw new SpaceError('upload-expired', 409, 'The upload is no longer open.')
    if (Date.parse(upload.expiresAt) <= this.clock().getTime()) {
      this.abortExpired(actor.ownerId, upload)
      throw new SpaceError('upload-expired', 409, 'The upload expired before its body arrived.')
    }
    let body: { size: number; sha256: string; stagingPath: string }
    try {
      body = await this.blobs.receive(uploadId, source, this.config.maxAssetBytes)
    } catch (error) {
      await this.abortUpload(actor, uploadId)
      throw error
    }
    try {
      if (upload.expectedSize > 0 && body.size !== upload.expectedSize) throw new SpaceError('upload-mismatch', 409, 'The uploaded bytes do not match the declared size.')
      if (upload.sha256 !== '' && body.sha256 !== upload.sha256) throw new SpaceError('upload-mismatch', 409, 'The uploaded bytes do not match the declared digest.')
      if (body.size === 0) throw new SpaceError('upload-empty', 422, 'Empty files cannot be stored in the asset space.')
      const blobId = SpaceBlobStore.newBlobId()
      this.store.recordReceived(actor.ownerId, uploadId, { size: body.size, sha256: body.sha256, blobId }, this.now())
      return { size: body.size, sha256: body.sha256 }
    } catch (error) {
      await this.abortUpload(actor, uploadId)
      throw error
    }
  }

  /**
   * Commit one received upload into an asset version.
   * @param actor - authenticated actor.
   * @param uploadId - upload id.
   * @param idempotencyKey - browser-supplied key for a safe retry.
   * @returns the committed version facts.
   */
  async commitUpload(actor: SpaceActor, uploadId: string, idempotencyKey: string | undefined): Promise<SpaceCommitResult> {
    this.assertEnabled()
    const upload = this.store.requireUpload(actor.ownerId, uploadId)
    if (idempotencyKey !== undefined) {
      const existing = this.store.idempotency(actor.ownerId, 'upload.commit', idempotencyKey)
      if (existing !== undefined) {
        if (existing.resultId !== null) {
          const version = this.store.content(actor.ownerId, existing.resultId)
          return { assetId: this.assetIdOfVersion(actor.ownerId, version.versionId), versionId: version.versionId, ordinal: this.ordinalOfVersion(actor.ownerId, version.versionId), sha256: version.sha256, size: version.size, created: false }
        }
      }
    }
    if (upload.state === 'committed') {
      const result = this.store.commitUpload(actor.ownerId, uploadId, { actor: actor.sessionId, mime: detectType(upload.name).mime, now: this.now(), origin: { kind: 'upload' } })
      return { ...result, created: false }
    }
    if (upload.state !== 'open') throw new SpaceError('upload-expired', 409, 'The upload is no longer open.')
    const blobId = upload.blobIdForCommit()
    try {
      await this.blobs.commit(actor.ownerId, uploadId, blobId)
    } catch (error) {
      if (!(error instanceof SpaceError) || error.code !== 'not-found') throw error
      // A retry after a failed metadata transaction finds the object already moved.
      await this.blobs.open(actor.ownerId, blobId).catch(() => {
        throw new SpaceError('storage-unavailable', 503, 'The upload body is no longer available.')
      })
    }
    const result = this.store.commitUpload(actor.ownerId, uploadId, {
      actor: actor.sessionId,
      mime: detectType(upload.name).mime,
      now: this.now(),
      origin: { kind: 'upload' },
    })
    if (idempotencyKey !== undefined) {
      this.store.recordIdempotency(actor.ownerId, 'upload.commit', idempotencyKey, uploadId, result.versionId, 'committed', this.now())
    }
    this.audit(actor, 'upload.commit', result.assetId, 'success')
    return result
  }

  /**
   * Abort an open upload and release its reservation.
   * @param actor - authenticated actor.
   * @param uploadId - upload id.
   */
  async abortUpload(actor: SpaceActor, uploadId: string): Promise<void> {
    this.assertEnabled()
    const upload = this.store.requireUpload(actor.ownerId, uploadId)
    const released = this.store.closeUpload(actor.ownerId, uploadId, 'aborted', this.now())
    this.quota.release(actor.ownerId, released, this.now())
    await this.blobs.discardStaging(uploadId).catch(() => undefined)
    this.audit(actor, 'upload.abort', upload.id, 'success')
  }

  /**
   * Open one version for download after re-checking ownership.
   * @param actor - authenticated actor.
   * @param versionId - version id.
   * @returns the stream and response headers.
   */
  async download(actor: SpaceActor, versionId: string): Promise<SpaceDownload> {
    this.assertEnabled()
    const content = this.store.content(actor.ownerId, versionId)
    const { stream, size } = await this.blobs.open(actor.ownerId, content.blobId)
    this.audit(actor, 'asset.download', versionId, 'success')
    return {
      stream,
      size,
      mime: content.mime,
      name: content.name,
      sha256: content.sha256,
      disposition: attachmentDisposition(content.name),
      etag: versionEtag(content.sha256),
    }
  }

  /**
   * Read one version for preview; active content is never rendered.
   * @param actor - authenticated actor.
   * @param versionId - version id.
   * @returns the preview representation.
   */
  async preview(actor: SpaceActor, versionId: string): Promise<SpacePreview> {
    this.assertEnabled()
    const content = this.store.content(actor.ownerId, versionId)
    const inline = mayRenderInline(content.mime, this.config.inlinePreview)
    if (!inline) {
      const { stream } = await this.blobs.open(actor.ownerId, content.blobId)
      this.audit(actor, 'asset.preview', versionId, 'success')
      return { kind: 'download', mime: content.mime, name: content.name, sha256: content.sha256, size: content.size, stream }
    }
    if (content.mime.startsWith('text/') || content.mime === 'application/json') {
      const bytes = await this.blobs.readPrefix(actor.ownerId, content.blobId, TEXT_PREVIEW_BYTES)
      this.audit(actor, 'asset.preview', versionId, 'success')
      return { kind: 'text', mime: content.mime, name: content.name, sha256: content.sha256, size: content.size, text: new TextDecoder('utf-8', { fatal: false }).decode(bytes) }
    }
    this.audit(actor, 'asset.preview', versionId, 'success')
    return { kind: 'image', mime: content.mime, name: content.name, sha256: content.sha256, size: content.size }
  }

  /**
   * Rename, move, or favorite one asset.
   * @param actor - authenticated actor.
   * @param assetId - asset id.
   * @param input - fields to change and the observed revision.
   * @returns the updated asset view.
   */
  updateAsset(actor: SpaceActor, assetId: string, input: UpdateAssetInput): SpaceAssetView {
    this.assertEnabled()
    const view = this.store.updateAsset(actor.ownerId, assetId, input, input.revision, this.now())
    this.audit(actor, 'asset.update', assetId, 'success')
    return view
  }

  /**
   * Report what trashing one asset would affect.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns the impact report.
   */
  impact(ownerId: string, assetId: string): SpaceImpact {
    this.assertEnabled()
    return this.store.impact(ownerId, assetId)
  }

  /**
   * Move one asset to the trash.
   * @param actor - authenticated actor.
   * @param assetId - asset id.
   * @param options - impact revision and whether to revoke references.
   * @returns the number of revoked references.
   */
  trashAsset(actor: SpaceActor, assetId: string, options: { readonly impactRevision?: number | undefined; readonly detach: boolean }): number {
    this.assertEnabled()
    const revoked = this.store.trashAsset(actor.ownerId, assetId, options, this.now())
    this.audit(actor, 'asset.trash', assetId, 'success')
    return revoked
  }

  /**
   * Restore one trashed asset.
   * @param actor - authenticated actor.
   * @param assetId - asset id.
   * @returns the restored asset view.
   */
  restoreAsset(actor: SpaceActor, assetId: string): SpaceAssetView {
    this.assertEnabled()
    const view = this.store.restoreAsset(actor.ownerId, assetId, this.now())
    this.audit(actor, 'asset.restore', assetId, 'success')
    return view
  }

  /**
   * Bind one fixed version to a project.
   * @param actor - authenticated actor.
   * @param projectId - project/workspace id resolved by the trusted host.
   * @param assetId - asset id.
   * @param versionId - version id.
   * @returns the active binding.
   */
  async bindProject(actor: SpaceActor, projectId: string, assetId: string, versionId: string): Promise<SpaceBinding> {
    this.assertEnabled()
    await this.policy.project(actor.ownerId, projectId)
    const binding = this.store.bindProject(actor.ownerId, { projectId, assetId, versionId, grantedBy: actor.sessionId }, this.now())
    this.audit(actor, 'binding.project.add', binding.id, 'success')
    return binding
  }

  /**
   * Revoke one project binding after proving it belongs to that project.
   * @param actor - authenticated actor.
   * @param projectId - project the browser named.
   * @param bindingId - binding id.
   * @throws {SpaceError} `not-found` for an unknown project or a binding of another scope.
   */
  async revokeProjectBinding(actor: SpaceActor, projectId: string, bindingId: string): Promise<void> {
    this.assertEnabled()
    const scope = await this.policy.project(actor.ownerId, projectId)
    const binding = this.store.binding(actor.ownerId, bindingId)
    if (binding === undefined || binding.scopeKind !== 'project' || binding.scopeId !== scope.projectId) {
      throw new SpaceError('not-found', 404, 'The binding does not exist.')
    }
    if (binding.revokedAt !== null) return
    if (!this.store.revokeBinding(actor.ownerId, bindingId, this.now())) throw new SpaceError('not-found', 404, 'The binding does not exist.')
    this.audit(actor, 'binding.project.remove', bindingId, 'success')
  }

  /**
   * List active bindings of one project.
   * @param ownerId - owning user.
   * @param projectId - project id.
   * @returns active bindings.
   */
  projectBindings(ownerId: string, projectId: string): SpaceBinding[] {
    this.assertEnabled()
    return this.store.listBindings(ownerId, 'project', projectId)
  }

  /**
   * Bind one fixed version to a conversation selection.
   * @param actor - authenticated actor.
   * @param sessionId - conversation id resolved by the trusted host.
   * @param assetId - asset id.
   * @param versionId - version id.
   * @returns the active binding.
   */
  async bindSession(actor: SpaceActor, sessionId: string, assetId: string, versionId: string): Promise<SpaceBinding> {
    this.assertEnabled()
    const scope = await this.policy.session(actor.ownerId, sessionId)
    const binding = this.store.bindSession(actor.ownerId, { sessionId: scope.sessionId, assetId, versionId, grantedBy: actor.sessionId }, this.now())
    this.audit(actor, 'binding.session.add', binding.id, 'success')
    return binding
  }

  /**
   * Bind one conversation version from a capability-authenticated runtime.
   *
   * The per-user runtime is the trusted host for its own conversations, so this
   * entry skips the browser policy bridge while keeping the same ownership and
   * asset-state checks.
   * @param ownerId - user id from the verified capability.
   * @param sessionId - conversation id the runtime owns.
   * @param assetId - asset id.
   * @param versionId - version id.
   * @returns the active binding.
   */
  bindSessionInternal(ownerId: string, sessionId: string, assetId: string, versionId: string): SpaceBinding {
    this.assertEnabled()
    const binding = this.store.bindSession(ownerId, { sessionId, assetId, versionId, grantedBy: `runtime:${ownerId}` }, this.now())
    this.store.appendEvent({ ownerId, actor: `runtime:${ownerId}`, action: 'binding.session.add', targetId: binding.id, requestId: `runtime-${ownerId}`, result: 'success', createdAt: this.now() })
    return binding
  }

  /**
   * Revoke one conversation binding after proving it belongs to that conversation.
   *
   * The browser names both the conversation and the binding; a binding granted
   * to another conversation is answered exactly like an unknown binding.
   * @param actor - authenticated actor.
   * @param sessionId - conversation the browser named.
   * @param bindingId - binding id.
   * @throws {SpaceError} `not-found` for an unknown conversation or a binding of another scope.
   */
  async revokeSessionBinding(actor: SpaceActor, sessionId: string, bindingId: string): Promise<void> {
    this.assertEnabled()
    const scope = await this.policy.session(actor.ownerId, sessionId)
    const binding = this.store.binding(actor.ownerId, bindingId)
    if (binding === undefined || binding.scopeKind !== 'session' || binding.scopeId !== scope.sessionId) {
      throw new SpaceError('not-found', 404, 'The binding does not exist.')
    }
    if (binding.revokedAt !== null) return
    if (!this.store.revokeBinding(actor.ownerId, bindingId, this.now())) throw new SpaceError('not-found', 404, 'The binding does not exist.')
    this.audit(actor, 'binding.session.remove', bindingId, 'success')
  }

  /**
   * Copy the archived resource facts of one conversation prefix to a fork child.
   *
   * Only the trusted runtime capability calls this entry. Delivery and chat rows
   * whose fixed version is ready and whose event is inside the inclusive cut are
   * re-indexed for the child as born-ready rows sharing the existing asset version;
   * active conversation grants of the source are re-bound to the child. No bytes
   * are re-read from any workspace and no new publication event is created.
   * @param ownerId - user id from the verified capability.
   * @param childSessionId - fork child conversation id.
   * @param sourceSessionId - source conversation whose prefix was copied.
   * @param endSeq - inclusive last event sequence of the copied prefix.
   * @returns inherited output and source row counts plus re-bound grant count.
   * @throws {SpaceError} `invalid-request` for identical sessions or an invalid cut.
   */
  async inheritSessionResources(ownerId: string, childSessionId: string, sourceSessionId: string, endSeq: number): Promise<{ outputs: number; sources: number; bindings: number }> {
    this.assertEnabled()
    if (childSessionId === '' || sourceSessionId === '' || childSessionId === sourceSessionId) {
      throw new SpaceError('invalid-request', 400, 'A fork child and a different source conversation are required.')
    }
    if (!Number.isSafeInteger(endSeq) || endSeq < 0) {
      throw new SpaceError('invalid-request', 400, 'endSeq must be a non-negative safe integer.')
    }
    const now = this.now()
    let outputs = 0
    let sources = 0
    for (const row of this.store.outboxRows(ownerId, sourceSessionId)) {
      if (row.state !== 'ready' || row.versionId === null || row.seq > endSeq) continue
      const inserted = this.store.insertInheritedOutbox({
        ...row,
        sessionId: childSessionId,
        eventKey: deliveryEventKey(ownerId, childSessionId, row.seq, row.itemIndex),
        state: 'ready',
        snapshotId: '',
        retryAt: null,
        leaseUntil: null,
        lastError: null,
      })
      if (!inserted) continue
      if (row.source === 'delivery') outputs += 1
      else sources += 1
    }
    let bindings = 0
    const existing = new Set(this.store.listBindings(ownerId, 'session', childSessionId).map(binding => binding.versionId))
    for (const binding of this.store.listBindings(ownerId, 'session', sourceSessionId)) {
      if (existing.has(binding.versionId)) continue
      this.store.bindSession(ownerId, {
        sessionId: childSessionId,
        assetId: binding.assetId,
        versionId: binding.versionId,
        grantedBy: `fork:${sourceSessionId}`,
      }, now)
      bindings += 1
      sources += 1
    }
    this.store.appendEvent({
      ownerId,
      actor: `runtime:${ownerId}`,
      action: 'session.inherit',
      targetId: childSessionId,
      requestId: `fork:${sourceSessionId}`,
      result: 'success',
      createdAt: now,
    })
    return { outputs, sources, bindings }
  }

  /**
   * List active conversation bindings.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @returns active bindings.
   */
  sessionBindings(ownerId: string, sessionId: string): SpaceBinding[] {
    this.assertEnabled()
    return this.store.listBindings(ownerId, 'session', sessionId)
  }

  /**
   * Revoke every conversation grant of one fixed version and report remaining project grants.
   * @param actor - authenticated actor.
   * @param sessionId - conversation the browser named.
   * @param versionId - fixed version to withdraw from this conversation.
   * @returns revoked grant count and the number of project grants still in force.
   * @throws {SpaceError} `not-found` when the conversation or an active grant does not exist.
   */
  async revokeSessionVersion(actor: SpaceActor, sessionId: string, versionId: string): Promise<{ revoked: number; projectGrants: number }> {
    this.assertEnabled()
    const scope = await this.policy.session(actor.ownerId, sessionId)
    const revoked = this.store.revokeSessionVersion(actor.ownerId, scope.sessionId, versionId, this.now())
    if (revoked === 0) throw new SpaceError('not-found', 404, 'The conversation grant does not exist.')
    this.audit(actor, 'binding.session.remove', versionId, 'success')
    return { revoked, projectGrants: this.store.projectGrantsForVersion(actor.ownerId, versionId) }
  }

  /**
   * Prepare one run manifest from the union of project and conversation bindings.
   * @param actor - authenticated actor.
   * @param input - run identity and resolved scope.
   * @returns the manifest rows.
   */
  async prepareRun(actor: SpaceActor, input: { readonly runId: string; readonly sessionId: string; readonly workspaceId: string; readonly generation: number; readonly projectId?: string | undefined }): Promise<RunInputRow[]> {
    this.assertEnabled()
    const scope = await this.policy.runScope(actor.ownerId, input.sessionId, input.projectId, input.generation)
    if (scope.workspaceId !== input.workspaceId) {
      throw new SpaceError('scope-mismatch', 409, 'The run workspace does not match the conversation project.')
    }
    return this.createRunManifest(actor.ownerId, input.runId, scope.sessionId, scope.workspaceId, input.generation, input.projectId ?? scope.projectId ?? undefined)
  }

  /**
   * Prepare one run from a capability-authenticated runtime.
   * @param ownerId - user id from the verified capability.
   * @param input - run identity and the runtime's resolved scope.
   * @returns the manifest rows.
   */
  prepareRunInternal(ownerId: string, input: { readonly runId: string; readonly sessionId: string; readonly workspaceId: string; readonly generation: number; readonly projectId?: string | undefined }): RunInputRow[] {
    this.assertEnabled()
    return this.createRunManifest(ownerId, input.runId, input.sessionId, input.workspaceId, input.generation, input.projectId)
  }

  /**
   * Create the run manifest and its durable row.
   * @param ownerId - owning user.
   * @param runId - run id.
   * @param sessionId - conversation id.
   * @param workspaceId - resolved workspace id.
   * @param generation - runtime generation.
   * @param projectId - resolved project, or undefined.
   * @returns the manifest rows.
   */
  private createRunManifest(ownerId: string, runId: string, sessionId: string, workspaceId: string, generation: number, projectId: string | undefined): RunInputRow[] {
    const existing = this.store.getRun(ownerId, runId)
    if (existing !== undefined && (existing.state === 'prepared' || existing.state === 'started')) {
      return this.store.runInputs(ownerId, runId)
    }
    const reasons = new Map<string, Set<string>>()
    const rows = new Map<string, RunInputRow>()
    const collect = (bindings: readonly SpaceBinding[], reason: string): void => {
      for (const binding of bindings) {
        const existing = rows.get(binding.versionId)
        if (existing === undefined) {
          const content = this.store.content(ownerId, binding.versionId)
          rows.set(binding.versionId, { alias: '', versionId: binding.versionId, name: content.name, mime: content.mime, sha256: content.sha256, size: content.size, grantReasons: [] })
        }
        const set = reasons.get(binding.versionId) ?? new Set<string>()
        set.add(reason)
        reasons.set(binding.versionId, set)
      }
    }
    if (projectId !== undefined) collect(this.store.listBindings(ownerId, 'project', projectId), 'project')
    collect(this.store.listBindings(ownerId, 'session', sessionId), 'session-selection')
    const selections = this.store.listSelections(ownerId, sessionId, this.now())
    for (const selection of selections) {
      const existing = rows.get(selection.versionId)
      if (existing === undefined) {
        const content = this.store.content(ownerId, selection.versionId)
        rows.set(selection.versionId, { alias: '', versionId: selection.versionId, name: content.name, mime: content.mime, sha256: content.sha256, size: content.size, grantReasons: [] })
      }
      const set = reasons.get(selection.versionId) ?? new Set<string>()
      set.add('session-selection')
      reasons.set(selection.versionId, set)
    }
    const ordered = [...rows.values()].sort((left, right) => left.versionId.localeCompare(right.versionId))
    const inputs = ordered.map((row, index) => ({
      ...row,
      alias: `a${String(index + 1).padStart(2, '0')}`,
      grantReasons: [...(reasons.get(row.versionId) ?? new Set<string>())].sort() as RunInputRow['grantReasons'],
    }))
    const expiresAt = new Date(this.clock().getTime() + this.config.runTtlMs).toISOString()
    this.store.createRun(ownerId, { runId, sessionId, workspaceId, generation, expiresAt, inputs }, this.now())
    for (const selection of selections) {
      this.store.bindSession(ownerId, { sessionId, assetId: selection.assetId, versionId: selection.versionId, grantedBy: `runtime:${ownerId}` }, this.now())
    }
    this.store.consumeSelections(ownerId, sessionId, this.now())
    this.store.appendEvent({ ownerId, actor: `runtime:${ownerId}`, action: 'run.prepare', targetId: runId, requestId: `runtime-${runId}`, result: 'success', createdAt: this.now() })
    return inputs
  }

  /**
   * Re-authorize one run before an executor reads its inputs.
   * @param actor - authenticated actor.
   * @param runId - run id.
   * @param generation - runtime generation presented by the executor.
   * @returns the manifest rows when the run is still valid.
   * @throws {SpaceError} `not-found` for an unknown run, `stale-generation` for an expired run or old generation,
   * `scope-mismatch` when the conversation no longer maps to the recorded workspace.
   */
  async authorizeRun(actor: SpaceActor, runId: string, generation: number): Promise<RunInputRow[]> {
    this.assertEnabled()
    const run = this.store.getRun(actor.ownerId, runId)
    if (run === undefined) throw new SpaceError('not-found', 404, 'The run does not exist.')
    if (run.state !== 'prepared' && run.state !== 'started') throw new SpaceError('stale-generation', 409, 'The run is no longer active.')
    if (Date.parse(run.expiresAt) <= this.clock().getTime()) throw new SpaceError('stale-generation', 409, 'The run manifest expired.')
    if (run.generation !== generation) throw new SpaceError('stale-generation', 409, 'The run generation changed.')
    await this.policy.session(actor.ownerId, run.sessionId, { workspaceId: run.workspaceId, generation: run.generation })
    return this.store.runInputs(actor.ownerId, runId)
  }

  /**
   * Read one version's bytes for a capability-authenticated runtime.
   * @param ownerId - user id from the verified capability.
   * @param versionId - version id.
   * @returns the bytes and their recorded facts.
   */
  async readVersionBytes(ownerId: string, versionId: string): Promise<{ readonly bytes: Uint8Array; readonly name: string; readonly mime: string; readonly sha256: string; readonly size: number }> {
    this.assertEnabled()
    const content = this.readContent(ownerId, versionId)
    const opened = await this.blobs.open(ownerId, content.blobId)
    const chunks: Buffer[] = []
    for await (const chunk of opened.stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
    const bytes = Buffer.concat(chunks)
    if (bytes.length !== content.size) throw new SpaceError('storage-unavailable', 503, 'The stored version size does not match its record.')
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== content.sha256) {
      this.halted = `${content.name} (${content.versionId})`
      void this.sendAlert('integrity', { versionId: content.versionId })
      this.store.appendEvent({ ownerId, actor: `runtime:${ownerId}`, action: 'space.integrity.halt', targetId: content.versionId, requestId: `integrity-${content.versionId}`, result: 'failure', createdAt: this.now() })
      throw new SpaceError('integrity-failed', 500, 'The stored version bytes do not match the recorded digest.')
    }
    return { bytes, name: content.name, mime: content.mime, sha256: content.sha256, size: content.size }
  }

  /**
   * Add draft version selections to one conversation without creating bindings.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param versionIds - versions the user picked.
   * @param draftId - optional composer draft id.
   * @returns the live selections after the call.
   */
  addSelections(ownerId: string, sessionId: string, versionIds: readonly string[], draftId?: string): SpaceSelectionRow[] {
    this.assertEnabled()
    for (const versionId of versionIds) {
      const content = this.store.content(ownerId, versionId)
      this.store.createSelection({
        ownerId,
        sessionId,
        assetId: this.store.assetIdOfVersion(ownerId, content.versionId),
        versionId: content.versionId,
        ...(draftId === undefined ? {} : { draftId }),
        expiresAt: new Date(this.clock().getTime() + this.config.selectionTtlMs).toISOString(),
      }, this.now())
    }
    return this.store.listSelections(ownerId, sessionId, this.now())
  }

  /**
   * List live draft selections of one conversation.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @returns live selections.
   */
  selections(ownerId: string, sessionId: string): SpaceSelectionRow[] {
    this.assertEnabled()
    return this.store.listSelections(ownerId, sessionId, this.now())
  }

  /**
   * Validate versions before they are added to or sent from a draft.
   * @param ownerId - owning user.
   * @param versionIds - versions the browser wants to use.
   * @returns one outcome per version; invalid ones carry a stable reason.
   */
  validateSelections(ownerId: string, versionIds: readonly string[]): { readonly versionId: string; readonly ok: boolean; readonly reason?: string }[] {
    this.assertEnabled()
    return versionIds.map(versionId => {
      try {
        this.store.content(ownerId, versionId)
        return { versionId, ok: true }
      } catch (error) {
        const reason = error instanceof SpaceError ? error.code : 'not-found'
        return { versionId, ok: false, reason }
      }
    })
  }

  /**
   * Remove one draft selection.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param selectionId - selection id.
   * @returns true when a live selection was removed.
   */
  removeSelection(ownerId: string, sessionId: string, selectionId: string): boolean {
    this.assertEnabled()
    return this.store.deleteSelection(ownerId, sessionId, selectionId)
  }

  /**
   * Save one answer's readable Markdown snapshot and bind it to its project.
   *
   * The snapshot is independent of later edits to the source answer or its
   * conversation; the origin row keeps the source coordinates for display.
   * @param ownerId - user id from the verified capability.
   * @param input - project, source message, revision, and Markdown body.
   * @returns the saved asset and whether this call created it.
   */
  async saveAnswerInternal(ownerId: string, input: { readonly projectId: string; readonly sessionId: string; readonly messageId: string; readonly revision: number; readonly markdown: string; readonly title?: string | undefined }): Promise<{ readonly assetId: string; readonly versionId: string; readonly alreadySaved: boolean }> {
    this.assertEnabled()
    const bytes = Buffer.from(input.markdown, 'utf8')
    if (bytes.length === 0) throw new SpaceError('upload-empty', 422, 'An empty answer cannot be saved.')
    if (bytes.length > this.config.maxAssetBytes) throw new SpaceError('upload-too-large', 413, 'The answer exceeds the maximum asset size.')
    const digest = createHash('sha256').update(bytes).digest('hex')
    const idempotencyKey = `${input.messageId}:${String(input.revision)}`
    const existing = this.store.idempotency(ownerId, 'answer.save', idempotencyKey)
    if (existing !== undefined && existing.resultId !== null) {
      const content = this.store.content(ownerId, this.store.assetView(ownerId, existing.resultId).version.id)
      void content
      return { assetId: existing.resultId, versionId: this.store.assetView(ownerId, existing.resultId).version.id, alreadySaved: true }
    }
    const blobId = SpaceBlobStore.newBlobId()
    await this.blobs.writeObject(ownerId, blobId, bytes)
    const name = input.title !== undefined && input.title.trim() !== '' ? input.title.trim() : `answer-${input.messageId}.md`
    const created = this.store.createAnswerVersion({
      ownerId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      messageId: input.messageId,
      revision: input.revision,
      name,
      mime: 'text/markdown',
      sha256: digest,
      size: bytes.length,
      blobId,
    }, this.now())
    this.store.recordIdempotency(ownerId, 'answer.save', idempotencyKey, digest, created.assetId, 'saved', this.now())
    this.store.appendEvent({ ownerId, actor: `runtime:${ownerId}`, action: 'answer.save', targetId: created.assetId, requestId: `answer-${input.messageId}`, result: 'success', createdAt: this.now() })
    return { assetId: created.assetId, versionId: created.versionId, alreadySaved: false }
  }

  /**
   * List the active project bindings for a capability-authenticated runtime.
   * @param ownerId - user id from the verified capability.
   * @param projectId - project id.
   * @returns active bindings.
   */
  projectBindingsInternal(ownerId: string, projectId: string): SpaceBinding[] {
    this.assertEnabled()
    return this.store.listBindings(ownerId, 'project', projectId)
  }

  /**
   * Re-authorize one run from a capability-authenticated runtime.
   * @param ownerId - user id from the verified capability.
   * @param runId - run id.
   * @param generation - runtime generation.
   * @returns the manifest rows.
   */
  authorizeRunInternal(ownerId: string, runId: string, generation: number): RunInputRow[] {
    this.assertEnabled()
    const run = this.store.getRun(ownerId, runId)
    if (run === undefined) throw new SpaceError('not-found', 404, 'The run does not exist.')
    if (run.state !== 'prepared' && run.state !== 'started') throw new SpaceError('stale-generation', 409, 'The run is no longer active.')
    if (Date.parse(run.expiresAt) <= this.clock().getTime()) throw new SpaceError('stale-generation', 409, 'The run manifest expired.')
    if (run.generation !== generation) throw new SpaceError('stale-generation', 409, 'The run generation changed.')
    return this.store.runInputs(ownerId, runId)
  }

  /**
   * Revoke every conversation binding and active run of one conversation.
   * @param actor - authenticated actor.
   * @param sessionId - conversation id.
   * @returns the number of revoked bindings.
   */
  async revokeSessionAccess(actor: SpaceActor, sessionId: string): Promise<number> {
    this.assertEnabled()
    const scope = await this.policy.session(actor.ownerId, sessionId)
    const revoked = this.store.revokeSessionAccess(actor.ownerId, scope.sessionId, this.now())
    this.audit(actor, 'binding.session.revoke', scope.sessionId, 'success')
    return revoked
  }

  /**
   * List one run's manifest.
   * @param ownerId - owning user.
   * @param runId - run id.
   * @returns the manifest rows.
   */
  runInputs(ownerId: string, runId: string): RunInputRow[] {
    this.assertEnabled()
    return this.store.runInputs(ownerId, runId)
  }

  /**
   * Mark one run revoked.
   * @param actor - authenticated actor.
   * @param runId - run id.
   */
  revokeRun(actor: SpaceActor, runId: string): void {
    this.assertEnabled()
    this.store.closeRun(actor.ownerId, runId, 'revoked')
    this.audit(actor, 'run.revoke', runId, 'success')
  }

  /**
   * Stage one finished delivery snapshot from trusted event coordinates.
   * @param input - owner, conversation, event sequence, item index, and bytes.
   * @returns the staged row and whether this call created it.
   */
  async stageDelivery(input: StageDeliveryInput): Promise<StageDeliveryResult> {
    this.assertEnabled()
    return await this.outbox.stage(input)
  }

  /**
   * Run one archival pass over due deliveries.
   * @returns counts of processed, failed, and recovered rows.
   */
  async processDeliveries(): Promise<{ readonly processed: number; readonly failed: number; readonly requeued: number }> {
    this.assertEnabled()
    const result = this.outboxPaused
      ? { processed: 0, failed: 0, requeued: 0 }
      : await this.outbox.process()
    const pending = this.store.pendingOutboxCount()
    if (this.config.backlogAlertThreshold > 0 && pending >= this.config.backlogAlertThreshold && !this.backlogAlerted) {
      this.backlogAlerted = true
      this.outboxPaused = true
      this.store.appendEvent({ ownerId: 'system', actor: 'system:backlog', action: 'outbox.pause', targetId: 'outbox', requestId: 'backlog-alert', result: 'success', createdAt: this.now() })
      void this.sendAlert('backlog', { pending })
    }
    return result
  }

  /**
   * Requeue one retryable or failed delivery.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param seq - session event sequence.
   * @param itemIndex - file index inside the event.
   * @returns true when a row was requeued.
   */
  retryDelivery(ownerId: string, sessionId: string, seq: number, itemIndex: number): boolean {
    this.assertEnabled()
    return this.outbox.retry(ownerId, deliveryEventKey(ownerId, sessionId, seq, itemIndex))
  }

  /**
   * Read one delivery status from trusted event coordinates.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param seq - session event sequence.
   * @param itemIndex - file index inside the event.
   * @returns the delivery row, or undefined.
   */
  deliveryStatus(ownerId: string, sessionId: string, seq: number, itemIndex: number): ReturnType<SpaceOutboxWorker['status']> {
    this.assertEnabled()
    return this.outbox.status(ownerId, deliveryEventKey(ownerId, sessionId, seq, itemIndex))
  }

  /**
   * Pause or resume archival passes, recording the operator and action.
   * @param actor - authenticated operator.
   * @param paused - true pauses new passes without dropping pending rows.
   */
  setOutboxPaused(actor: SpaceActor, paused: boolean): void {
    this.assertEnabled()
    this.outboxPaused = paused
    if (!paused) this.backlogAlerted = false
    this.audit(actor, paused ? 'outbox.pause' : 'outbox.resume', 'outbox', 'success')
  }

  /**
   * Read one version's content, tripping the space when a foreign owner's id exists.
   * @param ownerId - owning user.
   * @param versionId - version id.
   * @returns the content facts.
   */
  private readContent(ownerId: string, versionId: string): ReturnType<SpaceStore['content']> {
    try {
      return this.store.content(ownerId, versionId)
    } catch (error) {
      this.tripForeignAccess(error, versionId, this.store.versionExists(versionId), 'version')
      throw error
    }
  }

  /**
   * Halt the space after a cross-owner identifier probe.
   * @param error - the original lookup failure.
   * @param targetId - probed id.
   * @param exists - whether any owner holds the id.
   * @param kind - probed object kind.
   */
  private tripForeignAccess(error: unknown, targetId: string, exists: boolean, kind: 'asset' | 'version'): void {
    if (!exists || !isSpaceError(error) || error.code !== 'not-found' || this.halted !== undefined) return
    this.halted = `foreign-${kind} (${targetId})`
    this.store.appendEvent({ ownerId: 'system', actor: 'system:permission', action: 'space.integrity.halt', targetId, requestId: `permission-${targetId}`, result: 'failure', createdAt: this.now() })
    void this.sendAlert('permission-leak', { targetId, targetKind: kind })
  }

  /**
   * Send one sanitized alert to the configured webhook; failures never change the operation.
   * @param kind - alert class.
   * @param facts - JSON-safe facts without paths, tokens, or names.
   */
  private async sendAlert(kind: 'integrity' | 'backlog' | 'permission-leak', facts: Readonly<Record<string, string | number>>): Promise<void> {
    if (this.config.alertWebhookUrl === '') return
    try {
      await fetch(this.config.alertWebhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, at: this.now(), ...facts }),
        signal: AbortSignal.timeout(2_000),
      })
    } catch (error) {
      void error
      this.store.appendEvent({ ownerId: 'system', actor: 'system:alert', action: 'space.alert.failed', targetId: kind, requestId: `alert-${kind}`, result: 'failure', createdAt: this.now() })
    }
  }

  /**
   * Run one retention and orphan cleanup sweep.
   * @returns counts of everything the sweep changed.
   */
  async sweep(): Promise<SweepReport> {
    this.assertEnabled()
    return await this.lifecycle.sweep()
  }

  /** Ensure the feature is enabled. */
  private assertEnabled(): void {
    if (this.halted !== undefined) throw new SpaceError('space-halted', 503, `The asset space is halted after an integrity failure (${this.halted}).`)
    if (!this.config.enabled) throw new SpaceError('space-disabled', 503, 'The asset space is not enabled on this deployment.')
  }

  /** Read one asset id from a version. */
  private assetIdOfVersion(ownerId: string, versionId: string): string {
    return this.store.assetIdOfVersion(ownerId, versionId)
  }

  /** Read one version ordinal. */
  private ordinalOfVersion(ownerId: string, versionId: string): number {
    return this.store.ordinalOfVersion(ownerId, versionId)
  }

  /** Record one redacted audit row. */
  private audit(actor: SpaceActor, action: string, targetId: string, result: string, reasonCode?: string): void {
    this.store.appendEvent({ ownerId: actor.ownerId, actor: actor.sessionId, action, targetId, requestId: actor.requestId, result, reasonCode, createdAt: this.now() })
  }

  /** Abort one expired upload. */
  private abortExpired(ownerId: string, upload: SpaceUpload): void {
    const released = this.store.closeUpload(ownerId, upload.id, 'expired', this.now())
    this.quota.release(ownerId, released, this.now())
    void this.blobs.discardStaging(upload.id).catch(() => undefined)
  }

  /** Current time as an ISO timestamp. */
  private now(): string {
    return this.clock().toISOString()
  }
}

/**
 * Open the space service: migrate its schema, create directories, and build its stores.
 * @param input - configuration, database, HMAC secret, realm, and optional trusted scope bridge.
 * @returns the ready service.
 */
export async function openSpaceService(input: {
  readonly config: SpaceConfig
  readonly database: SyncDatabase
  readonly secret: string
  readonly realm: string
  readonly scopeResolver?: SpaceScopeResolver | undefined
  readonly clock?: (() => Date) | undefined
}): Promise<SpaceService> {
  const clock = input.clock ?? ((): Date => new Date())
  const appliedAt = clock().toISOString()
  migrateSpaceDatabase(input.database, appliedAt)
  const paths = resolveSpacePaths(input.config)
  await ensureSpaceRoots(input.config)
  await prepareSpaceStorage(paths)
  const store = new SpaceStore(input.database, input.config.quotaBytes)
  const quota = new SpaceQuotaStore(input.database)
  const blobs = new SpaceBlobStore(paths, input.secret, input.realm)
  const policy = new SpacePolicy(input.scopeResolver)
  return new SpaceService(input.config, input.database, blobs, store, quota, policy, clock)
}

/**
 * Read one upload id from a request path segment or generate a request id.
 * @returns a random 32-character hex request id.
 */
export function newRequestId(): string {
  return randomUUID().replace(/-/g, '')
}
