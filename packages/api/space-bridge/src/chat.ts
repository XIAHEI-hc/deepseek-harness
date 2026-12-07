/**
 * Archive the verbatim files a user message attached in a conversation.
 *
 * The attachment store already durably holds each file under an opaque
 * reference; this module reads that reference back through the store (never a
 * host path) and stages the bytes with the message's session/sequence and the
 * file's position in that message. A repeated event maps to the same delivery
 * key, so the library keeps one copy.
 *
 * @module @deepseek-ai/dsh-api-space-bridge/chat
 */

import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type { ArchiveTarget } from './archive.ts'

/** One durable file reference attached to a user message. */
export type ChatFileRef = FileAttachmentRef

/** Reader of one attachment's bytes. */
export type ChatFileReader = (ref: ChatFileRef) => AsyncIterable<Uint8Array>

/** Media type by extension. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  pdf: 'application/pdf',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/**
 * Stage every file attached to one user message.
 * @param target - platform connection and limits.
 * @param sessionId - conversation id.
 * @param seq - session event sequence.
 * @param files - durable file references in message order.
 * @param read - attachment reader.
 * @param fetchImpl - fetch implementation, injectable for tests.
 * @returns one outcome per file.
 */
export async function archiveChatFiles(
  target: ArchiveTarget,
  sessionId: string,
  seq: number,
  files: readonly ChatFileRef[],
  read: ChatFileReader,
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly index: number; readonly ok: boolean; readonly code?: string }[]> {
  const outcomes: { index: number; ok: boolean; code?: string }[] = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    if (file === undefined) continue
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of read(file)) {
        size += chunk.length
        if (size > target.maxFileBytes) throw new Error('too-large')
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const query = new URLSearchParams({
        sessionId,
        seq: String(seq),
        index: String(index),
        name: file.name,
        mime: MIME_BY_EXTENSION[/\.([A-Za-z0-9]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream',
        source: 'chat',
      })
      const response = await fetchImpl(`${target.apiUrl.replace(/\/$/, '')}/api/space/internal/deliveries/stage?${query.toString()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${target.capability}`, 'content-type': 'application/octet-stream' },
        body: new Uint8Array(Buffer.concat(chunks)).buffer,
        signal: AbortSignal.timeout(target.timeoutMs),
      })
      outcomes.push(response.ok ? { index, ok: true } : { index, ok: false, code: `http-${String(response.status)}` })
    } catch (error) {
      outcomes.push({ index, ok: false, code: error instanceof Error ? error.message : 'unreadable' })
    }
  }
  return outcomes
}
