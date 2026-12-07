/**
 * Copy one delivered file from a task output tree without trusting its path.
 *
 * The task executor may write anything under `/output`, including symbolic
 * links, hard links, absolute paths, and files that change while a delivery is
 * being archived. This module resolves the requested path segment by segment,
 * opens the final file once, verifies the opened handle (regular file, single
 * link, bounded size), and copies from that handle. A path replaced after the
 * open no longer affects the bytes that are copied.
 *
 * @module @deepseek-ai/dsh-platform-services/space/delivery
 */

import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { SpaceError } from './errors.ts'

/** One safely copied delivery file. */
export interface CopiedDeliverable {
  readonly relativePath: string
  readonly destination: string
  readonly size: number
  readonly sha256: string
}

/** Input of one delivery copy. */
export interface CopyDeliverableInput {
  /** Absolute root of the task output tree. */
  readonly outputRoot: string
  /** Browser-visible path relative to the output root. */
  readonly relativePath: string
  /** Absolute destination directory controlled by the platform. */
  readonly destinationRoot: string
  /** Server-generated destination file name. */
  readonly destinationName: string
  /** Largest accepted delivery. */
  readonly maxBytes: number
}

/**
 * Copy one regular file out of a task output tree.
 * @param input - roots, relative path, destination name, and size limit.
 * @returns the copied size, digest, and destination.
 * @throws {SpaceError} `invalid-name` for an escaping or malformed path, `not-found` when the file is absent,
 * `storage-unavailable` for a symbolic link, hard link, non-regular file, oversized file, or unreadable output.
 */
export async function copyDeliverable(input: CopyDeliverableInput): Promise<CopiedDeliverable> {
  const segments = safeSegments(input.relativePath)
  const root = resolve(input.outputRoot)
  let current = root
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment)
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined) throw new SpaceError('not-found', 404, 'The delivered file is not present.')
    if (info.isSymbolicLink()) throw new SpaceError('storage-unavailable', 409, 'The delivery path contains a symbolic link.')
    if (!info.isDirectory()) throw new SpaceError('storage-unavailable', 409, 'The delivery path contains a non-directory entry.')
  }
  const finalPath = join(current, segments[segments.length - 1] ?? '')
  const handle = await open(finalPath, constants.O_RDONLY | noFollowFlag()).catch(() => undefined)
  if (handle === undefined) throw new SpaceError('not-found', 404, 'The delivered file is not present.')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new SpaceError('storage-unavailable', 409, 'The delivered path is not a regular file.')
    if (info.nlink > 1) throw new SpaceError('storage-unavailable', 409, 'The delivered path is a hard link.')
    if (info.size > input.maxBytes) throw new SpaceError('upload-too-large', 413, 'The delivered file exceeds the maximum asset size.')
    if (info.size === 0) throw new SpaceError('upload-empty', 422, 'An empty file cannot be delivered.')
    await mkdir(input.destinationRoot, { recursive: true, mode: 0o700 })
    const destination = join(input.destinationRoot, input.destinationName)
    const hash = createHash('sha256')
    let size = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback): void {
        size += chunk.length
        if (size > input.maxBytes) {
          callback(new SpaceError('upload-too-large', 413, 'The delivered file exceeds the maximum asset size.'))
          return
        }
        hash.update(chunk)
        callback(null, chunk)
      },
    })
    await pipeline(handle.createReadStream({ autoClose: false }), meter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
    return { relativePath: input.relativePath, destination, size, sha256: hash.digest('hex') }
  } catch (error) {
    if (error instanceof SpaceError) throw error
    throw new SpaceError('storage-unavailable', 503, 'The delivered file could not be copied.')
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/**
 * Split one browser-visible delivery path into safe segments.
 * @param path - path relative to the task output root.
 * @returns the segments.
 * @throws {SpaceError} `invalid-name` for an empty, absolute, parent-traversing, or control-character path.
 */
export function safeSegments(path: string): string[] {
  if (path.trim() === '' || path.length > 1024) throw new SpaceError('invalid-name', 422, 'The delivery path is empty or too long.')
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith('\\')) throw new SpaceError('invalid-name', 422, 'The delivery path must be relative.')
  if (/[\u0000-\u001f\u007f]/.test(path)) throw new SpaceError('invalid-name', 422, 'The delivery path contains control characters.')
  const segments = path.split(/[\\/]+/).filter(segment => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.some(segment => segment === '..')) {
    throw new SpaceError('invalid-name', 422, 'The delivery path leaves the task output directory.')
  }
  return segments
}

/** O_NOFOLLOW where the platform supports it; zero elsewhere. */
function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
}
