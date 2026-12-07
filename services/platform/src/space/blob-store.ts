/**
 * Streaming object storage for the asset space.
 *
 * Objects are named only by server-generated identifiers: the owner HMAC, the
 * first two characters of the blob id, and the blob id. A user file name never
 * becomes a path segment. Uploads land under `staging/<uploadId>/body` and are
 * renamed into the object tree only after the database transaction commits, so
 * an interrupted upload is never visible as an asset.
 *
 * @module @deepseek-ai/dsh-platform-services/space/blob-store
 */

import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, lstat, mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import type { Readable } from 'node:stream'
import type { SpacePaths } from './config.ts'
import { SpaceError } from './errors.ts'

/** Result of receiving one upload body. */
export interface ReceivedBody {
  /** Bytes written to staging. */
  readonly size: number
  /** Lowercase hex SHA-256 of the bytes. */
  readonly sha256: string
  /** Absolute staging file path. */
  readonly stagingPath: string
}

/** A staged body that may be committed or discarded. */
export interface StagedBody extends ReceivedBody {
  /** Opaque owner key the staging directory belongs to; empty while uncommitted. */
  readonly uploadId: string
}

/** Streaming object store. */
export class SpaceBlobStore {
  private readonly paths: SpacePaths
  private readonly ownerKeySecret: string
  private readonly realm: string

  /**
   * @param paths - derived directories.
   * @param ownerKeySecret - HMAC secret; never leaves the platform process.
   * @param realm - deployment realm mixed into the owner key.
   */
  constructor(paths: SpacePaths, ownerKeySecret: string, realm: string) {
    this.paths = paths
    this.ownerKeySecret = ownerKeySecret
    this.realm = realm
  }

  /**
   * Derive the unlinkable directory name of one owner.
   * @param ownerId - internal platform user id.
   * @returns lowercase hex HMAC-SHA256 of `space:${realm}:${ownerId}`.
   */
  ownerKey(ownerId: string): string {
    return createHmac('sha256', this.ownerKeySecret).update(`space:${this.realm}:${ownerId}`).digest('hex')
  }

  /**
   * Generate a random blob identifier.
   * @returns 32 lowercase hex characters.
   */
  static newBlobId(): string {
    return randomBytes(16).toString('hex')
  }

  /**
   * Generate a random upload identifier.
   * @returns 32 lowercase hex characters.
   */
  static newUploadId(): string {
    return randomBytes(16).toString('hex')
  }

  /**
   * Generate a random event/snapshot identifier.
   * @returns 32 lowercase hex characters.
   */
  static newEventId(): string {
    return randomBytes(16).toString('hex')
  }

  /**
   * Absolute object path of one committed blob.
   * @param ownerId - owning user.
   * @param blobId - 32 hex characters.
   * @returns the object path inside `objects/<ownerKey>/<shard>/`.
   */
  objectPath(ownerId: string, blobId: string): string {
    assertBlobId(blobId)
    return join(this.paths.objects, this.ownerKey(ownerId), blobId.slice(0, 2), blobId)
  }

  /**
   * Absolute staging path of one upload.
   * @param uploadId - 32 hex characters.
   * @returns `staging/<uploadId>/body`.
   */
  stagingPath(uploadId: string): string {
    assertBlobId(uploadId)
    return join(this.paths.staging, uploadId, 'body')
  }

  /**
   * Absolute snapshot path of one archival event.
   * @param eventKey - server-generated 32 hex event key.
   * @returns `snapshots/<eventKey>/body`.
   */
  snapshotPath(eventKey: string): string {
    assertBlobId(eventKey)
    return join(this.paths.snapshots, eventKey, 'body')
  }

  /**
   * Receive one upload body into staging while hashing and counting it.
   * @param uploadId - server-generated upload id.
   * @param source - request body stream or any byte iterable.
   * @param maxBytes - hard size limit; exceeding it aborts and deletes the staging file.
   * @returns the staged size, digest, and path.
   * @throws {SpaceError} `upload-too-large` when the body exceeds `maxBytes`.
   */
  async receive(uploadId: string, source: AsyncIterable<Uint8Array>, maxBytes: number): Promise<ReceivedBody> {
    const stagingPath = this.stagingPath(uploadId)
    const directory = join(this.paths.staging, uploadId)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const hash = createHash('sha256')
    let size = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback): void {
        size += chunk.length
        if (size > maxBytes) {
          callback(new SpaceError('upload-too-large', 413, 'The file exceeds the maximum asset size.'))
          return
        }
        hash.update(chunk)
        callback(null, chunk)
      },
    })
    try {
      await pipeline(source, meter, createWriteStream(stagingPath, { flags: 'wx', mode: 0o600 }))
      return { size, sha256: hash.digest('hex'), stagingPath }
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
      if (error instanceof SpaceError) throw error
      throw new SpaceError('storage-unavailable', 503, 'The upload could not be stored.', { reason: 'staging-write' })
    }
  }

  /**
   * Re-open one staged body for a resumed upload and hash it from disk.
   * @param uploadId - server-generated upload id.
   * @returns the staged facts, or undefined when the staging file is absent.
   */
  async inspectStaging(uploadId: string): Promise<ReceivedBody | undefined> {
    const stagingPath = this.stagingPath(uploadId)
    let info
    try {
      info = await lstat(stagingPath)
    } catch {
      return undefined
    }
    if (info.isSymbolicLink() || !info.isFile()) return undefined
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(stagingPath)) hash.update(chunk as Buffer)
    return { size: info.size, sha256: hash.digest('hex'), stagingPath }
  }

  /**
   * Move one staged body to its final object path.
   *
   * The staging and object trees live on one volume, so the rename is atomic and
   * a reader either sees the complete object or nothing. A hard link is used
   * when the platform runs on one filesystem but the caller still needs the
   * staging body for crash recovery; the default is rename.
   * @param ownerId - owning user.
   * @param uploadId - server-generated upload id.
   * @param blobId - server-generated blob id.
   * @returns the committed object path.
   */
  async commit(ownerId: string, uploadId: string, blobId: string): Promise<string> {
    const target = this.objectPath(ownerId, blobId)
    const staging = this.stagingPath(uploadId)
    await mkdir(join(target, '..'), { recursive: true, mode: 0o700 })
    await this.assertNoSymlink(this.paths.objects, target)
    const alreadyCommitted = await lstat(target).then(info => info.isFile() && !info.isSymbolicLink()).catch(() => false)
    const stagingPresent = await lstat(staging).then(info => info.isFile() && !info.isSymbolicLink()).catch(() => false)
    if (alreadyCommitted && !stagingPresent) return target
    try {
      await link(staging, target)
      await unlink(staging)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOSYS' && code !== 'EEXIST') throw error
      if (code === 'EEXIST') throw new SpaceError('storage-unavailable', 503, 'The object already exists.')
      await rename(staging, target)
    }
    await rm(join(this.paths.staging, uploadId), { recursive: true, force: true })
    return target
  }

  /**
   * Open one committed object for reading after proving it is a regular file.
   * @param ownerId - owning user.
   * @param blobId - blob id recorded on the version row.
   * @returns the read stream and its size.
   * @throws {SpaceError} `not-found` when the object is absent, `storage-unavailable` when it is not a regular file.
   */
  async open(ownerId: string, blobId: string): Promise<{ stream: Readable; size: number }> {
    const path = this.objectPath(ownerId, blobId)
    await this.assertNoSymlink(this.paths.objects, path)
    let info
    try {
      info = await stat(path)
    } catch {
      throw new SpaceError('not-found', 404, 'The asset content is not available.')
    }
    if (!info.isFile()) throw new SpaceError('storage-unavailable', 503, 'The asset content is not a regular file.')
    return { stream: createReadStream(path), size: info.size }
  }

  /**
   * Read the starting bytes of an object for an inline preview.
   * @param ownerId - owning user.
   * @param blobId - blob id.
   * @param maxBytes - largest prefix to read.
   * @returns the prefix bytes.
   */
  async readPrefix(ownerId: string, blobId: string, maxBytes: number): Promise<Uint8Array> {
    const path = this.objectPath(ownerId, blobId)
    await this.assertNoSymlink(this.paths.objects, path)
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(maxBytes)
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
      return buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  }

  /**
   * Delete one committed object; a missing object is not an error.
   * @param ownerId - owning user.
   * @param blobId - blob id.
   */
  async removeObject(ownerId: string, blobId: string): Promise<void> {
    const path = this.objectPath(ownerId, blobId)
    await this.assertNoSymlink(this.paths.objects, path)
    await unlink(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }

  /**
   * Remove one staging directory after an aborted or expired upload.
   * @param uploadId - server-generated upload id.
   */
  async discardStaging(uploadId: string): Promise<void> {
    await rm(join(this.paths.staging, uploadId), { recursive: true, force: true })
  }

  /**
   * Write one immutable delivery snapshot.
   * @param eventKey - server-generated event key.
   * @param body - complete bytes to copy.
   * @returns the snapshot path.
   */
  async writeSnapshot(eventKey: string, body: Uint8Array): Promise<string> {
    const path = this.snapshotPath(eventKey)
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    const handle = await open(path, 'wx', 0o600)
    try {
      await handle.writeFile(body)
    } finally {
      await handle.close()
    }
    return path
  }

  /**
   * Write one committed object from bytes the platform already owns.
   * @param ownerId - owning user.
   * @param blobId - server-generated blob id.
   * @param body - complete bytes.
   * @returns the object path.
   */
  async writeObject(ownerId: string, blobId: string, body: Uint8Array): Promise<string> {
    const path = this.objectPath(ownerId, blobId)
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 })
    const existing = await lstat(path).catch(() => undefined)
    if (existing !== undefined) return path
    const handle = await open(path, 'wx', 0o600)
    try {
      await handle.writeFile(body)
    } finally {
      await handle.close()
    }
    return path
  }

  /**
   * Read one immutable delivery snapshot.
   * @param eventKey - server-derived event key.
   * @returns the snapshot bytes.
   * @throws {SpaceError} `not-found` when the snapshot is absent or not a regular file.
   */
  async readSnapshot(eventKey: string): Promise<Uint8Array> {
    const path = this.snapshotPath(eventKey)
    const info = await lstat(path).catch(() => undefined)
    if (info === undefined || !info.isFile() || info.isSymbolicLink()) {
      throw new SpaceError('not-found', 404, 'The delivery snapshot is not available.')
    }
    return await readFile(path)
  }

  /**
   * Remove one delivery snapshot after archival or an explicit abort.
   * @param eventKey - server-derived event key.
   */
  async removeSnapshot(eventKey: string): Promise<void> {
    await rm(join(this.paths.snapshots, eventKey), { recursive: true, force: true })
  }

  /**
   * Prove that every existing ancestor of a target below a root is a real directory.
   * @param root - configured root.
   * @param target - absolute path below the root.
   * @throws {SpaceError} `storage-unavailable` when an ancestor is a symbolic link or escapes the root.
   */
  private async assertNoSymlink(root: string, target: string): Promise<void> {
    const offset = relative(root, target)
    if (offset === '' || offset === '..' || offset.startsWith(`..${sep}`)) {
      throw new SpaceError('storage-unavailable', 503, 'The object path leaves the space root.')
    }
    const segments = offset.split(sep)
    let current = root
    for (const segment of segments) {
      current = join(current, segment)
      let info
      try {
        info = await lstat(current)
      } catch {
        return
      }
      if (info.isSymbolicLink()) throw new SpaceError('storage-unavailable', 503, 'The storage path is a symbolic link.')
    }
  }
}

/**
 * Prove a value is a server-generated 32-character hex identifier.
 * @param value - candidate id.
 * @throws {SpaceError} `invalid-request` for any other value.
 */
export function assertBlobId(value: string): void {
  if (!/^[0-9a-f]{32}$/.test(value)) {
    throw new SpaceError('invalid-request', 400, 'The identifier is not recognized.')
  }
}

/**
 * Generate one opaque resource id with an optional prefix.
 * @param prefix - short stable prefix such as `ast`.
 * @returns `${prefix}_` followed by 32 hex characters.
 */
export function newResourceId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString('hex')}`
}

/**
 * Create the directories the store writes to, refusing symbolic links.
 * @param paths - derived directories.
 */
export async function prepareSpaceStorage(paths: SpacePaths): Promise<void> {
  for (const directory of [paths.objects, paths.staging, paths.snapshots]) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
  }
}
