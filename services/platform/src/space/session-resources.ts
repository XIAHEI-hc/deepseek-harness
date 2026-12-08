/**
 * Public vocabulary and projections of one conversation's resources.
 *
 * The conversation resources panel lists two roles derived from trusted
 * archival facts: formal deliveries (`outputs`) and referenced or submitted
 * material (`sources`). Draft selections are reported separately and never
 * count as sources until a run consumes them. Every resource names a fixed
 * asset version once archived; a row without a version is an in-flight or
 * failed archival state.
 *
 * The browser receives opaque resource and asset ids, display facts, and the
 * actions it may attempt. It never receives object keys, host paths, owner ids,
 * or database coordinates.
 *
 * @module @deepseek-ai/dsh-platform-services/space/session-resources
 */

import type { AssetStatus, OutboxState, SpacePage, SpaceSource } from './types.ts'

/** Role one session resource plays. */
export type SessionResourceRole = 'output' | 'source'

/** How a resource entered the session. */
export type SessionResourceKind = 'delivery' | 'chat' | 'selection' | 'project-prepared' | 'manual' | 'answer' | 'legacy'

/** Lifecycle reported to the panel. */
export type SessionResourceStatus = 'pending' | 'copying' | 'ready' | 'retryable' | 'failed' | 'unavailable' | 'revoked'

/** One reason a source version is associated with the conversation. */
export type SessionResourceEvidenceKind = 'uploaded' | 'submitted' | 'prepared' | 'read'

/** Trusted event coordinates that produced one resource. */
export interface SessionResourceOrigin {
  /** Conversation the event belongs to. */
  readonly sessionId: string
  /** Session event sequence the resource was archived from. */
  readonly eventSeq: number
  /** Index of the file inside that event. */
  readonly itemIndex: number
}

/** One association fact behind a source resource. */
export interface SessionResourceEvidence {
  readonly kind: SessionResourceEvidenceKind
  /** ISO-8601 association instant. */
  readonly at: string
  /** Run whose manifest prepared this input, when the evidence is `prepared`. */
  readonly runId?: string
}

/** Actions the panel may offer; the server re-validates every attempt. */
export interface SessionResourceActions {
  readonly download: boolean
  readonly preview: boolean
  readonly locate: boolean
  readonly reuse: boolean
  readonly detach: boolean
  readonly retry: boolean
}

/** One row of the conversation resources panel. */
export interface SessionResourceView {
  /** Opaque stable row identity derived from role and trusted coordinates. */
  readonly resourceId: string
  readonly role: SessionResourceRole
  readonly kind: SessionResourceKind
  /** Asset id once archived; null while the event is not committed. */
  readonly assetId: string | null
  /** Fixed version id; null only for a not-ready state. */
  readonly versionId: string | null
  readonly name: string
  readonly mime: string
  /** Byte length; null while the snapshot is not committed. */
  readonly size: number | null
  /** SHA-256 of the fixed version; null while the snapshot is not committed. */
  readonly sha256: string | null
  /** ISO-8601 instant the resource entered the conversation. */
  readonly createdAt: string
  readonly status: SessionResourceStatus
  readonly origin?: SessionResourceOrigin
  readonly evidence?: readonly SessionResourceEvidence[]
  readonly actions: SessionResourceActions
}

/** One role's page plus its opaque continuation cursor. */
export type SessionResourcePage = SpacePage<SessionResourceView>

/** Per-role counts; null when the deployment cannot answer them cheaply. */
export interface SessionResourceCounts {
  readonly outputs: number | null
  readonly sources: number | null
  readonly draftSources: number | null
}

/** The complete conversation resources response. */
export interface SessionResourcesView {
  readonly sessionId: string
  readonly outputs: SessionResourcePage
  readonly sources: SessionResourcePage
  /** Selections not yet consumed by a run; not included in sources. */
  readonly draftSources: SessionResourcePage
  readonly counts: SessionResourceCounts
}

/**
 * Build the empty answer for a conversation with no archived resources.
 * @param sessionId - resolved conversation id.
 * @returns empty role pages and zero counts.
 */
export function emptySessionResources(sessionId: string): SessionResourcesView {
  const empty: SessionResourcePage = { items: [], nextCursor: null }
  return {
    sessionId,
    outputs: empty,
    sources: empty,
    draftSources: empty,
    counts: { outputs: 0, sources: 0, draftSources: 0 },
  }
}

/**
 * Map one archival row state to its panel status.
 * @param state - durable outbox state.
 * @returns the panel status.
 */
export function outboxStatus(state: OutboxState): SessionResourceStatus {
  return state
}

/**
 * Map one asset lifecycle state to the panel status a missing row reports.
 * @param status - asset row status.
 * @returns the panel status.
 */
export function assetStatus(status: AssetStatus): SessionResourceStatus {
  return status === 'ready' ? 'ready' : 'unavailable'
}

/**
 * Report whether one archival source is a formal delivery output.
 * @param source - archival source recorded by the trusted bridge.
 * @returns true for the output role.
 */
export function isOutputSource(source: SpaceSource): boolean {
  return source === 'delivery'
}
