/**
 * Relational store of the asset space.
 *
 * Every statement that reads or writes a user resource carries `owner_id` in its
 * predicate; ids are opaque and never encode an owner. Short metadata
 * transactions never copy object bytes. The store owns row mapping and
 * transactions; the service owns the multi-step upload and archival flows.
 *
 * @module @deepseek-ai/dsh-platform-services/space/store
 */

import { createHash, randomUUID } from 'node:crypto'
import type { SqlRow, SyncDatabase } from '../storage/database.ts'
import { SpaceError } from './errors.ts'
import { newResourceId } from './blob-store.ts'
import {
  encodeSessionResourceCursor,
  type SessionResourceCountRecord,
  type SessionResourceCursor,
  type SessionResourceEvidence,
  type SessionResourceKind,
  type SessionResourceRecord,
  type SessionResourceRecordPage,
  type SessionResourceStatus,
} from './session-resources.ts'
import {
  encodeProjectOutputCursor,
  type ProjectOutputCursor,
  type ProjectOutputPosition,
  type ProjectOutputRecord,
  type ProjectOutputRecordPage,
} from './project-outputs.ts'
import type {
  AssetStatus,
  BindingScope,
  GrantReason,
  SpaceAsset,
  SpaceAssetView,
  SpaceBinding,
  SpaceCommitResult,
  SpaceContent,
  SpaceFolder,
  SpaceImpact,
  SpaceOrigin,
  SpacePage,
  SpaceQuota,
  SpaceSource,
  SpaceUpload,
  SpaceVersionView,
} from './types.ts'

/** One upload row including the received-body facts the service needs. */
export interface UploadRow extends SpaceUpload {
  /** Bytes actually received, or null before the body arrived. */
  readonly receivedSize: number | null
  /** Blob id the commit must move; throws when no body was received. */
  readonly blobIdForCommit: () => string
}

/** Filters accepted by the asset listing. */
export interface AssetListFilter {
  readonly q?: string | undefined
  readonly source?: SpaceSource | undefined
  /** `image`, `text`, `pdf`, `archive`, or `other`. */
  readonly type?: string | undefined
  readonly folderId?: string | undefined
  readonly favorite?: boolean | undefined
  readonly status?: AssetStatus | undefined
}

/** One run input manifest row. */
export interface RunInputRow {
  readonly alias: string
  readonly versionId: string
  readonly name: string
  readonly mime: string
  readonly sha256: string
  readonly size: number
  readonly grantReasons: readonly GrantReason[]
}

/** Facts recorded when one upload body has been received. */
export interface ReceivedUpload {
  readonly size: number
  readonly sha256: string
  readonly blobId: string
}

/** Options of a commit call. */
export interface CommitUploadOptions {
  /** Idempotency key supplied by the browser; absent for a first attempt. */
  readonly idempotencyKey?: string | undefined
}

/** One durable delivery-archival row. */
export interface OutboxRow {
  readonly ownerId: string
  readonly eventKey: string
  readonly sessionId: string
  readonly seq: number
  readonly itemIndex: number
  readonly snapshotId: string
  readonly blobId: string
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly sha256: string
  readonly folderId: string
  readonly source: SpaceSource
  readonly assetId: string | null
  readonly versionId: string | null
  readonly state: string
  readonly attempts: number
  readonly retryAt: string | null
  readonly leaseUntil: string | null
  readonly lastError: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** One idempotency record. */
export interface IdempotencyRecord {
  readonly requestHash: string
  readonly resultId: string | null
  readonly state: string
}

/** Read one text column, failing loudly when a row violates the schema. */
function text(row: SqlRow, column: string): string {
  const value = row[column]
  if (typeof value !== 'string') throw new Error(`space row column ${column} is not text`)
  return value
}

/** Read one nullable text column. */
function optionalText(row: SqlRow, column: string): string | null {
  const value = row[column]
  return typeof value === 'string' ? value : null
}

/** Read one integer column from either driver. */
function integer(row: SqlRow, column: string): number {
  const value = row[column]
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value)
  throw new Error(`space row column ${column} is not an integer`)
}

/** Read one boolean column stored as an integer. */
function flag(row: SqlRow, column: string): boolean {
  return integer(row, column) !== 0
}

/** One numeric column that may be absent. */
function optionalInteger(row: SqlRow, column: string): number | null {
  const value = row[column]
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  return null
}

/** Read one status string, defaulting unknown values to `unavailable`. */
function statusOf(value: string | null): SessionResourceStatus {
  switch (value) {
    case 'pending': case 'copying': case 'ready': case 'retryable': case 'failed': case 'unavailable': case 'revoked':
      return value
    default:
      return 'unavailable'
  }
}

/**
 * Map one delivery outbox row to an output record.
 * @param row - joined outbox and asset row.
 * @param sessionId - trusted conversation id.
 * @returns the grouped output record.
 */
function mapSessionOutput(row: SqlRow, sessionId: string): SessionResourceRecord {
  const state = statusOf(optionalText(row, 'state'))
  const versionId = optionalText(row, 'version_id')
  const assetStatus = optionalText(row, 'asset_status')
  const status: SessionResourceStatus = state === 'ready'
    ? versionId === null || assetStatus !== 'ready' ? 'unavailable' : 'ready'
    : state
  return {
    role: 'output',
    resourceKey: text(row, 'event_key'),
    kind: 'delivery',
    versionId,
    assetId: optionalText(row, 'asset_id'),
    name: text(row, 'name'),
    mime: text(row, 'mime'),
    size: optionalInteger(row, 'size'),
    sha256: optionalText(row, 'sha256'),
    status,
    createdAt: text(row, 'created_at'),
    origin: { sessionId, eventSeq: integer(row, 'seq'), itemIndex: integer(row, 'item_index') },
  }
}

/**
 * Map one grouped source row to a source record.
 * @param row - grouped evidence row joined with asset and version facts.
 * @param sessionId - trusted conversation id.
 * @returns the grouped source record.
 */
function mapSessionSource(row: SqlRow, sessionId: string): SessionResourceRecord {
  const versionId = optionalText(row, 'version_id')
  const uploaded = integer(row, 'uploaded_count')
  const submitted = integer(row, 'submitted_count')
  const prepared = integer(row, 'prepared_count')
  const kind: SessionResourceKind = prepared > 0 && submitted === 0 && uploaded === 0
    ? 'project-prepared'
    : submitted > 0 ? 'selection' : 'chat'
  const assetStatus = optionalText(row, 'asset_status')
  const versionSha = optionalText(row, 'version_sha')
  const status: SessionResourceStatus = versionId === null
    ? statusOf(optionalText(row, 'pending_state'))
    : assetStatus === 'trashed' || (assetStatus === null && versionSha === null) ? 'unavailable' : 'ready'
  const originSeq = optionalInteger(row, 'origin_seq')
  const name = optionalText(row, 'snap_name') ?? optionalText(row, 'asset_name') ?? ''
  const mime = optionalText(row, 'snap_mime') ?? optionalText(row, 'version_mime') ?? 'application/octet-stream'
  const size = optionalInteger(row, 'snap_size') ?? optionalInteger(row, 'version_size')
  const sha256 = optionalText(row, 'snap_sha') ?? versionSha
  return {
    role: 'source',
    resourceKey: text(row, 'resource_key'),
    kind,
    versionId,
    assetId: optionalText(row, 'asset_id') ?? optionalText(row, 'version_asset_id'),
    name,
    mime,
    size,
    sha256,
    status,
    createdAt: text(row, 'created_at'),
    ...(originSeq === null ? {} : { origin: { sessionId, eventSeq: originSeq, itemIndex: optionalInteger(row, 'origin_index') ?? 0 } }),
    evidence: evidenceOfSession(row),
  }
}

/**
 * Map one grouped draft-selection row to a draft source record.
 * @param row - grouped selection row joined with asset and version facts.
 * @returns the draft record; it carries no evidence until a run consumes it.
 */
function mapSessionDraft(row: SqlRow): SessionResourceRecord {
  const assetStatus = optionalText(row, 'asset_status')
  return {
    role: 'source',
    resourceKey: text(row, 'resource_key'),
    kind: 'selection',
    versionId: text(row, 'resource_key'),
    assetId: optionalText(row, 'asset_id'),
    name: optionalText(row, 'asset_name') ?? '',
    mime: optionalText(row, 'version_mime') ?? 'application/octet-stream',
    size: optionalInteger(row, 'version_size'),
    sha256: optionalText(row, 'version_sha'),
    status: assetStatus === 'trashed' ? 'unavailable' : 'pending',
    createdAt: text(row, 'created_at'),
    evidence: [],
  }
}

/** Parse the JSON evidence aggregate of one grouped source row. */
function evidenceOfSession(row: SqlRow): SessionResourceEvidence[] {
  const raw = optionalText(row, 'evidence_json')
  if (raw === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    void error
    return []
  }
  if (!Array.isArray(parsed)) return []
  const evidence: SessionResourceEvidence[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const kind = record['kind']
    const at = record['at']
    const runId = record['runId']
    if (kind !== 'uploaded' && kind !== 'submitted' && kind !== 'prepared') continue
    if (typeof at !== 'string') continue
    evidence.push({ kind, at, ...(typeof runId === 'string' && runId !== '' ? { runId } : {}) })
  }
  return evidence.sort((left, right) => left.at.localeCompare(right.at))
}

/** Encode one opaque pagination cursor. */
function encodeCursor(ownerId: string, filterKey: string, updatedAt: string, id: string): string {
  const payload = JSON.stringify({ o: createHash('sha256').update(ownerId).digest('hex').slice(0, 16), f: filterKey, t: updatedAt, i: id })
  return Buffer.from(payload, 'utf8').toString('base64url')
}

/** Decode one pagination cursor and prove it belongs to this owner and filter. */
function decodeCursor(ownerId: string, filterKey: string, cursor: string): { updatedAt: string; id: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new SpaceError('invalid-request', 400, 'The list cursor is not valid.')
  }
  if (typeof parsed !== 'object' || parsed === null) throw new SpaceError('invalid-request', 400, 'The list cursor is not valid.')
  const record = parsed as Readonly<Record<string, unknown>>
  const ownerFingerprint = createHash('sha256').update(ownerId).digest('hex').slice(0, 16)
  if (record['o'] !== ownerFingerprint || record['f'] !== filterKey) {
    throw new SpaceError('invalid-request', 400, 'The list cursor does not belong to this query.')
  }
  if (typeof record['t'] !== 'string' || typeof record['i'] !== 'string') {
    throw new SpaceError('invalid-request', 400, 'The list cursor is not valid.')
  }
  return { updatedAt: record['t'], id: record['i'] }
}

/**
 * Normalize a user-visible name for uniqueness checks.
 * @param name - raw name.
 * @returns the trimmed, NFC-normalized, lower-cased name.
 */
export function normalizeName(name: string): string {
  return name.trim().normalize('NFC').toLowerCase()
}

/**
 * Validate a user-visible asset or folder name.
 * @param name - raw name.
 * @returns the trimmed name.
 * @throws {SpaceError} `invalid-name` when the name is empty, too long, or contains a control or path character.
 */
export function validateName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.length > 255) throw new SpaceError('invalid-name', 422, 'The name must be between 1 and 255 characters.')
  if (/[\u0000-\u001f\u007f/\\]/.test(trimmed)) throw new SpaceError('invalid-name', 422, 'The name may not contain control characters or path separators.')
  if (trimmed === '.' || trimmed === '..') throw new SpaceError('invalid-name', 422, 'The name is reserved.')
  return trimmed
}

/** Relational asset store. */
/** One keyset position of a grouped session-resource page. */
export interface SessionResourcePosition {
  readonly createdAt: string
  readonly key: string
}

/**
 * Union of the trusted evidence that makes a version a conversation source.
 *
 * Six parameters: owner and conversation for chat archives, session bindings,
 * and run-input manifests. Chat rows keep their own event coordinates so an
 * unarchived upload is still an independent pending row; archived rows group by
 * version when the same version is also bound or prepared.
 */
const SOURCE_EVIDENCE_SQL = `
  SELECT o.version_id AS version_id, 'event:' || o.event_key AS pending_key, 'uploaded' AS evidence_kind,
         o.created_at AS at, NULL AS run_id, o.seq AS origin_seq, o.item_index AS origin_index,
         o.name AS snap_name, o.mime AS snap_mime, o.size AS snap_size, o.sha256 AS snap_sha,
         o.state AS snap_state, o.asset_id AS asset_id
  FROM space_outbox o
  WHERE o.owner_id = ? AND o.session_id = ? AND o.source = 'chat'
  UNION ALL
  SELECT b.version_id, NULL, 'submitted', b.created_at, NULL, NULL, NULL,
         NULL, NULL, NULL, NULL, 'ready', b.asset_id
  FROM space_bindings b
  WHERE b.owner_id = ? AND b.scope_kind = 'session' AND b.scope_id = ? AND b.revoked_at IS NULL
  UNION ALL
  SELECT ri.version_id, NULL, 'prepared', r.created_at, r.run_id, NULL, NULL,
         ri.name, ri.mime, ri.size, ri.sha256, 'ready', NULL
  FROM space_run_inputs ri
  JOIN space_runs r ON r.owner_id = ri.owner_id AND r.run_id = ri.run_id
  WHERE r.owner_id = ? AND r.session_id = ?`

/** One page of grouped conversation sources; joins fixed versions and asset state. */
const SOURCE_PAGE_SQL = `
  WITH evidence AS (${SOURCE_EVIDENCE_SQL}),
  grouped AS (
    SELECT COALESCE(e.version_id, e.pending_key) AS resource_key,
           MAX(e.version_id) AS version_id,
           MIN(e.at) AS created_at,
           MAX(e.snap_name) AS snap_name,
           MAX(e.snap_mime) AS snap_mime,
           MAX(e.snap_size) AS snap_size,
           MAX(e.snap_sha) AS snap_sha,
           MAX(e.asset_id) AS asset_id,
           SUM(CASE WHEN e.evidence_kind = 'uploaded' THEN 1 ELSE 0 END) AS uploaded_count,
           SUM(CASE WHEN e.evidence_kind = 'submitted' THEN 1 ELSE 0 END) AS submitted_count,
           SUM(CASE WHEN e.evidence_kind = 'prepared' THEN 1 ELSE 0 END) AS prepared_count,
           MAX(CASE WHEN e.evidence_kind = 'uploaded' THEN e.origin_seq END) AS origin_seq,
           MAX(CASE WHEN e.evidence_kind = 'uploaded' THEN e.origin_index END) AS origin_index,
           MAX(CASE WHEN e.evidence_kind = 'uploaded' THEN e.snap_state END) AS pending_state,
           json_group_array(json_object('kind', e.evidence_kind, 'at', e.at, 'runId', e.run_id)) AS evidence_json
    FROM evidence e
    GROUP BY COALESCE(e.version_id, e.pending_key)
  )
  SELECT g.*, a.name AS asset_name, a.status AS asset_status,
         v.asset_id AS version_asset_id, v.mime AS version_mime, v.size AS version_size, v.sha256 AS version_sha
  FROM grouped g
  LEFT JOIN space_assets a ON a.owner_id = ? AND a.id = g.asset_id
  LEFT JOIN space_versions v ON v.owner_id = ? AND v.id = g.version_id`

/** Count of grouped conversation sources. */
const SOURCE_COUNT_SQL = `
  SELECT COUNT(*) AS count FROM (
    SELECT COALESCE(e.version_id, e.pending_key) AS resource_key
    FROM (${SOURCE_EVIDENCE_SQL}) e
    GROUP BY resource_key
  )`

/** One page of draft selections, grouped by fixed version. */
const DRAFT_PAGE_SQL = `
  WITH grouped AS (
    SELECT version_id AS resource_key, MIN(created_at) AS created_at, MAX(asset_id) AS asset_id
    FROM space_selections
    WHERE owner_id = ? AND session_id = ? AND consumed_at IS NULL AND expires_at > ?
    GROUP BY version_id
  )
  SELECT g.*, a.name AS asset_name, a.status AS asset_status,
         v.mime AS version_mime, v.size AS version_size, v.sha256 AS version_sha
  FROM grouped g
  LEFT JOIN space_assets a ON a.owner_id = ? AND a.id = g.asset_id
  LEFT JOIN space_versions v ON v.owner_id = ? AND v.id = g.resource_key`

export class SpaceStore {
  private readonly database: SyncDatabase
  private readonly quotaLimitBytes: number

  /**
   * @param database - open metadata database.
   * @param quotaLimitBytes - limit applied to a new owner's quota row.
   */
  constructor(database: SyncDatabase, quotaLimitBytes: number) {
    this.database = database
    this.quotaLimitBytes = quotaLimitBytes
  }

  /**
   * Run one callback inside a short transaction.
   * @param callback - statements to execute.
   * @returns the callback result.
   */
  transaction<T>(callback: () => T): T {
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      this.database.exec('COMMIT')
      return result
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * List the owner's folders with their current revisions.
   * @param ownerId - owning user.
   * @returns folder rows ordered by parent and name.
   */
  listFolders(ownerId: string): SpaceFolder[] {
    return this.database
      .prepare('SELECT owner_id, id, parent_id, name, revision, created_at, updated_at FROM space_folders WHERE owner_id = ? ORDER BY parent_id, normalized_name, id')
      .all(ownerId)
      .map(mapFolder)
  }

  /**
   * Create one folder.
   * @param ownerId - owning user.
   * @param input - parent id (empty for root) and display name.
   * @param now - ISO timestamp.
   * @returns the created folder.
   * @throws {SpaceError} `invalid-folder` for a missing parent, `name-conflict` for a sibling with the same normalized name.
   */
  createFolder(ownerId: string, input: { readonly parentId: string; readonly name: string }, now: string): SpaceFolder {
    const name = validateName(input.name)
    if (input.parentId !== '') this.requireFolder(ownerId, input.parentId)
    const id = newResourceId('fld')
    try {
      this.database
        .prepare('INSERT INTO space_folders (owner_id, id, parent_id, name, normalized_name, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
        .run(ownerId, id, input.parentId, name, normalizeName(name), now, now)
    } catch (error) {
      if (isUniqueViolation(error)) throw new SpaceError('name-conflict', 409, 'A folder with this name already exists here.')
      throw error
    }
    return { ownerId, id, parentId: input.parentId, name, revision: 1, createdAt: now, updatedAt: now }
  }

  /**
   * Rename or move one folder.
   * @param ownerId - owning user.
   * @param id - folder id.
   * @param patch - optional new name and/or parent id.
   * @param expectedRevision - revision the caller observed; `undefined` skips the check.
   * @param now - ISO timestamp.
   * @returns the updated folder.
   * @throws {SpaceError} `folder-cycle` when the move would make the folder its own ancestor, `name-conflict` for a sibling name.
   */
  updateFolder(ownerId: string, id: string, patch: { readonly name?: string | undefined; readonly parentId?: string | undefined }, expectedRevision: number | undefined, now: string): SpaceFolder {
    const current = this.requireFolder(ownerId, id)
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new SpaceError('stale-revision', 409, 'The folder changed since this page was loaded.')
    }
    const name = patch.name === undefined ? current.name : validateName(patch.name)
    const parentId = patch.parentId === undefined ? current.parentId : patch.parentId
    if (parentId !== '') {
      if (parentId === id) throw new SpaceError('folder-cycle', 409, 'A folder cannot be its own parent.')
      this.requireFolder(ownerId, parentId)
      if (this.isDescendant(ownerId, parentId, id)) throw new SpaceError('folder-cycle', 409, 'A folder cannot be moved below itself.')
    }
    const revision = current.revision + 1
    try {
      const result = this.database
        .prepare('UPDATE space_folders SET name = ?, normalized_name = ?, parent_id = ?, revision = ?, updated_at = ? WHERE owner_id = ? AND id = ? AND revision = ?')
        .run(name, normalizeName(name), parentId, revision, now, ownerId, id, current.revision)
      if (result.changes !== 1) throw new SpaceError('stale-revision', 409, 'The folder changed since this page was loaded.')
    } catch (error) {
      if (isUniqueViolation(error)) throw new SpaceError('name-conflict', 409, 'A folder with this name already exists here.')
      throw error
    }
    return { ...current, name, parentId, revision, updatedAt: now }
  }

  /**
   * Delete an empty folder.
   * @param ownerId - owning user.
   * @param id - folder id.
   * @throws {SpaceError} `folder-not-empty` when it still contains a folder or an untrashed asset.
   */
  deleteFolder(ownerId: string, id: string): void {
    this.requireFolder(ownerId, id)
    const child = this.database.prepare('SELECT COUNT(*) AS count FROM space_folders WHERE owner_id = ? AND parent_id = ?').get(ownerId, id)
    const assets = this.database.prepare("SELECT COUNT(*) AS count FROM space_assets WHERE owner_id = ? AND folder_id = ? AND status = 'ready'").get(ownerId, id)
    if (integer(child ?? {}, 'count') > 0 || integer(assets ?? {}, 'count') > 0) {
      throw new SpaceError('folder-not-empty', 409, 'Move or delete the contents of this folder first.')
    }
    this.database.prepare('DELETE FROM space_folders WHERE owner_id = ? AND id = ?').run(ownerId, id)
  }

  /**
   * List assets with filters and an opaque cursor.
   * @param ownerId - owning user.
   * @param filter - name, source, type, folder, favorite, and status filters.
   * @param limit - page size already validated by the caller.
   * @param cursor - opaque cursor from the previous page, or undefined.
   * @returns one ordered page.
   */
  listAssets(ownerId: string, filter: AssetListFilter, limit: number, cursor: string | undefined): SpacePage<SpaceAssetView> {
    const filterKey = createHash('sha256').update(JSON.stringify(filter)).digest('hex').slice(0, 16)
    const status = filter.status ?? 'ready'
    const clauses: string[] = ['a.owner_id = ?', 'a.status = ?']
    const params: (string | number)[] = [ownerId, status]
    if (filter.folderId !== undefined) {
      clauses.push('a.folder_id = ?')
      params.push(filter.folderId)
    }
    if (filter.source !== undefined) {
      clauses.push('a.source = ?')
      params.push(filter.source)
    }
    if (filter.favorite !== undefined) {
      clauses.push('a.favorite = ?')
      params.push(filter.favorite ? 1 : 0)
    }
    if (filter.q !== undefined && filter.q.trim() !== '') {
      clauses.push("LOWER(a.name) LIKE ? ESCAPE '\\'")
      params.push(`%${escapeLike(normalizeName(filter.q))}%`)
    }
    if (filter.type !== undefined) {
      const condition = typeCondition(filter.type)
      if (condition !== undefined) clauses.push(condition)
    }
    if (cursor !== undefined) {
      const decoded = decodeCursor(ownerId, filterKey, cursor)
      clauses.push('(a.updated_at < ? OR (a.updated_at = ? AND a.id < ?))')
      params.push(decoded.updatedAt, decoded.updatedAt, decoded.id)
    }
    const rows = this.database
      .prepare(
        `SELECT a.owner_id, a.id, a.folder_id, a.name, a.source, a.current_version_id, a.status, a.favorite, a.revision, a.created_at, a.updated_at, a.deleted_at,
                v.id AS version_id, v.ordinal, v.size, v.mime, v.sha256, v.created_at AS version_created_at
           FROM space_assets a
           JOIN space_versions v ON v.owner_id = a.owner_id AND v.id = a.current_version_id
          WHERE ${clauses.join(' AND ')}
          ORDER BY a.updated_at DESC, a.id DESC
          LIMIT ?`,
      )
      .all(...params, limit + 1)
    const page = rows.slice(0, limit).map(mapAssetView)
    const next = rows.length > limit && page.length > 0
      ? encodeCursor(ownerId, filterKey, page[page.length - 1]!.updatedAt, page[page.length - 1]!.id)
      : null
    return { items: page, nextCursor: next }
  }

  /**
   * Read one asset, refusing another owner's id with the same 404 as a missing asset.
   * @param ownerId - owning user.
   * @param id - asset id.
   * @returns the asset row.
   */
  requireAsset(ownerId: string, id: string): SpaceAsset {
    const row = this.database
      .prepare('SELECT owner_id, id, folder_id, name, source, current_version_id, status, favorite, revision, created_at, updated_at, deleted_at FROM space_assets WHERE owner_id = ? AND id = ?')
      .get(ownerId, id)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The asset does not exist.')
    return mapAsset(row)
  }

  /**
   * Read one asset with its current version for detail pages.
   * @param ownerId - owning user.
   * @param id - asset id.
   * @returns the view row.
   */
  assetView(ownerId: string, id: string): SpaceAssetView {
    const row = this.database
      .prepare(
        `SELECT a.owner_id, a.id, a.folder_id, a.name, a.source, a.current_version_id, a.status, a.favorite, a.revision, a.created_at, a.updated_at, a.deleted_at,
                v.id AS version_id, v.ordinal, v.size, v.mime, v.sha256, v.created_at AS version_created_at
           FROM space_assets a
           JOIN space_versions v ON v.owner_id = a.owner_id AND v.id = a.current_version_id
          WHERE a.owner_id = ? AND a.id = ?`,
      )
      .get(ownerId, id)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The asset does not exist.')
    return mapAssetView(row)
  }

  /**
   * List every version of one asset, newest first.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns version rows.
   */
  listVersions(ownerId: string, assetId: string): SpaceVersionView[] {
    this.requireAsset(ownerId, assetId)
    return this.database
      .prepare('SELECT id, ordinal, size, mime, sha256, created_at FROM space_versions WHERE owner_id = ? AND asset_id = ? ORDER BY ordinal DESC')
      .all(ownerId, assetId)
      .map(row => ({
        id: text(row, 'id'),
        ordinal: integer(row, 'ordinal'),
        size: integer(row, 'size'),
        mime: text(row, 'mime'),
        sha256: text(row, 'sha256'),
        createdAt: text(row, 'created_at'),
      }))
  }

  /**
   * Rename, move, or favorite one asset without touching its bytes.
   * @param ownerId - owning user.
   * @param id - asset id.
   * @param patch - fields to change.
   * @param expectedRevision - revision the caller observed; `undefined` skips the check.
   * @param now - ISO timestamp.
   * @returns the updated view.
   */
  updateAsset(ownerId: string, id: string, patch: { readonly name?: string | undefined; readonly folderId?: string | undefined; readonly favorite?: boolean | undefined }, expectedRevision: number | undefined, now: string): SpaceAssetView {
    const current = this.requireAsset(ownerId, id)
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new SpaceError('stale-revision', 409, 'The asset changed since this page was loaded.')
    }
    const name = patch.name === undefined ? current.name : validateName(patch.name)
    const folderId = patch.folderId === undefined ? current.folderId : patch.folderId
    if (folderId !== '') this.requireFolder(ownerId, folderId)
    const favorite = patch.favorite === undefined ? current.favorite : patch.favorite
    const revision = current.revision + 1
    const result = this.database
      .prepare('UPDATE space_assets SET name = ?, normalized_name = ?, folder_id = ?, favorite = ?, revision = ?, updated_at = ? WHERE owner_id = ? AND id = ? AND revision = ?')
      .run(name, normalizeName(name), folderId, favorite ? 1 : 0, revision, now, ownerId, id, current.revision)
    if (result.changes !== 1) throw new SpaceError('stale-revision', 409, 'The asset changed since this page was loaded.')
    return this.assetView(ownerId, id)
  }

  /**
   * Read the active bindings of one asset.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns the impact report shown before a delete.
   */
  impact(ownerId: string, assetId: string): SpaceImpact {
    const asset = this.requireAsset(ownerId, assetId)
    const bindings = this.database
      .prepare('SELECT id, scope_kind, scope_id FROM space_bindings WHERE owner_id = ? AND asset_id = ? AND revoked_at IS NULL ORDER BY scope_kind, scope_id')
      .all(ownerId, assetId)
    return {
      assetId,
      name: asset.name,
      projectBindings: bindings.filter(row => text(row, 'scope_kind') === 'project').map(row => ({ id: text(row, 'id'), scopeId: text(row, 'scope_id') })),
      sessionBindings: bindings.filter(row => text(row, 'scope_kind') === 'session').map(row => ({ id: text(row, 'id'), scopeId: text(row, 'scope_id') })),
      revision: asset.revision,
    }
  }

  /**
   * Move one asset to the trash, optionally revoking every active binding.
   * @param ownerId - owning user.
   * @param id - asset id.
   * @param options - confirm the shown impact revision and whether to detach references.
   * @param now - ISO timestamp.
   * @returns the number of revoked bindings.
   * @throws {SpaceError} `asset-in-use` while references remain and detach was not confirmed, `stale-revision` when the impact changed.
   */
  trashAsset(ownerId: string, id: string, options: { readonly impactRevision?: number | undefined; readonly detach: boolean }, now: string): number {
    const current = this.requireAsset(ownerId, id)
    if (current.status === 'trashed') return 0
    return this.transaction(() => {
      const active = this.database
        .prepare('SELECT COUNT(*) AS count FROM space_bindings WHERE owner_id = ? AND asset_id = ? AND revoked_at IS NULL')
        .get(ownerId, id)
      const count = integer(active ?? {}, 'count')
      if (count > 0) {
        if (!options.detach) throw new SpaceError('asset-in-use', 409, 'The asset is still referenced by a project or conversation.', { references: count })
        if (options.impactRevision !== undefined && options.impactRevision !== current.revision) {
          throw new SpaceError('stale-revision', 409, 'The references changed since the impact was shown.')
        }
        this.database.prepare('UPDATE space_bindings SET revoked_at = ?, revision = revision + 1 WHERE owner_id = ? AND asset_id = ? AND revoked_at IS NULL').run(now, ownerId, id)
      }
      this.database
        .prepare("UPDATE space_assets SET status = 'trashed', deleted_at = ?, revision = revision + 1, updated_at = ? WHERE owner_id = ? AND id = ?")
        .run(now, now, ownerId, id)
      return count
    })
  }

  /**
   * Restore one trashed asset to its folder, or to the root when the folder is gone.
   * @param ownerId - owning user.
   * @param id - asset id.
   * @param now - ISO timestamp.
   * @returns the restored view.
   */
  restoreAsset(ownerId: string, id: string, now: string): SpaceAssetView {
    const current = this.requireAsset(ownerId, id)
    if (current.status === 'ready') return this.assetView(ownerId, id)
    const folderExists = current.folderId !== '' && this.folderExists(ownerId, current.folderId)
    this.database
      .prepare("UPDATE space_assets SET status = 'ready', deleted_at = NULL, folder_id = ?, revision = revision + 1, updated_at = ? WHERE owner_id = ? AND id = ?")
      .run(folderExists ? current.folderId : '', now, ownerId, id)
    return this.assetView(ownerId, id)
  }

  /**
   * List trashed assets whose retention expired and that no active binding references.
   * @param cutoff - ISO timestamp before which a trashed asset may be purged.
   * @param limit - largest batch the sweep processes at once.
   * @returns owner and asset ids.
   */
  purgeableAssets(cutoff: string, limit: number): { readonly ownerId: string; readonly id: string }[] {
    return this.database
      .prepare(
        `SELECT a.owner_id, a.id FROM space_assets a
          WHERE a.status = 'trashed' AND a.deleted_at IS NOT NULL AND a.deleted_at <= ?
            AND NOT EXISTS (SELECT 1 FROM space_bindings b WHERE b.owner_id = a.owner_id AND b.asset_id = a.id AND b.revoked_at IS NULL)
          ORDER BY a.deleted_at LIMIT ?`,
      )
      .all(cutoff, limit)
      .map(row => ({ ownerId: text(row, 'owner_id'), id: text(row, 'id') }))
  }

  /**
   * List the versions of one asset with the object each one holds.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns version id, blob id, and size.
   */
  versionsOfAsset(ownerId: string, assetId: string): { readonly id: string; readonly blobId: string; readonly size: number }[] {
    return this.database
      .prepare('SELECT id, blob_id, size FROM space_versions WHERE owner_id = ? AND asset_id = ? ORDER BY ordinal')
      .all(ownerId, assetId)
      .map(row => ({ id: text(row, 'id'), blobId: text(row, 'blob_id'), size: integer(row, 'size') }))
  }

  /**
   * Delete one trashed asset and its metadata after its objects were removed.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns the bytes released from the quota.
   */
  purgeAsset(ownerId: string, assetId: string): number {
    return this.transaction(() => {
      const versions = this.versionsOfAsset(ownerId, assetId)
      const bytes = versions.reduce((total, version) => total + version.size, 0)
      this.database.prepare('DELETE FROM space_origins WHERE owner_id = ? AND version_id IN (SELECT id FROM space_versions WHERE owner_id = ? AND asset_id = ?)').run(ownerId, ownerId, assetId)
      this.database.prepare('DELETE FROM space_versions WHERE owner_id = ? AND asset_id = ?').run(ownerId, assetId)
      this.database.prepare('DELETE FROM space_bindings WHERE owner_id = ? AND asset_id = ?').run(ownerId, assetId)
      this.database.prepare('DELETE FROM space_blobs WHERE owner_id = ? AND id IN (SELECT blob_id FROM space_versions WHERE owner_id = ? AND asset_id = ?)').run(ownerId, ownerId, assetId)
      this.database.prepare('DELETE FROM space_assets WHERE owner_id = ? AND id = ?').run(ownerId, assetId)
      return bytes
    })
  }

  /**
   * List every blob a committed object may belong to.
   * @returns owner and blob id pairs.
   */
  knownBlobs(): { readonly ownerId: string; readonly blobId: string }[] {
    return this.database
      .prepare('SELECT owner_id, id FROM space_blobs')
      .all()
      .map(row => ({ ownerId: text(row, 'owner_id'), blobId: text(row, 'id') }))
  }

  /**
   * List the ids of uploads that have not reached a terminal state.
   * @returns open upload ids.
   */
  liveUploadIds(): string[] {
    return this.database
      .prepare("SELECT id FROM space_uploads WHERE state = 'open'")
      .all()
      .map(row => text(row, 'id'))
  }

  /**
   * Resolve the version and blob of one asset-conversation read.
   * @param ownerId - owning user.
   * @param versionId - version id.
   * @returns the content facts including the absolute object path inputs.
   * @throws {SpaceError} `not-found` when the version is not this owner's, `not-ready` when the asset is trashed.
   */
  content(ownerId: string, versionId: string): SpaceContent & { readonly blobId: string } {
    const row = this.database
      .prepare(
        `SELECT v.id, v.blob_id, v.sha256, v.size, v.mime, a.name, a.status
           FROM space_versions v
           JOIN space_assets a ON a.owner_id = v.owner_id AND a.id = v.asset_id
          WHERE v.owner_id = ? AND v.id = ?`,
      )
      .get(ownerId, versionId)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The version does not exist.')
    if (text(row, 'status') !== 'ready') throw new SpaceError('not-ready', 409, 'The asset is in the trash.')
    return {
      versionId: text(row, 'id'),
      name: text(row, 'name'),
      mime: text(row, 'mime'),
      size: integer(row, 'size'),
      sha256: text(row, 'sha256'),
      blobId: text(row, 'blob_id'),
      objectPath: '',
      inline: false,
    }
  }

  /**
   * Count the active bindings of one asset.
   * @param ownerId - owning user.
   * @param assetId - asset id.
   * @returns the number of active project and session references.
   */
  activeBindingCount(ownerId: string, assetId: string): number {
    const row = this.database
      .prepare('SELECT COUNT(*) AS count FROM space_bindings WHERE owner_id = ? AND asset_id = ? AND revoked_at IS NULL')
      .get(ownerId, assetId)
    return integer(row ?? {}, 'count')
  }

  /**
   * Bind one fixed version to a project, switching the project's version when the asset is already bound.
   * @param ownerId - owning user.
   * @param input - project id, asset id, version id, and the granting actor.
   * @param now - ISO timestamp.
   * @returns the active binding.
   */
  bindProject(ownerId: string, input: { readonly projectId: string; readonly assetId: string; readonly versionId: string; readonly grantedBy: string }, now: string): SpaceBinding {
    const asset = this.requireAsset(ownerId, input.assetId)
    if (asset.status !== 'ready') throw new SpaceError('not-ready', 409, 'The asset is in the trash.')
    this.requireVersionOfAsset(ownerId, input.assetId, input.versionId)
    return this.transaction(() => {
      const existing = this.database
        .prepare("SELECT * FROM space_bindings WHERE owner_id = ? AND scope_kind = 'project' AND scope_id = ? AND asset_id = ? AND revoked_at IS NULL")
        .get(ownerId, input.projectId, input.assetId)
      if (existing !== undefined) {
        if (text(existing, 'version_id') === input.versionId) return mapBinding(existing)
        const revision = integer(existing, 'revision') + 1
        this.database
          .prepare('UPDATE space_bindings SET version_id = ?, revision = ?, granted_by = ? WHERE owner_id = ? AND id = ?')
          .run(input.versionId, revision, input.grantedBy, ownerId, text(existing, 'id'))
        return { ...mapBinding(existing), versionId: input.versionId, grantedBy: input.grantedBy, revision }
      }
      const id = newResourceId('bnd')
      this.database
        .prepare("INSERT INTO space_bindings (owner_id, id, scope_kind, scope_id, asset_id, version_id, granted_by, revoked_at, revision, created_at) VALUES (?, ?, 'project', ?, ?, ?, ?, NULL, 1, ?)")
        .run(ownerId, id, input.projectId, input.assetId, input.versionId, input.grantedBy, now)
      return {
        ownerId,
        id,
        scopeKind: 'project' as const,
        scopeId: input.projectId,
        assetId: input.assetId,
        versionId: input.versionId,
        grantedBy: input.grantedBy,
        revokedAt: null,
        revision: 1,
        createdAt: now,
      }
    })
  }

  /**
   * Bind one version to one conversation; the same version is never bound twice.
   * @param ownerId - owning user.
   * @param input - session id, asset id, version id, and the granting actor.
   * @param now - ISO timestamp.
   * @returns the active binding.
   */
  bindSession(ownerId: string, input: { readonly sessionId: string; readonly assetId: string; readonly versionId: string; readonly grantedBy: string }, now: string): SpaceBinding {
    const asset = this.requireAsset(ownerId, input.assetId)
    if (asset.status !== 'ready') throw new SpaceError('not-ready', 409, 'The asset is in the trash.')
    this.requireVersionOfAsset(ownerId, input.assetId, input.versionId)
    return this.transaction(() => {
      const existing = this.database
        .prepare("SELECT * FROM space_bindings WHERE owner_id = ? AND scope_kind = 'session' AND scope_id = ? AND version_id = ? AND revoked_at IS NULL")
        .get(ownerId, input.sessionId, input.versionId)
      if (existing !== undefined) return mapBinding(existing)
      const id = newResourceId('bnd')
      this.database
        .prepare("INSERT INTO space_bindings (owner_id, id, scope_kind, scope_id, asset_id, version_id, granted_by, revoked_at, revision, created_at) VALUES (?, ?, 'session', ?, ?, ?, ?, NULL, 1, ?)")
        .run(ownerId, id, input.sessionId, input.assetId, input.versionId, input.grantedBy, now)
      return {
        ownerId,
        id,
        scopeKind: 'session' as const,
        scopeId: input.sessionId,
        assetId: input.assetId,
        versionId: input.versionId,
        grantedBy: input.grantedBy,
        revokedAt: null,
        revision: 1,
        createdAt: now,
      }
    })
  }

  /**
   * List active bindings of one scope.
   * @param ownerId - owning user.
   * @param scopeKind - project or session.
   * @param scopeId - project or session id.
   * @returns active bindings ordered by creation time.
   */
  listBindings(ownerId: string, scopeKind: BindingScope, scopeId: string): SpaceBinding[] {
    return this.database
      .prepare('SELECT * FROM space_bindings WHERE owner_id = ? AND scope_kind = ? AND scope_id = ? AND revoked_at IS NULL ORDER BY created_at, id')
      .all(ownerId, scopeKind, scopeId)
      .map(mapBinding)
  }

  /**
   * List one conversation's formal deliveries as output rows, newest archival
   * event last so the page order is chronological.
   * @param ownerId - owning user.
   * @param sessionId - conversation id already resolved by the trusted scope.
   * @param limit - largest page.
   * @param after - last row of the previous page, or undefined for the first page.
   * @returns one grouped output page.
   */
  sessionOutputs(ownerId: string, sessionId: string, limit: number, after: SessionResourcePosition | undefined): SessionResourceRecordPage {
    const rows = this.database
      .prepare(
        `SELECT o.event_key AS resource_key, o.event_key, o.seq, o.item_index, o.name, o.mime, o.size, o.sha256, o.state,
                o.asset_id, o.version_id, o.created_at, a.status AS asset_status
         FROM space_outbox o
         LEFT JOIN space_assets a ON a.owner_id = o.owner_id AND a.id = o.asset_id
         WHERE o.owner_id = ? AND o.session_id = ? AND o.source = 'delivery'
           AND (? IS NULL OR o.created_at > ? OR (o.created_at = ? AND o.event_key > ?))
         ORDER BY o.created_at, o.event_key
         LIMIT ?`,
      )
      .all(ownerId, sessionId, after?.createdAt ?? null, after?.createdAt ?? '', after?.createdAt ?? '', after?.key ?? '', limit + 1)
    return this.sessionRecordPage(rows, limit, ownerId, sessionId, 'output', row => mapSessionOutput(row, sessionId))
  }

  /**
   * List formal outputs of the conversations accounted to one trusted project,
   * newest archival event first.
   *
   * The caller resolves the project and its current conversation ids guardedly;
   * this query only reads rows whose owner and session both pass that resolution.
   * @param ownerId - owning user.
   * @param projectId - trusted project identity encoded into the continuation cursor.
   * @param sessionIds - conversations the Host currently accounts to the project.
   * @param limit - largest page.
   * @param after - last row of the previous page, or undefined for the first page.
   * @returns one project-output page and its opaque continuation cursor.
   */
  projectOutputs(
    ownerId: string,
    projectId: string,
    sessionIds: readonly string[],
    limit: number,
    after: ProjectOutputPosition | undefined,
  ): ProjectOutputRecordPage {
    if (sessionIds.length === 0) return { items: [], nextCursor: null }
    const placeholders = sessionIds.map(() => '?').join(', ')
    const rows = this.database
      .prepare(
        `SELECT o.session_id, o.event_key AS resource_key, o.event_key, o.seq, o.item_index, o.name, o.mime, o.size, o.sha256, o.state,
                o.asset_id, o.version_id, o.created_at, a.status AS asset_status
         FROM space_outbox o
         LEFT JOIN space_assets a ON a.owner_id = o.owner_id AND a.id = o.asset_id
         WHERE o.owner_id = ? AND o.source = 'delivery' AND o.session_id IN (${placeholders})
           AND (? IS NULL OR o.created_at < ? OR (o.created_at = ? AND o.event_key < ?))
         ORDER BY o.created_at DESC, o.event_key DESC
         LIMIT ?`,
      )
      .all(
        ownerId,
        ...sessionIds,
        after?.createdAt ?? null, after?.createdAt ?? '', after?.createdAt ?? '', after?.key ?? '',
        limit + 1,
      )
    const page = rows.slice(0, limit)
    const items: ProjectOutputRecord[] = page.map(row => {
      const sessionId = text(row, 'session_id')
      return { ...mapSessionOutput(row, sessionId), sessionId }
    })
    const last = items[items.length - 1]
    if (rows.length <= limit || last === undefined) return { items, nextCursor: null }
    const cursor: ProjectOutputCursor = { ownerId, projectId, createdAt: last.createdAt, key: last.resourceKey }
    return { items, nextCursor: encodeProjectOutputCursor(cursor) }
  }

  /**
   * List one conversation's sources: chat uploads, explicit session bindings,
   * and prepared run inputs, grouped by fixed version.
   * @param ownerId - owning user.
   * @param sessionId - conversation id already resolved by the trusted scope.
   * @param limit - largest page.
   * @param after - last row of the previous page, or undefined for the first page.
   * @returns one grouped source page.
   */
  sessionSources(ownerId: string, sessionId: string, limit: number, after: SessionResourcePosition | undefined): SessionResourceRecordPage {
    const rows = this.database
      .prepare(
        `${SOURCE_PAGE_SQL}
         WHERE (? IS NULL OR g.created_at > ? OR (g.created_at = ? AND g.resource_key > ?))
         ORDER BY g.created_at, g.resource_key
         LIMIT ?`,
      )
      .all(
        ownerId, sessionId, ownerId, sessionId, ownerId, sessionId,
        ownerId, ownerId,
        after?.createdAt ?? null, after?.createdAt ?? '', after?.createdAt ?? '', after?.key ?? '',
        limit + 1,
      )
    return this.sessionRecordPage(rows, limit, ownerId, sessionId, 'source', row => mapSessionSource(row, sessionId))
  }

  /**
   * List one conversation's draft selections, which never count as sources.
   * @param ownerId - owning user.
   * @param sessionId - conversation id already resolved by the trusted scope.
   * @param limit - largest page.
   * @param after - last row of the previous page, or undefined for the first page.
   * @param now - ISO timestamp the draft expiry compares against.
   * @returns one grouped draft page.
   */
  sessionDraftSources(ownerId: string, sessionId: string, limit: number, after: SessionResourcePosition | undefined, now: string): SessionResourceRecordPage {
    const rows = this.database
      .prepare(
        `${DRAFT_PAGE_SQL}
         WHERE (? IS NULL OR g.created_at > ? OR (g.created_at = ? AND g.resource_key > ?))
         ORDER BY g.created_at, g.resource_key
         LIMIT ?`,
      )
      .all(ownerId, sessionId, now, ownerId, ownerId, after?.createdAt ?? null, after?.createdAt ?? '', after?.createdAt ?? '', after?.key ?? '', limit + 1)
    return this.sessionRecordPage(rows, limit, ownerId, sessionId, 'draft', row => mapSessionDraft(row))
  }

  /**
   * Count the grouped rows of each role for one conversation.
   * @param ownerId - owning user.
   * @param sessionId - conversation id already resolved by the trusted scope.
   * @param now - ISO timestamp the draft expiry compares against.
   * @returns the three role counts.
   */
  sessionResourceCounts(ownerId: string, sessionId: string, now: string): SessionResourceCountRecord {
    const outputs = integer(this.database.prepare("SELECT COUNT(*) AS count FROM space_outbox WHERE owner_id = ? AND session_id = ? AND source = 'delivery'").get(ownerId, sessionId) ?? {}, 'count')
    const sources = integer(this.database.prepare(SOURCE_COUNT_SQL).get(ownerId, sessionId, ownerId, sessionId, ownerId, sessionId) ?? {}, 'count')
    const draftSources = integer(this.database.prepare('SELECT COUNT(DISTINCT version_id) AS count FROM space_selections WHERE owner_id = ? AND session_id = ? AND consumed_at IS NULL AND expires_at > ?').get(ownerId, sessionId, now) ?? {}, 'count')
    return { outputs, sources, draftSources }
  }

  /**
   * Report the SQLite query plan of the three page queries.
   *
   * Operations use this to prove the resources listing searches by the existing
   * conversation indexes instead of scanning a user's whole archive.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param now - ISO timestamp the draft expiry compares against.
   * @returns one plan detail list per role query.
   */
  sessionResourceQueryPlan(ownerId: string, sessionId: string, now: string): { readonly outputs: readonly string[]; readonly sources: readonly string[]; readonly drafts: readonly string[] } {
    const explain = (sql: string, params: readonly (string | number | null)[]): readonly string[] => {
      return this.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => text(row, 'detail'))
    }
    const cursor = [null, '', '', '']
    return {
      outputs: explain(
        `SELECT o.event_key FROM space_outbox o LEFT JOIN space_assets a ON a.owner_id = o.owner_id AND a.id = o.asset_id
         WHERE o.owner_id = ? AND o.session_id = ? AND o.source = 'delivery'
           AND (? IS NULL OR o.created_at > ? OR (o.created_at = ? AND o.event_key > ?))
         ORDER BY o.created_at, o.event_key LIMIT ?`,
        [ownerId, sessionId, ...cursor, 51],
      ),
      sources: explain(
        `${SOURCE_PAGE_SQL} WHERE (? IS NULL OR g.created_at > ? OR (g.created_at = ? AND g.resource_key > ?))
         ORDER BY g.created_at, g.resource_key LIMIT ?`,
        [ownerId, sessionId, ownerId, sessionId, ownerId, sessionId, ownerId, ownerId, ...cursor, 51],
      ),
      drafts: explain(
        `${DRAFT_PAGE_SQL} WHERE (? IS NULL OR g.created_at > ? OR (g.created_at = ? AND g.resource_key > ?))
         ORDER BY g.created_at, g.resource_key LIMIT ?`,
        [ownerId, sessionId, now, ownerId, ownerId, ...cursor, 51],
      ),
    }
  }

  /**
   * Convert raw rows to one page and derive its continuation cursor.
   * @param rows - rows fetched with one extra slot.
   * @param limit - largest page.
   * @param ownerId - owning user; encoded in the cursor.
   * @param sessionId - conversation id; encoded in the cursor.
   * @param role - role the cursor belongs to.
   * @param map - row mapper.
   * @returns the page.
   */
  private sessionRecordPage(rows: readonly SqlRow[], limit: number, ownerId: string, sessionId: string, role: 'output' | 'source' | 'draft', map: (row: SqlRow) => SessionResourceRecord): SessionResourceRecordPage {
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    if (rows.length <= limit || last === undefined) return { items: page.map(map), nextCursor: null }
    const cursor: SessionResourceCursor = { ownerId, sessionId, role, createdAt: text(last, 'created_at'), key: text(last, 'resource_key') }
    return { items: page.map(map), nextCursor: encodeSessionResourceCursor(cursor) }
  }

  /**
   * Read one binding by its opaque id.
   * @param ownerId - owning user.
   * @param bindingId - binding id.
   * @returns the binding row, including a revoked one, or undefined.
   */
  binding(ownerId: string, bindingId: string): SpaceBinding | undefined {
    const row = this.database
      .prepare('SELECT * FROM space_bindings WHERE owner_id = ? AND id = ?')
      .get(ownerId, bindingId)
    return row === undefined ? undefined : mapBinding(row)
  }

  /**
   * Revoke one binding.
   * @param ownerId - owning user.
   * @param bindingId - binding id.
   * @param now - ISO timestamp.
   * @returns true when an active binding was revoked.
   */
  revokeBinding(ownerId: string, bindingId: string, now: string): boolean {
    const result = this.database
      .prepare('UPDATE space_bindings SET revoked_at = ?, revision = revision + 1 WHERE owner_id = ? AND id = ? AND revoked_at IS NULL')
      .run(now, ownerId, bindingId)
    return result.changes === 1
  }

  /**
   * Read one upload row.
   * @param ownerId - owning user.
   * @param id - upload id.
   * @returns the upload row.
   */
  requireUpload(ownerId: string, id: string): UploadRow {
    const row = this.database
      .prepare('SELECT * FROM space_uploads WHERE owner_id = ? AND id = ?')
      .get(ownerId, id)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The upload does not exist.')
    return mapUpload(row)
  }

  /**
   * Insert one open upload after its quota reservation succeeded.
   * @param upload - upload row fields.
   * @returns the inserted row.
   */
  insertUpload(upload: SpaceUpload): SpaceUpload {
    this.database
      .prepare(
        'INSERT INTO space_uploads (owner_id, id, name, folder_id, asset_id, base_version_id, expected_size, reserved_bytes, sha256, state, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        upload.ownerId,
        upload.id,
        upload.name,
        upload.folderId,
        upload.assetId,
        upload.baseVersionId,
        upload.expectedSize,
        upload.reservedBytes,
        upload.sha256,
        upload.state,
        upload.expiresAt,
        upload.createdAt,
        upload.updatedAt,
      )
    return upload
  }

  /**
   * Record the received body facts on an open upload.
   * @param ownerId - owning user.
   * @param id - upload id.
   * @param received - size, digest, and blob id.
   * @param now - ISO timestamp.
   * @throws {SpaceError} `upload-mismatch` when the digest differs from the declared one.
   */
  recordReceived(ownerId: string, id: string, received: ReceivedUpload, now: string): void {
    const upload = this.requireUpload(ownerId, id)
    if (upload.state !== 'open') throw new SpaceError('upload-expired', 409, 'The upload is no longer open.')
    if (upload.sha256 !== '' && upload.sha256 !== received.sha256) {
      throw new SpaceError('upload-mismatch', 409, 'The uploaded bytes do not match the declared digest.')
    }
    if (upload.expectedSize !== 0 && upload.expectedSize !== received.size) {
      throw new SpaceError('upload-mismatch', 409, 'The uploaded bytes do not match the declared size.')
    }
    this.database
      .prepare('UPDATE space_uploads SET blob_id = ?, received_size = ?, received_sha256 = ?, sha256 = ?, updated_at = ? WHERE owner_id = ? AND id = ?')
      .run(received.blobId, received.size, received.sha256, received.sha256, now, ownerId, id)
  }

  /**
   * List open uploads whose deadline passed.
   * @param now - ISO timestamp.
   * @returns owner and upload ids of expired open uploads.
   */
  expiredUploads(now: string): { readonly ownerId: string; readonly id: string }[] {
    return this.database
      .prepare("SELECT owner_id, id FROM space_uploads WHERE state = 'open' AND expires_at <= ? ORDER BY expires_at LIMIT 500")
      .all(now)
      .map(row => ({ ownerId: text(row, 'owner_id'), id: text(row, 'id') }))
  }

  /**
   * Read the asset id of one version.
   * @param ownerId - owning user.
   * @param versionId - version id.
   * @returns the asset id.
   */
  assetIdOfVersion(ownerId: string, versionId: string): string {
    const row = this.database.prepare('SELECT asset_id FROM space_versions WHERE owner_id = ? AND id = ?').get(ownerId, versionId)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The version does not exist.')
    return text(row, 'asset_id')
  }

  /**
   * Read the ordinal of one version.
   * @param ownerId - owning user.
   * @param versionId - version id.
   * @returns the one-based ordinal.
   */
  ordinalOfVersion(ownerId: string, versionId: string): number {
    const row = this.database.prepare('SELECT ordinal FROM space_versions WHERE owner_id = ? AND id = ?').get(ownerId, versionId)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The version does not exist.')
    return integer(row, 'ordinal')
  }

  /**
   * Mark one open upload aborted or expired and return its reservation for release.
   * @param ownerId - owning user.
   * @param id - upload id.
   * @param state - `aborted` or `expired`.
   * @param now - ISO timestamp.
   * @returns the reserved bytes, or 0 when the upload was already settled.
   */
  closeUpload(ownerId: string, id: string, state: 'aborted' | 'expired', now: string): number {
    const upload = this.requireUpload(ownerId, id)
    if (upload.state !== 'open') return 0
    this.database.prepare('UPDATE space_uploads SET state = ?, updated_at = ? WHERE owner_id = ? AND id = ?').run(state, now, ownerId, id)
    return upload.reservedBytes
  }

  /**
   * Commit one received upload inside a short transaction.
   *
   * The blob row, version row, asset pointer, origin row, upload state, and quota
   * settlement change together; the caller has already moved the bytes to their
   * final object path, so a failed transaction leaves only an unreferenced object
   * for the cleanup sweep.
   * @param ownerId - owning user.
   * @param id - upload id.
   * @param input - actor, media type, optional origin, and the committing time.
   * @returns the committed asset/version facts.
   * @throws {SpaceError} `version-conflict` when the base version moved, `upload-mismatch` when no body was received.
   */
  commitUpload(ownerId: string, id: string, input: {
    readonly actor: string
    readonly mime: string
    readonly now: string
    readonly origin: { readonly kind: SpaceSource; readonly sessionId?: string | undefined; readonly workspaceId?: string | undefined; readonly turnId?: string | undefined; readonly eventKey?: string | undefined } | undefined
  }): SpaceCommitResult {
    const upload = this.requireUpload(ownerId, id)
    if (upload.state === 'committed') {
      const committed = this.database
        .prepare("SELECT v.id, v.asset_id, v.ordinal, v.sha256, v.size FROM space_versions v WHERE v.owner_id = ? AND v.id = (SELECT result_id FROM space_idempotency WHERE owner_id = ? AND operation = 'upload.commit' AND key = ?)")
        .get(ownerId, ownerId, id)
      if (committed !== undefined) {
        return { assetId: text(committed, 'asset_id'), versionId: text(committed, 'id'), ordinal: integer(committed, 'ordinal'), sha256: text(committed, 'sha256'), size: integer(committed, 'size'), created: false }
      }
    }
    if (upload.state !== 'open') throw new SpaceError('upload-expired', 409, 'The upload is no longer open.')
    if (upload.sha256 === '') throw new SpaceError('upload-mismatch', 409, 'No upload body was received.')
    return this.transaction(() => {
      const versionId = newResourceId('ver')
      const blobId = upload.blobIdForCommit()
      const now = input.now
      if (upload.assetId === null) {
        const assetId = newResourceId('ast')
        this.insertBlob(ownerId, blobId, upload.sha256, upload.receivedSize ?? upload.expectedSize, now)
        this.database
          .prepare('INSERT INTO space_assets (owner_id, id, folder_id, name, normalized_name, source, current_version_id, status, favorite, revision, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, NULL)')
          .run(ownerId, assetId, upload.folderId, upload.name, normalizeName(upload.name), sourceOf(input.origin), versionId, 'ready', now, now)
        this.database
          .prepare('INSERT INTO space_versions (owner_id, id, asset_id, ordinal, blob_id, sha256, size, mime, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)')
          .run(ownerId, versionId, assetId, blobId, upload.sha256, upload.receivedSize ?? upload.expectedSize, input.mime, now)
        this.insertOrigin(ownerId, versionId, input.origin, now)
        this.database.prepare("UPDATE space_uploads SET state = 'committed', asset_id = ?, updated_at = ? WHERE owner_id = ? AND id = ?").run(assetId, now, ownerId, id)
        this.settleUploadQuota(ownerId, upload, now)
        this.recordIdempotency(ownerId, 'upload.commit', id, upload.sha256, versionId, 'committed', now)
        return { assetId, versionId, ordinal: 1, sha256: upload.sha256, size: upload.receivedSize ?? upload.expectedSize, created: true }
      }
      const asset = this.requireAsset(ownerId, upload.assetId)
      if (upload.baseVersionId !== null && asset.currentVersionId !== upload.baseVersionId) {
        throw new SpaceError('version-conflict', 409, 'A newer version was stored while this upload was in progress.')
      }
      const ordinalRow = this.database.prepare('SELECT MAX(ordinal) AS ordinal FROM space_versions WHERE owner_id = ? AND asset_id = ?').get(ownerId, asset.id)
      const ordinal = integer(ordinalRow ?? {}, 'ordinal') + 1
      this.insertBlob(ownerId, blobId, upload.sha256, upload.receivedSize ?? upload.expectedSize, now)
      this.database
        .prepare('INSERT INTO space_versions (owner_id, id, asset_id, ordinal, blob_id, sha256, size, mime, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ownerId, versionId, asset.id, ordinal, blobId, upload.sha256, upload.receivedSize ?? upload.expectedSize, input.mime, now)
      this.database
        .prepare('UPDATE space_assets SET current_version_id = ?, revision = revision + 1, updated_at = ? WHERE owner_id = ? AND id = ?')
        .run(versionId, now, ownerId, asset.id)
      this.insertOrigin(ownerId, versionId, input.origin, now)
      this.database.prepare("UPDATE space_uploads SET state = 'committed', updated_at = ? WHERE owner_id = ? AND id = ?").run(now, ownerId, id)
      this.settleUploadQuota(ownerId, upload, now)
      this.recordIdempotency(ownerId, 'upload.commit', id, upload.sha256, versionId, 'committed', now)
      return { assetId: asset.id, versionId, ordinal, sha256: upload.sha256, size: upload.receivedSize ?? upload.expectedSize, created: true }
    })
  }

  /**
   * Insert one ready blob row.
   * @param ownerId - owning user.
   * @param blobId - blob id.
   * @param sha256 - content digest.
   * @param size - content size.
   * @param now - ISO timestamp.
   */
  insertBlob(ownerId: string, blobId: string, sha256: string, size: number, now: string): void {
    this.database
      .prepare("INSERT INTO space_blobs (owner_id, id, opaque_key, state, size, sha256, created_at) VALUES (?, ?, ?, 'ready', ?, ?, ?)")
      .run(ownerId, blobId, `${ownerId.length}:${blobId}`, size, sha256, now)
  }

  /**
   * Record one origin row for a version.
   * @param ownerId - owning user.
   * @param versionId - version id.
   * @param origin - source facts, or undefined for a plain browser upload.
   * @param now - ISO timestamp.
   */
  insertOrigin(ownerId: string, versionId: string, origin: { readonly kind: SpaceSource; readonly sessionId?: string | undefined; readonly workspaceId?: string | undefined; readonly turnId?: string | undefined; readonly eventKey?: string | undefined } | undefined, now: string): void {
    this.database
      .prepare('INSERT INTO space_origins (owner_id, version_id, kind, workspace_id, session_id, turn_id, event_key, source_deleted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)')
      .run(ownerId, versionId, origin?.kind ?? 'upload', origin?.workspaceId ?? null, origin?.sessionId ?? null, origin?.turnId ?? null, origin?.eventKey ?? null, now)
  }

  /**
   * List origin rows of one version.
   * @param ownerId - owning user.
   * @param versionId - version id.
   * @returns the origin rows.
   */
  listOrigins(ownerId: string, versionId: string): SpaceOrigin[] {
    return this.database
      .prepare('SELECT * FROM space_origins WHERE owner_id = ? AND version_id = ? ORDER BY created_at')
      .all(ownerId, versionId)
      .map(row => ({
        ownerId,
        versionId,
        kind: text(row, 'kind') as SpaceSource,
        workspaceId: optionalText(row, 'workspace_id'),
        sessionId: optionalText(row, 'session_id'),
        turnId: optionalText(row, 'turn_id'),
        eventKey: optionalText(row, 'event_key'),
        sourceDeleted: flag(row, 'source_deleted'),
        createdAt: text(row, 'created_at'),
      }))
  }

  /**
   * Clear the deleted-source flag when a conversation returns from the archive set.
   * @param ownerId - owning user.
   * @param sessionId - restored session id.
   * @returns the number of cleared origin rows.
   */
  clearSourceDeleted(ownerId: string, sessionId: string): number {
    return this.database
      .prepare('UPDATE space_origins SET source_deleted = 0 WHERE owner_id = ? AND session_id = ? AND source_deleted = 1')
      .run(ownerId, sessionId).changes
  }

  /**
   * Mark the origin of a deleted source conversation without touching the archived bytes.
   * @param ownerId - owning user.
   * @param sessionId - deleted session id.
   * @param now - ISO timestamp (unused for ordering, kept for symmetry).
   * @returns the number of updated origin rows.
   */
  markSourceDeleted(ownerId: string, sessionId: string, now: string): number {
    void now
    return this.database
      .prepare('UPDATE space_origins SET source_deleted = 1 WHERE owner_id = ? AND session_id = ?')
      .run(ownerId, sessionId).changes
  }

  /**
   * Read one idempotency record.
   * @param ownerId - owning user.
   * @param operation - stable operation name.
   * @param key - browser-supplied key.
   * @returns the record, or undefined.
   */
  idempotency(ownerId: string, operation: string, key: string): IdempotencyRecord | undefined {
    const row = this.database
      .prepare('SELECT request_hash, result_id, state FROM space_idempotency WHERE owner_id = ? AND operation = ? AND key = ?')
      .get(ownerId, operation, key)
    if (row === undefined) return undefined
    return { requestHash: text(row, 'request_hash'), resultId: optionalText(row, 'result_id'), state: text(row, 'state') }
  }

  /**
   * Insert one idempotency record or return the stored result.
   * @param ownerId - owning user.
   * @param operation - stable operation name.
   * @param key - browser-supplied key.
   * @param requestHash - digest of the immutable request fields.
   * @param resultId - resource id produced by the operation.
   * @param state - terminal state name.
   * @param now - ISO timestamp.
   * @returns the stored record after the call.
   * @throws {SpaceError} `version-conflict` when the same key names a different request.
   */
  recordIdempotency(ownerId: string, operation: string, key: string, requestHash: string, resultId: string, state: string, now: string): IdempotencyRecord {
    const existing = this.idempotency(ownerId, operation, key)
    if (existing !== undefined) {
      if (existing.requestHash !== requestHash) throw new SpaceError('version-conflict', 409, 'The idempotency key was used for a different request.')
      return existing
    }
    this.database
      .prepare('INSERT INTO space_idempotency (owner_id, operation, key, request_hash, result_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ownerId, operation, key, requestHash, resultId, state, now)
    return { requestHash, resultId, state }
  }

  /**
   * Create one run manifest after the trusted host resolved the scope.
   * @param ownerId - owning user.
   * @param input - run identity and input rows.
   * @param now - ISO timestamp.
   */
  createRun(ownerId: string, input: {
    readonly runId: string
    readonly sessionId: string
    readonly workspaceId: string
    readonly generation: number
    readonly expiresAt: string
    readonly inputs: readonly RunInputRow[]
  }, now: string): void {
    this.transaction(() => {
      this.database
        .prepare("INSERT INTO space_runs (owner_id, run_id, session_id, workspace_id, generation, state, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?)")
        .run(ownerId, input.runId, input.sessionId, input.workspaceId, input.generation, input.expiresAt, now)
      for (const row of input.inputs) {
        this.database
          .prepare('INSERT INTO space_run_inputs (owner_id, run_id, alias, version_id, name, mime, sha256, size, grant_reasons, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(ownerId, input.runId, row.alias, row.versionId, row.name, row.mime, row.sha256, row.size, row.grantReasons.join(','), now)
      }
    })
  }

  /**
   * List one run's input manifest.
   * @param ownerId - owning user.
   * @param runId - run id.
   * @returns input rows ordered by alias.
   */
  runInputs(ownerId: string, runId: string): RunInputRow[] {
    return this.database
      .prepare('SELECT alias, version_id, name, mime, sha256, size, grant_reasons FROM space_run_inputs WHERE owner_id = ? AND run_id = ? ORDER BY alias')
      .all(ownerId, runId)
      .map(row => ({
        alias: text(row, 'alias'),
        versionId: text(row, 'version_id'),
        name: text(row, 'name'),
        mime: text(row, 'mime'),
        sha256: text(row, 'sha256'),
        size: integer(row, 'size'),
        grantReasons: text(row, 'grant_reasons').split(',').filter(reason => reason !== '') as GrantReason[],
      }))
  }

  /**
   * Read one run manifest header.
   * @param ownerId - owning user.
   * @param runId - run id.
   * @returns the run facts, or undefined when this owner has no such run.
   */
  getRun(ownerId: string, runId: string): { readonly sessionId: string; readonly workspaceId: string; readonly generation: number; readonly state: string; readonly expiresAt: string } | undefined {
    const row = this.database
      .prepare('SELECT session_id, workspace_id, generation, state, expires_at FROM space_runs WHERE owner_id = ? AND run_id = ?')
      .get(ownerId, runId)
    if (row === undefined) return undefined
    return {
      sessionId: text(row, 'session_id'),
      workspaceId: text(row, 'workspace_id'),
      generation: integer(row, 'generation'),
      state: text(row, 'state'),
      expiresAt: text(row, 'expires_at'),
    }
  }

  /**
   * Mark one run revoked.
   * @param ownerId - owning user.
   * @param runId - run id.
   * @param state - terminal state.
   * @returns true when a run row changed.
   */
  closeRun(ownerId: string, runId: string, state: 'revoked' | 'finished'): boolean {
    return this.database
      .prepare('UPDATE space_runs SET state = ? WHERE owner_id = ? AND run_id = ?')
      .run(state, ownerId, runId).changes === 1
  }

  /**
   * Revoke every conversation binding and close every active run of one conversation.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param now - ISO timestamp.
   * @returns the number of bindings revoked.
   */
  revokeSessionAccess(ownerId: string, sessionId: string, now: string): number {
    return this.transaction(() => {
      const revoked = this.database
        .prepare("UPDATE space_bindings SET revoked_at = ?, revision = revision + 1 WHERE owner_id = ? AND scope_kind = 'session' AND scope_id = ? AND revoked_at IS NULL")
        .run(now, ownerId, sessionId).changes
      this.database
        .prepare("UPDATE space_runs SET state = 'revoked' WHERE owner_id = ? AND session_id = ? AND state IN ('prepared','started')")
        .run(ownerId, sessionId)
      return revoked
    })
  }

  /**
   * Revoke every active conversation grant of one fixed version.
   * @param ownerId - owning user.
   * @param sessionId - conversation whose grants are revoked.
   * @param versionId - fixed version named by the browser.
   * @param now - ISO timestamp.
   * @returns the number of revoked grants.
   */
  revokeSessionVersion(ownerId: string, sessionId: string, versionId: string, now: string): number {
    return this.database
      .prepare("UPDATE space_bindings SET revoked_at = ?, revision = revision + 1 WHERE owner_id = ? AND scope_kind = 'session' AND scope_id = ? AND version_id = ? AND revoked_at IS NULL")
      .run(now, ownerId, sessionId, versionId).changes
  }

  /**
   * Count the active project grants of one fixed version.
   * @param ownerId - owning user.
   * @param versionId - fixed version.
   * @returns active project grant count.
   */
  projectGrantsForVersion(ownerId: string, versionId: string): number {
    const row = this.database
      .prepare("SELECT COUNT(*) AS count FROM space_bindings WHERE owner_id = ? AND scope_kind = 'project' AND version_id = ? AND revoked_at IS NULL")
      .get(ownerId, versionId)
    return row === undefined ? 0 : Number(row['count'])
  }

  /**
   * Insert one pending delivery row.
   * @param row - staged delivery facts.
   * @returns true when this call inserted the row; false when the event key already exists.
   */
  insertOutbox(row: OutboxRow): boolean {
    const result = this.database
      .prepare(
        "INSERT INTO space_outbox (owner_id, event_key, session_id, seq, item_index, snapshot_id, blob_id, name, mime, size, sha256, folder_id, source, asset_id, version_id, state, attempts, retry_at, lease_until, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', 0, NULL, NULL, NULL, ?, ?) ON CONFLICT (owner_id, event_key) DO NOTHING",
      )
      .run(row.ownerId, row.eventKey, row.sessionId, row.seq, row.itemIndex, row.snapshotId, row.blobId, row.name, row.mime, row.size, row.sha256, row.folderId, row.source, row.createdAt, row.updatedAt)
    return result.changes === 1
  }

  /**
   * Read every durable delivery row of one conversation.
   * @param ownerId - owning user.
   * @param sessionId - conversation identity.
   * @returns rows ordered by event position.
   */
  outboxRows(ownerId: string, sessionId: string): OutboxRow[] {
    return this.database
      .prepare('SELECT * FROM space_outbox WHERE owner_id = ? AND session_id = ? ORDER BY seq, item_index')
      .all(ownerId, sessionId)
      .map(mapOutbox)
  }

  /**
   * Insert one already archived row under a fork child while sharing the fixed
   * asset version. The row is born ready and is never processed again.
   * @param row - child-scoped row carrying the source version facts.
   * @returns true when this call inserted the inherited row.
   */
  insertInheritedOutbox(row: OutboxRow): boolean {
    const result = this.database
      .prepare(
        "INSERT INTO space_outbox (owner_id, event_key, session_id, seq, item_index, snapshot_id, blob_id, name, mime, size, sha256, folder_id, source, asset_id, version_id, state, attempts, retry_at, lease_until, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', 0, NULL, NULL, NULL, ?, ?) ON CONFLICT (owner_id, event_key) DO NOTHING",
      )
      .run(
        row.ownerId, row.eventKey, row.sessionId, row.seq, row.itemIndex, row.blobId,
        row.name, row.mime, row.size, row.sha256, row.folderId, row.source,
        row.assetId, row.versionId, row.createdAt, row.updatedAt,
      )
    return result.changes === 1
  }

  /**
   * Read one delivery row.
   * @param ownerId - owning user.
   * @param eventKey - server-derived event key.
   * @returns the row, or undefined.
   */
  outbox(ownerId: string, eventKey: string): OutboxRow | undefined {
    const row = this.database.prepare('SELECT * FROM space_outbox WHERE owner_id = ? AND event_key = ?').get(ownerId, eventKey)
    return row === undefined ? undefined : mapOutbox(row)
  }

  /**
   * List delivery rows whose retry time is due and whose lease is free.
   * @param now - ISO timestamp.
   * @param limit - largest batch.
   * @returns due rows ordered by creation.
   */
  dueOutbox(now: string, limit: number): OutboxRow[] {
    return this.database
      .prepare(
        "SELECT * FROM space_outbox WHERE state IN ('pending','retryable') AND (retry_at IS NULL OR retry_at <= ?) AND (lease_until IS NULL OR lease_until <= ?) ORDER BY created_at LIMIT ?",
      )
      .all(now, now, limit)
      .map(mapOutbox)
  }

  /**
   * Claim one due row for one worker.
   * @param ownerId - owning user.
   * @param eventKey - event key.
   * @param leaseUntil - lease deadline.
   * @returns true when this worker won the claim.
   */
  claimOutbox(ownerId: string, eventKey: string, leaseUntil: string): boolean {
    return this.database
      .prepare("UPDATE space_outbox SET state = 'copying', lease_until = ? WHERE owner_id = ? AND event_key = ? AND state IN ('pending','retryable') AND (lease_until IS NULL OR lease_until <= ?)")
      .run(leaseUntil, ownerId, eventKey, leaseUntil).changes === 1
  }

  /**
   * List copied rows whose lease expired, so a crashed worker is retried.
   * @param now - ISO timestamp.
   * @param limit - largest batch.
   * @returns stale rows.
   */
  expiredOutboxLeases(now: string, limit: number): OutboxRow[] {
    return this.database
      .prepare("SELECT * FROM space_outbox WHERE state = 'copying' AND lease_until IS NOT NULL AND lease_until <= ? ORDER BY lease_until LIMIT ?")
      .all(now, limit)
      .map(mapOutbox)
  }

  /**
   * Convert one copied delivery into an asset version and settle its reservation.
   * @param row - claimed delivery row.
   * @param now - ISO timestamp.
   * @returns the created asset and version.
   */
  completeDelivery(row: OutboxRow, now: string): { readonly assetId: string; readonly versionId: string } {
    return this.transaction(() => {
      const current = this.outbox(row.ownerId, row.eventKey)
      if (current === undefined) throw new SpaceError('not-found', 404, 'The delivery row does not exist.')
      if (current.assetId !== null && current.versionId !== null) {
        return { assetId: current.assetId, versionId: current.versionId }
      }
      const assetId = newResourceId('ast')
      const versionId = newResourceId('ver')
      this.insertBlob(row.ownerId, row.blobId, row.sha256, row.size, now)
      this.database
        .prepare('INSERT INTO space_assets (owner_id, id, folder_id, name, normalized_name, source, current_version_id, status, favorite, revision, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, \'ready\', 0, 1, ?, ?, NULL)')
        .run(row.ownerId, assetId, row.folderId, row.name, normalizeName(row.name), row.source, versionId, now, now)
      this.database
        .prepare('INSERT INTO space_versions (owner_id, id, asset_id, ordinal, blob_id, sha256, size, mime, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)')
        .run(row.ownerId, versionId, assetId, row.blobId, row.sha256, row.size, row.mime, now)
      this.database
        .prepare('INSERT INTO space_origins (owner_id, version_id, kind, workspace_id, session_id, turn_id, event_key, source_deleted, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, 0, ?)')
        .run(row.ownerId, versionId, row.source, row.sessionId, String(row.seq), row.eventKey, now)
      this.database
        .prepare("UPDATE space_outbox SET state = 'ready', asset_id = ?, version_id = ?, lease_until = NULL, last_error = NULL, updated_at = ? WHERE owner_id = ? AND event_key = ?")
        .run(assetId, versionId, now, row.ownerId, row.eventKey)
      this.database
        .prepare('UPDATE space_quotas SET reserved_bytes = CASE WHEN reserved_bytes >= ? THEN reserved_bytes - ? ELSE 0 END, used_bytes = used_bytes + ?, updated_at = ? WHERE owner_id = ?')
        .run(row.size, row.size, row.size, now, row.ownerId)
      return { assetId, versionId }
    })
  }

  /**
   * Record a failed archival attempt and schedule the next one.
   * @param row - delivery row.
   * @param input - attempts, state, retry time, error, and whether the reservation is released.
   * @returns nothing.
   */
  failOutbox(row: OutboxRow, input: { readonly state: 'retryable' | 'failed'; readonly attempts: number; readonly retryAt: string | null; readonly lastError: string; readonly releaseReservation: boolean; readonly now: string }): void {
    this.transaction(() => {
      this.database
        .prepare('UPDATE space_outbox SET state = ?, attempts = ?, retry_at = ?, lease_until = NULL, last_error = ?, updated_at = ? WHERE owner_id = ? AND event_key = ?')
        .run(input.state, input.attempts, input.retryAt, input.lastError, input.now, row.ownerId, row.eventKey)
      if (input.releaseReservation) {
        this.database
          .prepare('UPDATE space_quotas SET reserved_bytes = CASE WHEN reserved_bytes >= ? THEN reserved_bytes - ? ELSE 0 END, updated_at = ? WHERE owner_id = ?')
          .run(row.size, row.size, input.now, row.ownerId)
      }
    })
  }

  /**
   * Requeue one failed or retryable delivery for an immediate attempt.
   * @param ownerId - owning user.
   * @param eventKey - event key.
   * @param now - ISO timestamp.
   * @returns true when the row exists and is requeued.
   */
  requeueOutbox(ownerId: string, eventKey: string, now: string): boolean {
    return this.database
      .prepare("UPDATE space_outbox SET state = 'pending', retry_at = NULL, lease_until = NULL, updated_at = ? WHERE owner_id = ? AND event_key = ? AND state IN ('retryable','failed')")
      .run(now, ownerId, eventKey).changes === 1
  }

  /**
   * Insert one draft conversation selection.
   * @param input - owner, conversation, asset, version, draft id, and expiry.
   * @param now - ISO timestamp.
   * @returns the stored selection.
   */
  createSelection(input: { readonly ownerId: string; readonly sessionId: string; readonly assetId: string; readonly versionId: string; readonly draftId?: string | undefined; readonly expiresAt: string }, now: string): SpaceSelectionRow {
    const id = newResourceId('sel')
    try {
      this.database
        .prepare('INSERT INTO space_selections (owner_id, id, session_id, asset_id, version_id, draft_id, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
        .run(input.ownerId, id, input.sessionId, input.assetId, input.versionId, input.draftId ?? null, input.expiresAt, now)
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const existing = this.database
        .prepare('SELECT * FROM space_selections WHERE owner_id = ? AND session_id = ? AND version_id = ? AND consumed_at IS NULL')
        .get(input.ownerId, input.sessionId, input.versionId)
      if (existing === undefined) throw error
      return mapSelection(existing)
    }
    return { id, sessionId: input.sessionId, assetId: input.assetId, versionId: input.versionId, draftId: input.draftId ?? null, expiresAt: input.expiresAt, consumedAt: null, createdAt: now }
  }

  /**
   * List active draft selections of one conversation.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param now - ISO timestamp.
   * @returns live selections ordered by creation.
   */
  listSelections(ownerId: string, sessionId: string, now: string): SpaceSelectionRow[] {
    return this.database
      .prepare('SELECT * FROM space_selections WHERE owner_id = ? AND session_id = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at, id')
      .all(ownerId, sessionId, now)
      .map(mapSelection)
  }

  /**
   * Remove one draft selection.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param id - selection id.
   * @returns true when a live selection was removed.
   */
  deleteSelection(ownerId: string, sessionId: string, id: string): boolean {
    return this.database
      .prepare('DELETE FROM space_selections WHERE owner_id = ? AND session_id = ? AND id = ? AND consumed_at IS NULL')
      .run(ownerId, sessionId, id).changes === 1
  }

  /**
   * Consume every live selection of one conversation at send time.
   * @param ownerId - owning user.
   * @param sessionId - conversation id.
   * @param now - ISO timestamp.
   * @returns the consumed rows.
   */
  consumeSelections(ownerId: string, sessionId: string, now: string): SpaceSelectionRow[] {
    return this.transaction(() => {
      const rows = this.listSelections(ownerId, sessionId, now)
      for (const row of rows) {
        this.database.prepare('UPDATE space_selections SET consumed_at = ? WHERE owner_id = ? AND id = ?').run(now, ownerId, row.id)
      }
      return rows
    })
  }

  /**
   * Report whether an asset id exists for any owner.
   * @param assetId - opaque asset id.
   * @returns true when any owner holds it.
   */
  assetExists(assetId: string): boolean {
    return this.database.prepare('SELECT 1 AS present FROM space_assets WHERE id = ?').get(assetId) !== undefined
  }

  /**
   * Report whether a version id exists for any owner.
   * @param versionId - opaque version id.
   * @returns true when any owner holds it.
   */
  versionExists(versionId: string): boolean {
    return this.database.prepare('SELECT 1 AS present FROM space_versions WHERE id = ?').get(versionId) !== undefined
  }

  /**
   * Count outbox rows still waiting for an archival pass.
   * @returns pending row count.
   */
  pendingOutboxCount(): number {
    const row = this.database.prepare("SELECT COUNT(*) AS n FROM space_outbox WHERE state = 'pending'").get()
    return row === undefined ? 0 : integer(row, 'n')
  }

  /**
   * Read one legacy mapping.
   * @param ownerId - owning user.
   * @param sourceKind - `project-file`, `attachment`, or `delivery`.
   * @param sourceScope - workspace or conversation id.
   * @param legacyKey - stable legacy identifier.
   * @returns the mapping row, or undefined.
   */
  legacyMapping(ownerId: string, sourceKind: string, sourceScope: string, legacyKey: string): LegacyMapRow | undefined {
    const row = this.database
      .prepare('SELECT * FROM space_legacy_map WHERE owner_id = ? AND source_kind = ? AND source_scope = ? AND legacy_key = ?')
      .get(ownerId, sourceKind, sourceScope, legacyKey)
    return row === undefined ? undefined : mapLegacy(row)
  }

  /**
   * Record one import batch before its rows are applied.
   * @param input - batch identity and scan counts.
   * @param now - ISO timestamp.
   */
  createImportBatch(input: { readonly id: string; readonly ownerId: string; readonly sourceKind: string; readonly scanned: number; readonly eligible: number; readonly missing: number; readonly conflict: number; readonly unknown: number; readonly excluded: number }, now: string): void {
    this.database
      .prepare("INSERT INTO space_import_batches (id, owner_id, source_kind, state, scanned, imported, missing, conflict, unknown, excluded, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, ?, ?)")
      .run(input.id, input.ownerId, input.sourceKind, input.scanned, input.missing, input.conflict, input.unknown, input.excluded, now, now)
  }

  /**
   * Read one import batch.
   * @param id - batch id.
   * @returns the batch row.
   */
  importBatch(id: string): ImportBatchRow | undefined {
    const row = this.database.prepare('SELECT * FROM space_import_batches WHERE id = ?').get(id)
    if (row === undefined) return undefined
    return {
      id: text(row, 'id'),
      ownerId: text(row, 'owner_id'),
      sourceKind: text(row, 'source_kind'),
      state: text(row, 'state'),
      scanned: integer(row, 'scanned'),
      imported: integer(row, 'imported'),
      missing: integer(row, 'missing'),
      conflict: integer(row, 'conflict'),
      unknown: integer(row, 'unknown'),
      excluded: integer(row, 'excluded'),
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
    }
  }

  /**
   * Update the state and imported count of one batch.
   * @param id - batch id.
   * @param state - new state.
   * @param imported - imported row count.
   * @param now - ISO timestamp.
   */
  updateImportBatch(id: string, state: string, imported: number, now: string): void {
    this.database.prepare('UPDATE space_import_batches SET state = ?, imported = ?, updated_at = ? WHERE id = ?').run(state, imported, now, id)
  }

  /**
   * Import one legacy version and its optional scope binding.
   *
   * The stable key `(owner, source kind, source scope, legacy id)` makes a
   * replay return the existing mapping without creating a second asset.
   * @param input - owner, source key, bytes facts, and optional binding.
   * @param now - ISO timestamp.
   * @returns the imported coordinates and whether they already existed.
   */
  importLegacyVersion(input: LegacyImportInput, now: string): LegacyImportResult {
    return this.transaction(() => {
      const existing = this.legacyMapping(input.ownerId, input.sourceKind, input.sourceScope, input.legacyKey)
      if (existing !== undefined && existing.assetId !== '') {
        if (existing.state !== 'active') {
          this.database.prepare("UPDATE space_legacy_map SET state = 'active' WHERE owner_id = ? AND source_kind = ? AND source_scope = ? AND legacy_key = ?").run(input.ownerId, input.sourceKind, input.sourceScope, input.legacyKey)
        }
        return { assetId: existing.assetId, versionId: existing.versionId, bindingId: existing.bindingId, previouslyMapped: true }
      }
      const assetId = newResourceId('ast')
      const versionId = newResourceId('ver')
      this.insertBlob(input.ownerId, input.blobId, input.sha256, input.size, now)
      this.database
        .prepare("INSERT INTO space_assets (owner_id, id, folder_id, name, normalized_name, source, current_version_id, status, favorite, revision, created_at, updated_at, deleted_at) VALUES (?, ?, '', ?, ?, 'legacy', ?, 'ready', 0, 1, ?, ?, NULL)")
        .run(input.ownerId, assetId, input.name, normalizeName(input.name), versionId, now, now)
      this.database
        .prepare('INSERT INTO space_versions (owner_id, id, asset_id, ordinal, blob_id, sha256, size, mime, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)')
        .run(input.ownerId, versionId, assetId, input.blobId, input.sha256, input.size, input.mime, now)
      const workspaceId = input.binding?.kind === 'project' ? input.binding.id : null
      const sessionId = input.binding?.kind === 'session' ? input.binding.id : null
      this.database
        .prepare("INSERT INTO space_origins (owner_id, version_id, kind, workspace_id, session_id, turn_id, event_key, source_deleted, created_at) VALUES (?, ?, 'legacy', ?, ?, NULL, ?, 0, ?)")
        .run(input.ownerId, versionId, workspaceId, sessionId, `${input.sourceKind}:${input.legacyKey}`, now)
      let bindingId: string | null = null
      if (input.binding !== undefined) {
        bindingId = newResourceId('bnd')
        this.database
          .prepare('INSERT INTO space_bindings (owner_id, id, scope_kind, scope_id, asset_id, version_id, granted_by, revoked_at, revision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)')
          .run(input.ownerId, bindingId, input.binding.kind, input.binding.id, assetId, versionId, `import:${input.batchId}`, now)
      }
      this.database
        .prepare('INSERT INTO space_legacy_map (owner_id, source_kind, source_scope, legacy_key, version_id, asset_id, binding_id, batch_id, sha256, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.ownerId, input.sourceKind, input.sourceScope, input.legacyKey, versionId, assetId, bindingId, input.batchId, input.sha256, 'active', now)
      return { assetId, versionId, bindingId, previouslyMapped: false }
    })
  }

  /**
   * Store one saved answer snapshot and bind it to its project.
   * @param input - owner, project, source message, bytes facts, and name.
   * @param now - ISO timestamp.
   * @returns the created asset, version, and binding.
   */
  createAnswerVersion(input: { readonly ownerId: string; readonly projectId: string; readonly sessionId: string; readonly messageId: string; readonly revision: number; readonly name: string; readonly mime: string; readonly sha256: string; readonly size: number; readonly blobId: string }, now: string): { readonly assetId: string; readonly versionId: string; readonly bindingId: string } {
    return this.transaction(() => {
      const assetId = newResourceId('ast')
      const versionId = newResourceId('ver')
      const bindingId = newResourceId('bnd')
      this.insertBlob(input.ownerId, input.blobId, input.sha256, input.size, now)
      this.database
        .prepare("INSERT INTO space_assets (owner_id, id, folder_id, name, normalized_name, source, current_version_id, status, favorite, revision, created_at, updated_at, deleted_at) VALUES (?, ?, '', ?, ?, 'answer', ?, 'ready', 0, 1, ?, ?, NULL)")
        .run(input.ownerId, assetId, input.name, normalizeName(input.name), versionId, now, now)
      this.database
        .prepare('INSERT INTO space_versions (owner_id, id, asset_id, ordinal, blob_id, sha256, size, mime, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)')
        .run(input.ownerId, versionId, assetId, input.blobId, input.sha256, input.size, input.mime, now)
      this.database
        .prepare("INSERT INTO space_origins (owner_id, version_id, kind, workspace_id, session_id, turn_id, event_key, source_deleted, created_at) VALUES (?, ?, 'answer', NULL, ?, ?, ?, 0, ?)")
        .run(input.ownerId, versionId, input.sessionId, input.messageId, `answer:${input.messageId}:${String(input.revision)}`, now)
      this.database
        .prepare("INSERT INTO space_bindings (owner_id, id, scope_kind, scope_id, asset_id, version_id, granted_by, revoked_at, revision, created_at) VALUES (?, ?, 'project', ?, ?, ?, ?, NULL, 1, ?)")
        .run(input.ownerId, bindingId, input.projectId, assetId, versionId, `answer:${input.sessionId}`, now)
      return { assetId, versionId, bindingId }
    })
  }

  /**
   * List the mappings of one import batch.
   * @param batchId - batch id.
   * @returns mapping rows ordered by source kind and key.
   */
  mappingsForBatch(batchId: string): LegacyMapRow[] {
    return this.database
      .prepare('SELECT * FROM space_legacy_map WHERE batch_id = ? ORDER BY source_kind, source_scope, legacy_key')
      .all(batchId)
      .map(mapLegacy)
  }

  /**
   * Roll back one batch by deactivating its mappings and revoking its bindings.
   * Assets, versions, and objects are retained; old files are untouched.
   * @param batchId - batch id.
   * @param now - ISO timestamp.
   * @returns the number of mappings deactivated.
   */
  rollbackImportBatch(batchId: string, now: string): number {
    return this.transaction(() => {
      const mappings = this.mappingsForBatch(batchId)
      for (const mapping of mappings) {
        if (mapping.bindingId !== null) {
          this.database.prepare('UPDATE space_bindings SET revoked_at = ?, revision = revision + 1 WHERE owner_id = ? AND id = ? AND revoked_at IS NULL').run(now, mapping.ownerId, mapping.bindingId)
        }
      }
      const changed = this.database.prepare("UPDATE space_legacy_map SET state = 'rolled_back' WHERE batch_id = ? AND state = 'active'").run(batchId).changes
      this.database.prepare("UPDATE space_import_batches SET state = 'rolled_back', updated_at = ? WHERE id = ?").run(now, batchId)
      return changed
    })
  }

  /**
   * Append one audit event.
   * @param event - redacted event facts.
   */
  appendEvent(event: { readonly ownerId: string; readonly actor: string; readonly action: string; readonly targetId: string; readonly requestId: string; readonly result: string; readonly reasonCode?: string | undefined; readonly createdAt: string }): void {
    this.database
      .prepare('INSERT INTO space_events (id, owner_id, actor, action, target_id, request_id, result, reason_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), event.ownerId, event.actor, event.action, event.targetId, event.requestId, event.result, event.reasonCode ?? null, event.createdAt)
  }

  /**
   * Read one folder.
   * @param ownerId - owning user.
   * @param id - folder id.
   * @returns the folder row.
   */
  requireFolder(ownerId: string, id: string): SpaceFolder {
    const row = this.database
      .prepare('SELECT owner_id, id, parent_id, name, revision, created_at, updated_at FROM space_folders WHERE owner_id = ? AND id = ?')
      .get(ownerId, id)
    if (row === undefined) throw new SpaceError('invalid-folder', 404, 'The folder does not exist.')
    return mapFolder(row)
  }

  /**
   * Read the owner's quota row.
   * @param ownerId - owning user.
   * @param now - ISO timestamp.
   * @returns the current accounting.
   */
  quota(ownerId: string, now: string): SpaceQuota {
    this.database
      .prepare('INSERT INTO space_quotas (owner_id, used_bytes, reserved_bytes, limit_bytes, updated_at) VALUES (?, 0, 0, ?, ?) ON CONFLICT (owner_id) DO NOTHING')
      .run(ownerId, this.quotaLimitBytes, now)
    const row = this.database.prepare('SELECT owner_id, used_bytes, reserved_bytes, limit_bytes, updated_at FROM space_quotas WHERE owner_id = ?').get(ownerId)
    if (row === undefined) throw new SpaceError('internal', 500, 'The quota row could not be read.')
    return { ownerId, usedBytes: integer(row, 'used_bytes'), reservedBytes: integer(row, 'reserved_bytes'), limitBytes: integer(row, 'limit_bytes'), updatedAt: text(row, 'updated_at') }
  }

  /** Check that a folder still exists for this owner. */
  private folderExists(ownerId: string, id: string): boolean {
    const row = this.database.prepare('SELECT 1 AS present FROM space_folders WHERE owner_id = ? AND id = ?').get(ownerId, id)
    return row !== undefined
  }

  /** Report whether `candidate` is below `ancestor` in the owner's folder tree. */
  private isDescendant(ownerId: string, candidate: string, ancestor: string): boolean {
    let current = candidate
    const seen = new Set<string>()
    while (current !== '') {
      if (current === ancestor) return true
      if (seen.has(current)) return true
      seen.add(current)
      const row = this.database.prepare('SELECT parent_id FROM space_folders WHERE owner_id = ? AND id = ?').get(ownerId, current)
      if (row === undefined) return false
      current = text(row, 'parent_id')
    }
    return false
  }

  /** Prove a version belongs to one asset of this owner. */
  private requireVersionOfAsset(ownerId: string, assetId: string, versionId: string): void {
    const row = this.database
      .prepare('SELECT 1 AS present FROM space_versions WHERE owner_id = ? AND asset_id = ? AND id = ?')
      .get(ownerId, assetId, versionId)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The version does not exist.')
  }

  /** Release the upload reservation and charge the received size. */
  private settleUploadQuota(ownerId: string, upload: UploadRow, now: string): void {
    this.database
      .prepare('UPDATE space_quotas SET reserved_bytes = CASE WHEN reserved_bytes >= ? THEN reserved_bytes - ? ELSE 0 END, used_bytes = used_bytes + ?, updated_at = ? WHERE owner_id = ?')
      .run(upload.reservedBytes, upload.reservedBytes, upload.receivedSize ?? upload.expectedSize, now, ownerId)
  }
}

/** Append-only audit helper used by the service. */
export interface SpaceAuditSink {
  /**
   * Record one redacted event.
   * @param event - owner, actor, action, target, request id, and outcome.
   */
  record(event: { readonly ownerId: string; readonly actor: string; readonly action: string; readonly targetId: string; readonly requestId: string; readonly result: string; readonly reasonCode?: string | undefined; readonly createdAt: string }): void
}

/** Map one folder row. */
function mapFolder(row: SqlRow): SpaceFolder {
  return {
    ownerId: text(row, 'owner_id'),
    id: text(row, 'id'),
    parentId: text(row, 'parent_id'),
    name: text(row, 'name'),
    revision: integer(row, 'revision'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  }
}

/** Map one asset row. */
function mapAsset(row: SqlRow): SpaceAsset {
  return {
    ownerId: text(row, 'owner_id'),
    id: text(row, 'id'),
    folderId: text(row, 'folder_id'),
    name: text(row, 'name'),
    source: text(row, 'source') as SpaceSource,
    currentVersionId: text(row, 'current_version_id'),
    status: text(row, 'status') as AssetStatus,
    favorite: flag(row, 'favorite'),
    revision: integer(row, 'revision'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
    deletedAt: optionalText(row, 'deleted_at'),
  }
}

/** Map one joined asset and current-version row. */
function mapAssetView(row: SqlRow): SpaceAssetView {
  return {
    id: text(row, 'id'),
    name: text(row, 'name'),
    source: text(row, 'source') as SpaceSource,
    folderId: text(row, 'folder_id'),
    favorite: flag(row, 'favorite'),
    status: text(row, 'status') as AssetStatus,
    revision: integer(row, 'revision'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
    version: {
      id: text(row, 'version_id'),
      ordinal: integer(row, 'ordinal'),
      size: integer(row, 'size'),
      mime: text(row, 'mime'),
      sha256: text(row, 'sha256'),
      createdAt: text(row, 'version_created_at'),
    },
  }
}

/** Map one binding row. */
function mapBinding(row: SqlRow): SpaceBinding {
  return {
    ownerId: text(row, 'owner_id'),
    id: text(row, 'id'),
    scopeKind: text(row, 'scope_kind') as BindingScope,
    scopeId: text(row, 'scope_id'),
    assetId: text(row, 'asset_id'),
    versionId: text(row, 'version_id'),
    grantedBy: text(row, 'granted_by'),
    revokedAt: optionalText(row, 'revoked_at'),
    revision: integer(row, 'revision'),
    createdAt: text(row, 'created_at'),
  }
}

/** One live draft conversation selection. */
export interface SpaceSelectionRow {
  readonly id: string
  readonly sessionId: string
  readonly assetId: string
  readonly versionId: string
  readonly draftId: string | null
  readonly expiresAt: string
  readonly consumedAt: string | null
  readonly createdAt: string
}

/** One legacy mapping row. */
export interface LegacyMapRow {
  readonly ownerId: string
  readonly sourceKind: string
  readonly sourceScope: string
  readonly legacyKey: string
  readonly versionId: string
  readonly assetId: string
  readonly bindingId: string | null
  readonly batchId: string
  readonly sha256: string
  readonly state: string
}

/** One import batch row. */
export interface ImportBatchRow {
  readonly id: string
  readonly ownerId: string
  readonly sourceKind: string
  readonly state: string
  readonly scanned: number
  readonly imported: number
  readonly missing: number
  readonly conflict: number
  readonly unknown: number
  readonly excluded: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** Input of one legacy version import. */
export interface LegacyImportInput {
  readonly ownerId: string
  readonly sourceKind: string
  readonly sourceScope: string
  readonly legacyKey: string
  readonly batchId: string
  readonly name: string
  readonly mime: string
  readonly sha256: string
  readonly size: number
  readonly blobId: string
  readonly binding?: { readonly kind: 'project' | 'session'; readonly id: string } | undefined
}

/** Result of one legacy version import. */
export interface LegacyImportResult {
  readonly assetId: string
  readonly versionId: string
  readonly bindingId: string | null
  readonly previouslyMapped: boolean
}

/** Map one draft selection row. */
function mapSelection(row: SqlRow): SpaceSelectionRow {
  return {
    id: text(row, 'id'),
    sessionId: text(row, 'session_id'),
    assetId: text(row, 'asset_id'),
    versionId: text(row, 'version_id'),
    draftId: optionalText(row, 'draft_id'),
    expiresAt: text(row, 'expires_at'),
    consumedAt: optionalText(row, 'consumed_at'),
    createdAt: text(row, 'created_at'),
  }
}

/** Map one legacy mapping row. */
function mapLegacy(row: SqlRow): LegacyMapRow {
  return {
    ownerId: text(row, 'owner_id'),
    sourceKind: text(row, 'source_kind'),
    sourceScope: text(row, 'source_scope'),
    legacyKey: text(row, 'legacy_key'),
    versionId: text(row, 'version_id'),
    assetId: text(row, 'asset_id'),
    bindingId: optionalText(row, 'binding_id'),
    batchId: text(row, 'batch_id'),
    sha256: text(row, 'sha256'),
    state: text(row, 'state'),
  }
}

/** Map one delivery row. */
function mapOutbox(row: SqlRow): OutboxRow {
  return {
    ownerId: text(row, 'owner_id'),
    eventKey: text(row, 'event_key'),
    sessionId: text(row, 'session_id'),
    seq: integer(row, 'seq'),
    itemIndex: integer(row, 'item_index'),
    snapshotId: text(row, 'snapshot_id'),
    blobId: text(row, 'blob_id'),
    name: text(row, 'name'),
    mime: text(row, 'mime'),
    size: integer(row, 'size'),
    sha256: text(row, 'sha256'),
    folderId: text(row, 'folder_id'),
    source: text(row, 'source') as SpaceSource,
    assetId: optionalText(row, 'asset_id'),
    versionId: optionalText(row, 'version_id'),
    state: text(row, 'state'),
    attempts: integer(row, 'attempts'),
    retryAt: optionalText(row, 'retry_at'),
    leaseUntil: optionalText(row, 'lease_until'),
    lastError: optionalText(row, 'last_error'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  }
}

/** Map one upload row. */
function mapUpload(row: SqlRow): UploadRow {
  const blobId = optionalText(row, 'blob_id')
  return {
    ownerId: text(row, 'owner_id'),
    id: text(row, 'id'),
    name: text(row, 'name'),
    folderId: text(row, 'folder_id'),
    assetId: optionalText(row, 'asset_id'),
    baseVersionId: optionalText(row, 'base_version_id'),
    expectedSize: integer(row, 'expected_size'),
    reservedBytes: integer(row, 'reserved_bytes'),
    sha256: text(row, 'sha256'),
    state: text(row, 'state') as SpaceUpload['state'],
    expiresAt: text(row, 'expires_at'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
    receivedSize: row['received_size'] === null || row['received_size'] === undefined ? null : integer(row, 'received_size'),
    blobIdForCommit: () => {
      if (blobId !== null) return blobId
      throw new SpaceError('upload-mismatch', 409, 'No upload body was received.')
    },
  }
}

/** Source of an origin-less upload: a browser upload. */
function sourceOf(origin: { readonly kind: SpaceSource } | undefined): SpaceSource {
  return origin?.kind ?? 'upload'
}

/** Translate a type filter into a MIME predicate. */
function typeCondition(type: string): string | undefined {
  switch (type) {
    case 'image': return "v.mime LIKE 'image/%'"
    case 'text': return "(v.mime LIKE 'text/%' OR v.mime = 'application/json' OR v.mime = 'application/xml')"
    case 'pdf': return "v.mime = 'application/pdf'"
    case 'archive': return "(v.mime LIKE '%zip%' OR v.mime LIKE '%tar%' OR v.mime LIKE '%compressed%' OR v.mime LIKE '%gzip%')"
    case 'other': return "NOT (v.mime LIKE 'image/%' OR v.mime LIKE 'text/%' OR v.mime = 'application/pdf' OR v.mime LIKE '%zip%' OR v.mime LIKE '%tar%' OR v.mime LIKE '%compressed%' OR v.mime LIKE '%gzip%')"
    default: return undefined
  }
}

/** Escape LIKE metacharacters in a search term. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, character => `\\${character}`)
}

/** Report whether a database error is a unique-constraint violation. */
function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === '23505' || /UNIQUE constraint failed|duplicate key value/i.test(error.message)
}
