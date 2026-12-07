/**
 * Snapshot and stage the files one `deliverables/presented` event declared.
 *
 * The Runtime is the trusted host for its own session: the event carries the
 * formal delivery list, and only those files are read. Each file is opened once
 * and validated (regular file, single link, bounded size) before its bytes are
 * posted to the platform's internal surface with the runtime capability token.
 * A file that cannot be read is reported and skipped; the next file is still
 * archived.
 *
 * @module @deepseek-ai/dsh-api-space-bridge/archive
 */

import { basename, isAbsolute, resolve } from 'node:path'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

/** One presented file as the delivery event declares it. */
export interface PresentedFileRef {
  readonly path: string
  readonly description?: string
}

/** One `deliverables/presented` payload. */
export interface PresentedEvent {
  readonly turn: number
  readonly callId: string
  readonly files: readonly PresentedFileRef[]
}

/** Platform connection and limits. */
export interface ArchiveTarget {
  readonly apiUrl: string
  readonly capability: string
  readonly maxFileBytes: number
  readonly timeoutMs: number
}

/** Outcome of one file. */
export interface ArchiveOutcome {
  readonly index: number
  readonly ok: boolean
  /** Stable failure code; never contains a path or bytes. */
  readonly code?: string
}

/** Extension map used for the staged media type. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/**
 * Stage every file of one presented event.
 * @param target - platform URL, capability token, and limits.
 * @param sessionId - conversation id.
 * @param seq - session event sequence.
 * @param cwd - session working directory, when recorded.
 * @param event - presented event payload.
 * @param fetchImpl - fetch implementation, injectable for tests.
 * @returns one outcome per presented file, in event order.
 */
export async function archivePresented(
  target: ArchiveTarget,
  sessionId: string,
  seq: number,
  cwd: string | undefined,
  event: PresentedEvent,
  fetchImpl: typeof fetch = fetch,
): Promise<ArchiveOutcome[]> {
  const outcomes: ArchiveOutcome[] = []
  for (let index = 0; index < event.files.length; index += 1) {
    const file = event.files[index]
    if (file === undefined) continue
    outcomes.push(await stageFile(target, sessionId, seq, cwd, file, index, fetchImpl))
  }
  return outcomes
}

/**
 * Resolve, read, and post one presented file.
 * @param target - platform connection.
 * @param sessionId - conversation id.
 * @param seq - event sequence.
 * @param cwd - session working directory.
 * @param file - presented file.
 * @param index - index inside the event.
 * @param fetchImpl - fetch implementation.
 * @returns the file outcome.
 */
async function stageFile(
  target: ArchiveTarget,
  sessionId: string,
  seq: number,
  cwd: string | undefined,
  file: PresentedFileRef,
  index: number,
  fetchImpl: typeof fetch,
): Promise<ArchiveOutcome> {
  try {
    const path = resolvePresentedPath(file.path, cwd)
    const bytes = await readRegularFile(path, target.maxFileBytes)
    const name = basename(path) === '' ? 'file' : basename(path)
    const mime = MIME_BY_EXTENSION[/\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream'
    const query = new URLSearchParams({
      sessionId,
      seq: String(seq),
      index: String(index),
      name,
      mime,
    })
    const response = await fetchImpl(`${target.apiUrl.replace(/\/$/, '')}/api/space/internal/deliveries/stage?${query.toString()}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${target.capability}`,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(bytes).buffer,
      signal: AbortSignal.timeout(target.timeoutMs),
    })
    if (!response.ok) {
      return { index, ok: false, code: `http-${String(response.status)}` }
    }
    return { index, ok: true }
  } catch (error) {
    return { index, ok: false, code: errorCode(error) }
  }
}

/**
 * Resolve a presented path against the session working directory.
 * @param path - absolute or session-relative path.
 * @param cwd - session working directory, when recorded.
 * @returns the absolute path.
 * @throws {Error} when a relative path has no recorded working directory.
 */
export function resolvePresentedPath(path: string, cwd: string | undefined): string {
  if (isAbsolute(path)) return path
  if (cwd === undefined || cwd === '') throw new Error('session-cwd-missing')
  return resolve(cwd, path)
}

/**
 * Read one regular file from one opened handle.
 * @param path - absolute path.
 * @param maxBytes - size limit.
 * @returns the file bytes.
 * @throws {Error} with a stable code for a link, directory, oversized, empty, or unreadable file.
 */
async function readRegularFile(path: string, maxBytes: number): Promise<Uint8Array> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw new Error('symbolic-link')
  if (!info.isFile()) throw new Error('not-regular')
  const handle = await open(path, constants.O_RDONLY | noFollowFlag())
  try {
    const opened = await handle.stat()
    if (!opened.isFile()) throw new Error('not-regular')
    if (opened.nlink > 1) throw new Error('hard-link')
    if (opened.size === 0) throw new Error('empty-file')
    if (opened.size > maxBytes) throw new Error('too-large')
    return await handle.readFile()
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** O_NOFOLLOW where the platform supports it. */
function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
}

/**
 * Extract a stable code from one thrown value.
 * @param error - thrown value.
 * @returns the error's `code` property, or a generic marker.
 */
function errorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof (error as NodeJS.ErrnoException).code === 'string') {
    return (error as NodeJS.ErrnoException).code ?? 'unreadable'
  }
  return error instanceof Error ? error.message : 'unreadable'
}
