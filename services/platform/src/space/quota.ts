/**
 * Byte accounting for the asset space.
 *
 * A reservation is taken before an upload body is accepted and settled when the
 * version commits, so two concurrent uploads cannot both consume the last free
 * bytes. Every update is a conditional single statement: SQLite and PostgreSQL
 * then give the same check-and-set behavior without a read-modify-write race.
 *
 * @module @deepseek-ai/dsh-platform-services/space/quota
 */

import type { SyncDatabase } from '../storage/database.ts'
import { SpaceError } from './errors.ts'
import type { SpaceQuota } from './types.ts'

/** Read one bigint column as a JavaScript number. */
function asNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value)
  return 0
}

/** One row of the quota table. */
interface QuotaRow {
  owner_id: unknown
  used_bytes: unknown
  reserved_bytes: unknown
  limit_bytes: unknown
  updated_at: unknown
}

/** Byte accounting store. */
export class SpaceQuotaStore {
  private readonly database: SyncDatabase

  /** @param database - open metadata database. */
  constructor(database: SyncDatabase) {
    this.database = database
  }

  /**
   * Create the owner's quota row when it does not exist.
   * @param ownerId - owning user.
   * @param limitBytes - quota recorded for a new owner.
   * @param now - ISO timestamp.
   */
  ensure(ownerId: string, limitBytes: number, now: string): void {
    this.database
      .prepare(
        'INSERT INTO space_quotas (owner_id, used_bytes, reserved_bytes, limit_bytes, updated_at) VALUES (?, 0, 0, ?, ?) ON CONFLICT (owner_id) DO NOTHING',
      )
      .run(ownerId, limitBytes, now)
  }

  /**
   * Read the owner's quota row.
   * @param ownerId - owning user.
   * @param limitBytes - limit applied when the row is created by this call.
   * @param now - ISO timestamp.
   * @returns the current accounting.
   */
  read(ownerId: string, limitBytes: number, now: string): SpaceQuota {
    this.ensure(ownerId, limitBytes, now)
    const row = this.database
      .prepare('SELECT owner_id, used_bytes, reserved_bytes, limit_bytes, updated_at FROM space_quotas WHERE owner_id = ?')
      .get(ownerId) as QuotaRow | undefined
    if (row === undefined) throw new SpaceError('internal', 500, 'The quota row could not be read.')
    return {
      ownerId,
      usedBytes: asNumber(row.used_bytes),
      reservedBytes: asNumber(row.reserved_bytes),
      limitBytes: asNumber(row.limit_bytes),
      updatedAt: String(row.updated_at),
    }
  }

  /**
   * Reserve bytes for one upload.
   * @param ownerId - owning user.
   * @param bytes - requested reservation.
   * @param now - ISO timestamp.
   * @throws {SpaceError} `quota-exceeded` when used plus reserved plus bytes exceeds the limit.
   */
  reserve(ownerId: string, bytes: number, now: string): void {
    const result = this.database
      .prepare(
        'UPDATE space_quotas SET reserved_bytes = reserved_bytes + ?, updated_at = ? WHERE owner_id = ? AND used_bytes + reserved_bytes + ? <= limit_bytes',
      )
      .run(bytes, now, ownerId, bytes)
    if (result.changes !== 1) throw new SpaceError('quota-exceeded', 409, 'The personal space quota would be exceeded.')
  }

  /**
   * Release a reservation that will not become an asset.
   * @param ownerId - owning user.
   * @param bytes - reservation to release.
   * @param now - ISO timestamp.
   */
  release(ownerId: string, bytes: number, now: string): void {
    this.database
      .prepare(
        'UPDATE space_quotas SET reserved_bytes = CASE WHEN reserved_bytes >= ? THEN reserved_bytes - ? ELSE 0 END, updated_at = ? WHERE owner_id = ?',
      )
      .run(bytes, bytes, now, ownerId)
  }

  /**
   * Convert a reservation into used bytes.
   * @param ownerId - owning user.
   * @param reservedBytes - reservation taken when the upload started.
   * @param usedBytes - bytes the committed version occupies.
   * @param now - ISO timestamp.
   */
  settle(ownerId: string, reservedBytes: number, usedBytes: number, now: string): void {
    this.database
      .prepare(
        'UPDATE space_quotas SET reserved_bytes = CASE WHEN reserved_bytes >= ? THEN reserved_bytes - ? ELSE 0 END, used_bytes = used_bytes + ?, updated_at = ? WHERE owner_id = ?',
      )
      .run(reservedBytes, reservedBytes, usedBytes, now, ownerId)
  }

  /**
   * Release used bytes after a trashed asset's object is deleted.
   * @param ownerId - owning user.
   * @param bytes - object size.
   * @param now - ISO timestamp.
   */
  consume(ownerId: string, bytes: number, now: string): void {
    this.database
      .prepare(
        'UPDATE space_quotas SET used_bytes = CASE WHEN used_bytes >= ? THEN used_bytes - ? ELSE 0 END, updated_at = ? WHERE owner_id = ?',
      )
      .run(bytes, bytes, now, ownerId)
  }
}
