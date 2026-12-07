/**
 * Read-only inventory and batch import of legacy W3 files.
 *
 * `scan` only reads the explicit project roots and file descriptors it is
 * given; it never walks a user volume. `apply` writes one mapping per stable
 * `(owner, source kind, source scope, legacy id)` key, so replaying a batch adds
 * nothing. `rollback` deactivates a batch's mappings and revokes its bindings
 * while keeping the imported assets and the old files untouched.
 *
 * @module @deepseek-ai/dsh-platform-services/admin/space-import
 */

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { SpaceConfig } from '../space/config.ts'
import { SpaceBlobStore } from '../space/blob-store.ts'
import type { SpaceStore } from '../space/store.ts'

/** One legacy project workspace to inventory. */
export interface ProjectFileSource {
  readonly kind: 'project'
  readonly ownerId: string
  readonly workspaceId: string
  /** Absolute project workspace root holding `.dsh-project-files`. */
  readonly projectRoot: string
}

/** One explicit legacy attachment or delivery file. */
export interface ExplicitFileSource {
  readonly kind: 'attachment' | 'delivery'
  readonly ownerId: string
  /** Conversation id. */
  readonly scopeId: string
  /** Receipt id or `<seq>:<index>`. */
  readonly legacyKey: string
  readonly path: string
}

/** One legacy source to inventory. */
export type LegacySource = ProjectFileSource | ExplicitFileSource

/** Inventory state of one legacy file. */
export type ImportState = 'eligible' | 'missing' | 'conflict' | 'unknown' | 'excluded'

/** One inventory row. */
export interface ImportRow {
  readonly ownerId: string
  readonly sourceKind: 'project-file' | 'attachment' | 'delivery'
  readonly sourceScope: string
  readonly legacyKey: string
  readonly name: string
  readonly path: string
  readonly state: ImportState
  readonly reason?: string
  readonly sha256?: string
  readonly size?: number
}

/** Scan counts. */
export interface ScanCounts {
  readonly scanned: number
  readonly eligible: number
  readonly missing: number
  readonly conflict: number
  readonly unknown: number
  readonly excluded: number
}

/** Result of one inventory pass. */
export interface ScanReport {
  readonly rows: readonly ImportRow[]
  readonly counts: ScanCounts
}

/** Result of one apply or resume pass. */
export interface ApplyReport {
  readonly batchId: string
  readonly imported: number
  readonly previouslyMapped: number
  readonly failed: number
  readonly remaining: number
}

/** Result of one verification pass. */
export interface VerifyReport {
  readonly batchId: string
  readonly mappings: number
  readonly verified: number
  readonly missing: number
  readonly mismatch: number
}

/** Result of one rollback. */
export interface RollbackReport {
  readonly batchId: string
  readonly deactivated: number
}

/** Typed import failure. */
export class SpaceImportError extends Error {
  readonly code: string

  /**
   * @param code - stable failure code.
   * @param message - actionable message.
   */
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SpaceImportError'
    this.code = code
  }
}

/** Media type by extension for imported legacy names. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  pdf: 'application/pdf',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** Legacy inventory and import service. */
export class SpaceImportService {
  private readonly config: SpaceConfig
  private readonly store: SpaceStore
  private readonly blobs: SpaceBlobStore
  private readonly clock: () => Date

  /**
   * @param config - resolved space configuration.
   * @param store - relational store.
   * @param blobs - object store.
   * @param clock - injectable clock.
   */
  constructor(config: SpaceConfig, store: SpaceStore, blobs: SpaceBlobStore, clock: () => Date) {
    this.config = config
    this.store = store
    this.blobs = blobs
    this.clock = clock
  }

  /**
   * Inventory the given legacy sources without writing anything.
   * @param sources - explicit project roots and file descriptors.
   * @param knownOwners - platform users that may own legacy data.
   * @returns every candidate and its category.
   */
  async scan(sources: readonly LegacySource[], knownOwners: ReadonlySet<string>): Promise<ScanReport> {
    const rows: ImportRow[] = []
    for (const source of sources) {
      if (source.kind === 'project') rows.push(...await this.scanProject(source, knownOwners))
      else rows.push(...await this.scanExplicit(source, knownOwners))
    }
    const seen = new Set<string>()
    const deduped = rows.map(row => {
      const key = `${row.ownerId}|${row.sourceKind}|${row.sourceScope}|${row.legacyKey}`
      if (seen.has(key)) return { ...row, state: 'conflict' as const, reason: 'duplicate-source-key' }
      seen.add(key)
      return row
    })
    return { rows: deduped, counts: countOf(deduped) }
  }

  /**
   * Apply one batch of inventory rows.
   * @param rows - rows from a scan.
   * @param batchId - caller-generated batch id.
   * @param options - optional owner filter and maximum rows for an interrupted run.
   * @returns what this pass wrote.
   */
  async apply(rows: readonly ImportRow[], batchId: string, options: { readonly ownerId?: string | undefined; readonly maxRows?: number | undefined } = {}): Promise<ApplyReport> {
    const selected = rows.filter(row => row.state === 'eligible' && (options.ownerId === undefined || row.ownerId === options.ownerId))
    const existing = this.store.importBatch(batchId)
    if (existing === undefined) {
      const counts = countOf(rows)
      this.store.createImportBatch({
        id: batchId,
        ownerId: options.ownerId ?? '__all__',
        sourceKind: 'mixed',
        scanned: counts.scanned,
        eligible: counts.eligible,
        missing: counts.missing,
        conflict: counts.conflict,
        unknown: counts.unknown,
        excluded: counts.excluded,
      }, this.now())
    }
    const limit = options.maxRows ?? selected.length
    let imported = 0
    let previouslyMapped = 0
    let failed = 0
    let processed = 0
    for (const row of selected) {
      if (processed >= limit) break
      processed += 1
      try {
        const bytes = await this.readLegacyFile(row.path)
        if (row.sha256 !== undefined && sha256(bytes) !== row.sha256) {
          failed += 1
          continue
        }
        const blobId = SpaceBlobStore.newBlobId()
        await this.blobs.writeObject(row.ownerId, blobId, bytes)
        const result = this.store.importLegacyVersion({
          ownerId: row.ownerId,
          sourceKind: row.sourceKind,
          sourceScope: row.sourceScope,
          legacyKey: row.legacyKey,
          batchId,
          name: row.name,
          mime: mimeOf(row.name),
          sha256: sha256(bytes),
          size: bytes.length,
          blobId,
          binding: row.sourceKind === 'project-file'
            ? { kind: 'project', id: row.sourceScope }
            : { kind: 'session', id: row.sourceScope },
        }, this.now())
        if (result.previouslyMapped) previouslyMapped += 1
        else imported += 1
      } catch {
        failed += 1
      }
    }
    const remaining = selected.length - processed
    this.store.updateImportBatch(batchId, remaining === 0 && failed === 0 ? 'applied' : 'open', imported, this.now())
    return { batchId, imported, previouslyMapped, failed, remaining }
  }

  /**
   * Resume one interrupted batch from the same inventory rows.
   * @param rows - inventory rows from the original scan.
   * @param batchId - batch id to continue.
   * @returns what this pass wrote and how many rows remain.
   */
  async resume(rows: readonly ImportRow[], batchId: string): Promise<ApplyReport> {
    const first = await this.apply(rows, batchId)
    return first
  }

  /**
   * Verify every mapping of one batch against its object bytes.
   * @param batchId - batch id.
   * @returns verification counts.
   */
  async verify(batchId: string): Promise<VerifyReport> {
    const mappings = this.store.mappingsForBatch(batchId).filter(mapping => mapping.state === 'active')
    let verified = 0
    let missing = 0
    let mismatch = 0
    for (const mapping of mappings) {
      const content = this.store.content(mapping.ownerId, mapping.versionId)
      try {
        const bytes = await this.readObject(mapping.ownerId, content.blobId)
        if (sha256(bytes) !== mapping.sha256 || bytes.length !== content.size) mismatch += 1
        else verified += 1
      } catch {
        missing += 1
      }
    }
    return { batchId, mappings: mappings.length, verified, missing, mismatch }
  }

  /**
   * Deactivate one batch's mappings and revoke its bindings.
   * @param batchId - batch id.
   * @returns the number of deactivated mappings.
   */
  rollback(batchId: string): RollbackReport {
    const deactivated = this.store.rollbackImportBatch(batchId, this.now())
    return { batchId, deactivated }
  }

  /** Inventory one legacy project root. */
  private async scanProject(source: ProjectFileSource, knownOwners: ReadonlySet<string>): Promise<ImportRow[]> {
    if (!knownOwners.has(source.ownerId)) {
      return [{ ownerId: source.ownerId, sourceKind: 'project-file', sourceScope: source.workspaceId, legacyKey: '*', name: '*', path: source.projectRoot, state: 'unknown', reason: 'unknown-owner' }]
    }
    const root = join(source.projectRoot, '.dsh-project-files')
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    if (entries.length === 0) return []
    const rows: ImportRow[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const fileId = entry.name
      const base = { ownerId: source.ownerId, sourceKind: 'project-file' as const, sourceScope: source.workspaceId, legacyKey: fileId }
      const directory = join(root, fileId)
      let meta: { name?: unknown } | undefined
      try {
        meta = JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8')) as { name?: unknown }
      } catch {
        rows.push({ ...base, name: fileId, path: directory, state: 'missing', reason: 'meta-missing' })
        continue
      }
      if (typeof meta.name !== 'string' || meta.name.trim() === '') {
        rows.push({ ...base, name: fileId, path: directory, state: 'conflict', reason: 'meta-invalid' })
        continue
      }
      const files = (await readdir(directory, { withFileTypes: true }).catch(() => [])).filter(item => item.name !== 'meta.json')
      if (files.length === 0) {
        rows.push({ ...base, name: meta.name, path: join(directory, meta.name), state: 'missing', reason: 'bytes-missing' })
        continue
      }
      if (files.length !== 1 || !files[0]?.isFile()) {
        rows.push({ ...base, name: meta.name, path: join(directory, meta.name), state: 'conflict', reason: 'unexpected-files' })
        continue
      }
      const path = join(directory, meta.name)
      const inspected = await inspectRegularFile(path, this.config.maxAssetBytes)
      if (inspected === undefined) {
        rows.push({ ...base, name: meta.name, path, state: 'missing', reason: 'bytes-missing' })
        continue
      }
      rows.push({ ...base, name: meta.name, path, state: 'eligible', sha256: inspected.sha256, size: inspected.size })
    }
    return rows
  }

  /** Inventory one explicit attachment or delivery descriptor. */
  private async scanExplicit(source: ExplicitFileSource, knownOwners: ReadonlySet<string>): Promise<ImportRow[]> {
    const name = basename(source.path)
    const base = { ownerId: source.ownerId, sourceKind: source.kind, sourceScope: source.scopeId, legacyKey: source.legacyKey }
    if (!knownOwners.has(source.ownerId)) return [{ ...base, name, path: source.path, state: 'unknown', reason: 'unknown-owner' }]
    const inspected = await inspectRegularFile(source.path, this.config.maxAssetBytes)
    if (inspected === undefined) return [{ ...base, name, path: source.path, state: 'missing', reason: 'bytes-missing' }]
    return [{ ...base, name, path: source.path, state: 'eligible', sha256: inspected.sha256, size: inspected.size }]
  }

  /** Read one legacy file through an owner-independent safe open. */
  private async readLegacyFile(path: string): Promise<Uint8Array> {
    const inspected = await inspectRegularFile(path, this.config.maxAssetBytes)
    if (inspected === undefined) throw new SpaceImportError('missing', 'legacy file is not readable')
    return inspected.bytes
  }

  /** Read one imported object through the platform store. */
  private async readObject(ownerId: string, blobId: string): Promise<Uint8Array> {
    const opened = await this.blobs.open(ownerId, blobId)
    const chunks: Buffer[] = []
    for await (const chunk of opened.stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
    return Buffer.concat(chunks)
  }

  /** Current time as an ISO timestamp. */
  private now(): string {
    return this.clock().toISOString()
  }
}

/** Inspect one regular file and compute its digest. */
async function inspectRegularFile(path: string, maxBytes: number): Promise<{ bytes: Uint8Array; sha256: string; size: number } | undefined> {
  const info = await lstat(path).catch(() => undefined)
  if (info === undefined || info.isSymbolicLink() || !info.isFile()) return undefined
  const handle = await open(path, constants.O_RDONLY | noFollowFlag()).catch(() => undefined)
  if (handle === undefined) return undefined
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink > 1 || opened.size > maxBytes) return undefined
    const bytes = await handle.readFile()
    return { bytes, sha256: sha256(bytes), size: bytes.length }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** O_NOFOLLOW where the platform supports it. */
function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
}

/** SHA-256 hex of one buffer. */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Media type by file extension. */
function mimeOf(name: string): string {
  return MIME_BY_EXTENSION[/\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}

/** Count one inventory. */
function countOf(rows: readonly ImportRow[]): ScanCounts {
  const counts = { scanned: rows.length, eligible: 0, missing: 0, conflict: 0, unknown: 0, excluded: 0 }
  for (const row of rows) counts[row.state] += 1
  return counts
}
