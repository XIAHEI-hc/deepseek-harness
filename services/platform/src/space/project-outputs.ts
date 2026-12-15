/**
 * Trusted project-output projection and keyset cursor.
 *
 * The Host resolves a project's current conversation membership before this
 * module's rows are read. Rows keep the same fixed-version fields as one
 * conversation's outputs and add the owning session so the project page can
 * locate the source message. Newest archival events come first for the project
 * view; a cursor names the owner, project, and last row so a token minted for
 * another project or owner cannot be replayed.
 *
 * @module @deepseek-ai/dsh-platform-services/space/project-outputs
 */

import { projectSessionResource, type SessionResourceRecord, type SessionResourceView } from './session-resources.ts'

/** One archived delivery row with its trusted conversation identity. */
export interface ProjectOutputRecord extends SessionResourceRecord {
  readonly sessionId: string
}

/** One project-output keyset position. */
export interface ProjectOutputPosition {
  readonly createdAt: string
  readonly key: string
}

/** One store page of project outputs ordered newest first. */
export interface ProjectOutputRecordPage {
  readonly items: readonly ProjectOutputRecord[]
  readonly nextCursor: string | null
}

/** One project output row exposed to the browser. */
export interface ProjectOutputView extends SessionResourceView {
  readonly sessionId: string
}

/** One paginated project-output response. */
export interface ProjectOutputsView {
  readonly projectId: string
  readonly items: readonly ProjectOutputView[]
  readonly nextCursor: string | null
}

/** Validated query for one project-output page. */
export interface ProjectOutputsQuery {
  readonly limit: number
  readonly cursor?: string
}

/** Decoded project-output cursor. */
export interface ProjectOutputCursor extends ProjectOutputPosition {
  readonly ownerId: string
  readonly projectId: string
}

/**
 * Encode one project-output keyset cursor.
 * @param cursor - owner, project, and last row sort key.
 * @returns the opaque base64url token.
 */
export function encodeProjectOutputCursor(cursor: ProjectOutputCursor): string {
  return Buffer.from(JSON.stringify({
    o: cursor.ownerId,
    p: cursor.projectId,
    c: cursor.createdAt,
    k: cursor.key,
  }), 'utf8').toString('base64url')
}

/**
 * Decode one project-output cursor.
 * @param raw - token returned by the browser.
 * @returns the cursor, or undefined when the token is not one this server minted.
 */
export function decodeProjectOutputCursor(raw: string): ProjectOutputCursor | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const ownerId = record['o']
  const projectId = record['p']
  const createdAt = record['c']
  const key = record['k']
  if (typeof ownerId !== 'string' || typeof projectId !== 'string'
    || typeof createdAt !== 'string' || typeof key !== 'string') return undefined
  return { ownerId, projectId, createdAt, key }
}

/**
 * Project one archived record as a project output.
 * @param record - archived delivery record with its trusted session id.
 * @returns the browser row with both resource and session identities.
 */
export function projectProjectOutput(record: ProjectOutputRecord): ProjectOutputView {
  return { ...projectSessionResource(record), sessionId: record.sessionId }
}
