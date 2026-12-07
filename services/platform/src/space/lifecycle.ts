/**
 * Retention and orphan cleanup of the asset space.
 *
 * Only three classes of bytes are deleted: expired upload staging, objects no
 * version row references, and trashed assets whose retention passed with no
 * active reference. Every object is deleted before its metadata row, and a
 * failed object delete leaves the row for the next sweep, so cleanup can run
 * repeatedly without losing a referenced byte.
 *
 * @module @deepseek-ai/dsh-platform-services/space/lifecycle
 */

import { lstat, readdir, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { SpaceConfig, SpacePaths } from './config.ts'
import type { SpaceBlobStore } from './blob-store.ts'
import type { SpaceQuotaStore } from './quota.ts'
import type { SpaceStore } from './store.ts'

/** Facts one cleanup sweep reports. */
export interface SweepReport {
  readonly expiredUploads: number
  readonly purgedAssets: number
  readonly releasedBytes: number
  readonly orphanObjects: number
  readonly staleStaging: number
}

/** One trashed asset eligible for purge. */
interface PurgeCandidate {
  readonly ownerId: string
  readonly id: string
}

/** Retention and orphan cleanup. */
export class SpaceLifecycle {
  private readonly config: SpaceConfig
  private readonly paths: SpacePaths
  private readonly store: SpaceStore
  private readonly blobs: SpaceBlobStore
  private readonly quota: SpaceQuotaStore
  private readonly clock: () => Date

  /**
   * @param config - resolved space configuration.
   * @param paths - derived directories.
   * @param store - relational store.
   * @param blobs - object store.
   * @param quota - byte accounting.
   * @param clock - injectable clock.
   */
  constructor(config: SpaceConfig, paths: SpacePaths, store: SpaceStore, blobs: SpaceBlobStore, quota: SpaceQuotaStore, clock: () => Date) {
    this.config = config
    this.paths = paths
    this.store = store
    this.blobs = blobs
    this.quota = quota
    this.clock = clock
  }

  /**
   * Run one cleanup sweep.
   * @returns counts of everything this sweep changed.
   */
  async sweep(): Promise<SweepReport> {
    const now = this.clock()
    const iso = now.toISOString()
    const expiredUploads = await this.expireUploads(iso)
    const purge = await this.purgeTrash(now)
    const orphanObjects = await this.sweepOrphans(now)
    const staleStaging = await this.sweepStaging(now)
    return { expiredUploads, purgedAssets: purge.assets, releasedBytes: purge.bytes, orphanObjects, staleStaging }
  }

  /** Expire uploads whose reservation deadline passed. */
  private async expireUploads(iso: string): Promise<number> {
    let expired = 0
    for (const row of this.store.expiredUploads(iso)) {
      const released = this.store.closeUpload(row.ownerId, row.id, 'expired', iso)
      this.quota.release(row.ownerId, released, iso)
      await this.blobs.discardStaging(row.id).catch(() => undefined)
      expired += 1
    }
    return expired
  }

  /** Purge trashed assets past retention with no active reference. */
  private async purgeTrash(now: Date): Promise<{ assets: number; bytes: number }> {
    const cutoff = new Date(now.getTime() - this.config.trashRetentionDays * 24 * 60 * 60 * 1000).toISOString()
    let assets = 0
    let bytes = 0
    for (const candidate of this.store.purgeableAssets(cutoff, 100) as PurgeCandidate[]) {
      const versions = this.store.versionsOfAsset(candidate.ownerId, candidate.id)
      let removed = true
      for (const version of versions) {
        try {
          await this.blobs.removeObject(candidate.ownerId, version.blobId)
        } catch {
          // A missing object is already gone; any other failure keeps the row so
          // the next sweep can retry instead of losing a referenced object.
          const present = await lstat(this.blobs.objectPath(candidate.ownerId, version.blobId)).then(() => true).catch(() => false)
          if (present) {
            removed = false
            break
          }
        }
      }
      if (!removed) continue
      const released = this.store.purgeAsset(candidate.ownerId, candidate.id)
      this.quota.consume(candidate.ownerId, released, now.toISOString())
      this.store.appendEvent({
        ownerId: candidate.ownerId,
        actor: 'system',
        action: 'asset.purge',
        targetId: candidate.id,
        requestId: `gc-${now.toISOString()}`,
        result: 'success',
        createdAt: now.toISOString(),
      })
      assets += 1
      bytes += released
    }
    return { assets, bytes }
  }

  /** Delete object files no committed blob row references. */
  private async sweepOrphans(now: Date): Promise<number> {
    const expected = new Set<string>()
    for (const blob of this.store.knownBlobs()) {
      expected.add(this.blobs.objectPath(blob.ownerId, blob.blobId))
    }
    const cutoff = now.getTime() - this.config.orphanGraceMs
    let removed = 0
    for (const path of await listFiles(this.paths.objects)) {
      if (expected.has(path)) continue
      const info = await lstat(path).catch(() => undefined)
      if (info === undefined || !info.isFile() || info.mtimeMs > cutoff) continue
      await unlink(path).catch(() => undefined)
      removed += 1
    }
    return removed
  }

  /** Delete staging directories no open upload owns. */
  private async sweepStaging(now: Date): Promise<number> {
    const live = new Set(this.store.liveUploadIds())
    const cutoff = now.getTime() - this.config.orphanGraceMs
    let removed = 0
    const entries = await readdir(this.paths.staging, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || live.has(entry.name)) continue
      const path = join(this.paths.staging, entry.name)
      const info = await lstat(path).catch(() => undefined)
      if (info === undefined || info.mtimeMs > cutoff) continue
      await rm(path, { recursive: true, force: true }).catch(() => undefined)
      removed += 1
    }
    return removed
  }
}

/**
 * List every regular file below a directory.
 * @param root - directory to walk.
 * @returns absolute file paths.
 */
async function listFiles(root: string): Promise<string[]> {
  const files: string[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...await listFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}
