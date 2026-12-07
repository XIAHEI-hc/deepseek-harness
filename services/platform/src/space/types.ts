/**
 * Domain values of the W3 asset space.
 *
 * The HTTP layer, the store, and the archival worker exchange these values so no
 * module re-declares another module's row layout. Every business value that
 * crosses the browser boundary excludes server-only columns such as the opaque
 * object key or the owner hash.
 *
 * @module @deepseek-ai/dsh-platform-services/space/types
 */

/** Where an asset version originally came from. */
export type SpaceSource = 'upload' | 'chat' | 'delivery' | 'answer' | 'legacy'

/** Lifecycle state of one asset. */
export type AssetStatus = 'ready' | 'trashed'

/** State of one blob object on disk. */
export type BlobState = 'staged' | 'ready' | 'deleted'

/** State of one upload reservation. */
export type UploadState = 'open' | 'committed' | 'aborted' | 'expired'

/** State of one durable archival job. */
export type OutboxState = 'pending' | 'copying' | 'ready' | 'retryable' | 'failed'

/** Kind of authorization a binding grants. */
export type BindingScope = 'project' | 'session'

/** Reason one version appears in a run input manifest. */
export type GrantReason = 'project' | 'session-selection' | 'run-input'

/** One folder in a user's personal space. */
export interface SpaceFolder {
  readonly ownerId: string
  readonly id: string
  /** Parent folder id; the empty string names the root level. */
  readonly parentId: string
  readonly name: string
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** One personal asset; its bytes live in a version, never on the asset row. */
export interface SpaceAsset {
  readonly ownerId: string
  readonly id: string
  /** Containing folder id; the empty string names the root level. */
  readonly folderId: string
  readonly name: string
  readonly source: SpaceSource
  /** Current version id; never empty for a ready asset. */
  readonly currentVersionId: string
  readonly status: AssetStatus
  readonly favorite: boolean
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly deletedAt: string | null
}

/** One immutable version of an asset. */
export interface SpaceVersion {
  readonly ownerId: string
  readonly id: string
  readonly assetId: string
  /** One-based position inside the asset; versions are never renumbered. */
  readonly ordinal: number
  readonly blobId: string
  readonly sha256: string
  readonly size: number
  readonly mime: string
  readonly createdAt: string
}

/** One source record explaining where a version came from. */
export interface SpaceOrigin {
  readonly ownerId: string
  readonly versionId: string
  readonly kind: SpaceSource
  readonly workspaceId: string | null
  readonly sessionId: string | null
  readonly turnId: string | null
  readonly eventKey: string | null
  /** Whether the source conversation has been deleted; the origin row stays. */
  readonly sourceDeleted: boolean
  readonly createdAt: string
}

/** One authorization relationship between a version and a project or session. */
export interface SpaceBinding {
  readonly ownerId: string
  readonly id: string
  readonly scopeKind: BindingScope
  readonly scopeId: string
  readonly assetId: string
  readonly versionId: string
  readonly grantedBy: string
  readonly revokedAt: string | null
  readonly revision: number
  readonly createdAt: string
}

/** One in-flight upload reservation. */
export interface SpaceUpload {
  readonly ownerId: string
  readonly id: string
  readonly name: string
  readonly folderId: string
  readonly assetId: string | null
  readonly baseVersionId: string | null
  readonly expectedSize: number
  readonly reservedBytes: number
  readonly sha256: string
  readonly state: UploadState
  readonly expiresAt: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Per-user byte accounting. */
export interface SpaceQuota {
  readonly ownerId: string
  readonly usedBytes: number
  readonly reservedBytes: number
  readonly limitBytes: number
  readonly updatedAt: string
}

/** One immutable delivery snapshot queued for archival. */
export interface SpaceOutboxEntry {
  readonly ownerId: string
  readonly eventKey: string
  readonly sessionId: string
  readonly seq: number
  readonly itemIndex: number
  readonly snapshotId: string
  readonly blobId: string
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly sha256: string
  readonly folderId: string
  readonly source: SpaceSource
  readonly assetId: string | null
  readonly versionId: string | null
  readonly state: OutboxState
  readonly attempts: number
  readonly retryAt: string | null
  readonly leaseUntil: string | null
  readonly lastError: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** One append-only audit row. */
export interface SpaceAuditEvent {
  readonly id: string
  readonly ownerId: string
  readonly actor: string
  readonly action: string
  readonly targetId: string
  readonly requestId: string
  readonly result: string
  readonly reasonCode: string | null
  readonly createdAt: string
}

/** One stable mapping from a legacy source key to an imported version. */
export interface SpaceLegacyMapping {
  readonly ownerId: string
  readonly sourceKind: string
  readonly sourceScope: string
  readonly legacyKey: string
  readonly versionId: string
  readonly batchId: string
  readonly sha256: string
  readonly state: string
  readonly createdAt: string
}

/** Public capability report for one authenticated browser. */
export interface SpaceCapabilities {
  readonly enabled: boolean
  readonly maxBytes: number
  readonly quota: {
    readonly usedBytes: number
    readonly reservedBytes: number
    readonly limitBytes: number
  }
  readonly features: {
    readonly folders: boolean
    readonly preview: boolean
    readonly trash: boolean
    readonly projects: boolean
    readonly outbox: boolean
  }
}

/** One page of a stable, cursor-based listing. */
export interface SpacePage<T> {
  readonly items: readonly T[]
  /** Opaque cursor for the next page; `null` when this page is the last. */
  readonly nextCursor: string | null
}

/** One row of the public asset listing. */
export interface SpaceAssetView {
  readonly id: string
  readonly name: string
  readonly source: SpaceSource
  readonly folderId: string
  readonly favorite: boolean
  readonly status: AssetStatus
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: {
    readonly id: string
    readonly ordinal: number
    readonly size: number
    readonly mime: string
    readonly sha256: string
    readonly createdAt: string
  }
}

/** One public origin row of an asset version. */
export interface SpaceOriginView {
  readonly kind: SpaceSource
  readonly sessionId: string | null
  readonly turnId: string | null
  readonly sourceDeleted: boolean
}

/** One public folder row. */
export interface SpaceFolderView {
  readonly id: string
  readonly parentId: string
  readonly name: string
  readonly revision: number
  readonly updatedAt: string
}

/** One public version row. */
export interface SpaceVersionView {
  readonly id: string
  readonly ordinal: number
  readonly size: number
  readonly mime: string
  readonly sha256: string
  readonly createdAt: string
}

/** One public binding row. */
export interface SpaceBindingView {
  readonly id: string
  readonly scopeKind: BindingScope
  readonly scopeId: string
  readonly assetId: string
  readonly versionId: string
  readonly createdAt: string
}

/** Download/preview facts resolved after the permission check. */
export interface SpaceContent {
  readonly versionId: string
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly sha256: string
  /** Absolute object path; never serialized to a browser. */
  readonly objectPath: string
  /** Whether the browser may render this content inline instead of downloading. */
  readonly inline: boolean
}

/** Impact of trashing one asset, shown before the user confirms. */
export interface SpaceImpact {
  readonly assetId: string
  readonly name: string
  readonly projectBindings: readonly { readonly id: string; readonly scopeId: string }[]
  readonly sessionBindings: readonly { readonly id: string; readonly scopeId: string }[]
  readonly revision: number
}

/** Result of committing one upload. */
export interface SpaceCommitResult {
  readonly assetId: string
  readonly versionId: string
  readonly ordinal: number
  readonly sha256: string
  readonly size: number
  /** False when an idempotent retry returned the already committed result. */
  readonly created: boolean
}
