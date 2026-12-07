/**
 * Durable archival of finished AI deliveries.
 *
 * A delivery is staged as an immutable snapshot keyed by the trusted event
 * coordinates `(owner, session, seq, item index)`. The worker copies that
 * snapshot into the object tree and creates one asset version in a short
 * transaction; a duplicate event finds the same row and creates nothing new.
 * When the snapshot is missing the worker fails loudly instead of copying a
 * later file from the original path.
 *
 * @module @deepseek-ai/dsh-platform-services/space/outbox
 */

import { createHash } from 'node:crypto'
import type { SpaceConfig, SpacePaths } from './config.ts'
import type { SpaceBlobStore } from './blob-store.ts'
import { SpaceBlobStore as BlobStore } from './blob-store.ts'
import { SpaceError } from './errors.ts'
import type { SpaceQuotaStore } from './quota.ts'
import { SpaceStore, validateName, type OutboxRow } from './store.ts'
import type { SpaceOutboxEntry } from './types.ts'

/** One delivery handed to the archival worker by the trusted host bridge. */
export interface StageDeliveryInput {
  readonly ownerId: string
  readonly sessionId: string
  readonly seq: number
  readonly itemIndex: number
  readonly name: string
  readonly mime: string
  readonly bytes: Uint8Array
  /** Origin of the bytes: a formal delivery or a chat attachment. */
  readonly source?: 'delivery' | 'chat' | undefined
  readonly folderId?: string | undefined
}

/** Result of staging one delivery. */
export interface StageDeliveryResult {
  readonly entry: SpaceOutboxEntry
  /** False when the same event had already been staged. */
  readonly created: boolean
}

/** Result of one worker pass. */
export interface OutboxPassResult {
  readonly processed: number
  readonly failed: number
  readonly requeued: number
}

/** Retry delays by attempt number. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000] as const
/** Largest batch one worker pass handles. */
const BATCH = 20
/** Lease length of one claimed row. */
const LEASE_MS = 2 * 60_000

/**
 * Derive the stable event key of one delivered file.
 *
 * The key never contains a host path: it mixes the owner, conversation, event
 * sequence, and item index, so a replayed event maps to the same row.
 * @param ownerId - owning user.
 * @param sessionId - conversation id.
 * @param seq - session event sequence.
 * @param itemIndex - index of the file inside the presented event.
 * @returns 32 lowercase hex characters.
 */
export function deliveryEventKey(ownerId: string, sessionId: string, seq: number, itemIndex: number): string {
  return createHash('sha256').update(`${ownerId}|${sessionId}|${String(seq)}|${String(itemIndex)}`).digest('hex').slice(0, 32)
}

/** Durable delivery archival worker. */
export class SpaceOutboxWorker {
  private readonly config: SpaceConfig
  private readonly store: SpaceStore
  private readonly blobs: SpaceBlobStore
  private readonly quota: SpaceQuotaStore
  private readonly clock: () => Date

  /**
   * @param config - resolved space configuration.
   * @param paths - derived directories; unused by the worker but kept for symmetry with other space services.
   * @param store - relational store.
   * @param blobs - object and snapshot store.
   * @param quota - byte accounting.
   * @param clock - injectable clock.
   */
  constructor(config: SpaceConfig, paths: SpacePaths, store: SpaceStore, blobs: SpaceBlobStore, quota: SpaceQuotaStore, clock: () => Date) {
    void paths
    this.config = config
    this.store = store
    this.blobs = blobs
    this.quota = quota
    this.clock = clock
  }

  /**
   * Stage one delivery snapshot without creating an asset yet.
   * @param input - trusted event coordinates and file bytes.
   * @returns the row and whether this call created it.
   * @throws {SpaceError} `upload-too-large`, `upload-empty`, `invalid-name`, or `quota-exceeded`.
   */
  async stage(input: StageDeliveryInput): Promise<StageDeliveryResult> {
    if (!this.config.enabled) throw new SpaceError('space-disabled', 503, 'The asset space is not enabled on this deployment.')
    const name = validateName(input.name)
    if (input.bytes.length === 0) throw new SpaceError('upload-empty', 422, 'An empty file cannot be archived.')
    if (input.bytes.length > this.config.maxAssetBytes) throw new SpaceError('upload-too-large', 413, 'The delivered file exceeds the maximum asset size.')
    const eventKey = deliveryEventKey(input.ownerId, input.sessionId, input.seq, input.itemIndex)
    const existing = this.store.outbox(input.ownerId, eventKey)
    if (existing !== undefined) return { entry: publicEntry(existing), created: false }
    const now = this.now()
    this.quota.ensure(input.ownerId, this.config.quotaBytes, now)
    this.quota.reserve(input.ownerId, input.bytes.length, now)
    try {
      await this.blobs.writeSnapshot(eventKey, input.bytes)
      return this.stageRow(input, eventKey, name, now)
    } catch (error) {
      this.quota.release(input.ownerId, input.bytes.length, now)
      throw error
    }
  }

  /**
   * Run one archival pass over due deliveries.
   * @returns counts of processed, failed, and recovered rows.
   */
  async process(): Promise<OutboxPassResult> {
    if (!this.config.enabled) return { processed: 0, failed: 0, requeued: 0 }
    const now = this.clock()
    const iso = now.toISOString()
    const requeued = this.recoverStaleLeases(iso)
    let processed = 0
    let failed = 0
    for (const row of this.store.dueOutbox(iso, BATCH)) {
      if (!this.store.claimOutbox(row.ownerId, row.eventKey, new Date(now.getTime() + LEASE_MS).toISOString())) continue
      try {
        const bytes = await this.blobs.readSnapshot(row.eventKey)
        if (bytes.length !== row.size || sha256(bytes) !== row.sha256) {
          throw new SpaceError('archive-failed', 409, 'The delivery snapshot does not match its recorded digest.')
        }
        await this.blobs.writeObject(row.ownerId, row.blobId, bytes)
        const completed = this.store.completeDelivery(row, iso)
        await this.blobs.removeSnapshot(row.eventKey).catch(() => undefined)
        this.store.appendEvent({ ownerId: row.ownerId, actor: 'system', action: 'delivery.ready', targetId: completed.versionId, requestId: `outbox-${row.eventKey}`, result: 'success', createdAt: iso })
        processed += 1
      } catch (error) {
        this.fail(row, error, now)
        failed += 1
      }
    }
    return { processed, failed, requeued }
  }

  /**
   * Requeue one retryable or failed delivery for an immediate attempt.
   * @param ownerId - owning user.
   * @param eventKey - event key.
   * @returns true when the row was requeued.
   */
  retry(ownerId: string, eventKey: string): boolean {
    const row = this.store.outbox(ownerId, eventKey)
    if (row === undefined) throw new SpaceError('not-found', 404, 'The delivery does not exist.')
    if (row.state === 'ready') return false
    const now = this.now()
    if (row.state === 'failed') {
      this.quota.ensure(ownerId, this.config.quotaBytes, now)
      this.quota.reserve(ownerId, row.size, now)
    }
    return this.store.requeueOutbox(ownerId, eventKey, now)
  }

  /**
   * Read one delivery status.
   * @param ownerId - owning user.
   * @param eventKey - event key.
   * @returns the public row, or undefined.
   */
  status(ownerId: string, eventKey: string): SpaceOutboxEntry | undefined {
    const row = this.store.outbox(ownerId, eventKey)
    return row === undefined ? undefined : publicEntry(row)
  }

  /** Requeue rows whose worker lease expired after a crash. */
  private recoverStaleLeases(iso: string): number {
    let requeued = 0
    for (const row of this.store.expiredOutboxLeases(iso, BATCH)) {
      this.store.failOutbox(row, {
        state: 'retryable',
        attempts: row.attempts,
        retryAt: iso,
        lastError: 'worker-lease-expired',
        releaseReservation: false,
        now: iso,
      })
      requeued += 1
    }
    return requeued
  }

  /** Persist one staged row after its snapshot was written. */
  private stageRow(input: StageDeliveryInput, eventKey: string, name: string, now: string): StageDeliveryResult {
    const entry: OutboxRow = {
      ownerId: input.ownerId,
      eventKey,
      sessionId: input.sessionId,
      seq: input.seq,
      itemIndex: input.itemIndex,
      snapshotId: eventKey,
      blobId: BlobStore.newBlobId(),
      name,
      mime: input.mime === '' ? 'application/octet-stream' : input.mime,
      size: input.bytes.length,
      sha256: sha256(input.bytes),
      folderId: input.folderId ?? '',
      source: input.source ?? 'delivery',
      assetId: null,
      versionId: null,
      state: 'pending',
      attempts: 0,
      retryAt: null,
      leaseUntil: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    }
    const created = this.store.insertOutbox(entry)
    if (!created) {
      this.quota.release(input.ownerId, input.bytes.length, now)
      const existing = this.store.outbox(input.ownerId, eventKey)
      if (existing === undefined) throw new SpaceError('internal', 500, 'The delivery row could not be read.')
      return { entry: publicEntry(existing), created: false }
    }
    this.store.appendEvent({ ownerId: input.ownerId, actor: input.sessionId, action: 'delivery.stage', targetId: eventKey, requestId: `outbox-${eventKey}`, result: 'success', createdAt: now })
    return { entry: publicEntry(entry), created: true }
  }

  /** Record one failed attempt and schedule its retry. */
  private fail(row: OutboxRow, error: unknown, now: Date): void {
    const attempts = row.attempts + 1
    const failed = attempts >= RETRY_DELAYS_MS.length
    const delay = attempts <= 1 ? RETRY_DELAYS_MS[0] : attempts === 2 ? RETRY_DELAYS_MS[1] : RETRY_DELAYS_MS[2]
    const code = error instanceof SpaceError ? error.code : 'archive-failed'
    const iso = now.toISOString()
    this.store.failOutbox(row, {
      state: failed ? 'failed' : 'retryable',
      attempts,
      retryAt: failed ? null : new Date(now.getTime() + delay).toISOString(),
      lastError: code,
      releaseReservation: failed,
      now: iso,
    })
    this.store.appendEvent({ ownerId: row.ownerId, actor: 'system', action: 'delivery.fail', targetId: row.eventKey, requestId: `outbox-${row.eventKey}`, result: code, reasonCode: code, createdAt: iso })
  }

  /** Current time as an ISO timestamp. */
  private now(): string {
    return this.clock().toISOString()
  }
}

/**
 * Map one internal row to the public shape.
 * @param row - internal row.
 * @returns the public entry.
 */
function publicEntry(row: OutboxRow): SpaceOutboxEntry {
  return {
    ownerId: row.ownerId,
    eventKey: row.eventKey,
    sessionId: row.sessionId,
    seq: row.seq,
    itemIndex: row.itemIndex,
    snapshotId: row.snapshotId,
    blobId: row.blobId,
    name: row.name,
    mime: row.mime,
    size: row.size,
    sha256: row.sha256,
    folderId: row.folderId,
    source: row.source,
    assetId: row.assetId,
    versionId: row.versionId,
    state: row.state as SpaceOutboxEntry['state'],
    attempts: row.attempts,
    retryAt: row.retryAt,
    leaseUntil: row.leaseUntil,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** SHA-256 hex of one buffer. */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
