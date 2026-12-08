/**
 * Typed failures of the asset space.
 *
 * Every route converts one of these into `{code, requestId, message}`; internal
 * code never writes the request id into a log line together with resource names
 * or host paths.
 *
 * @module @deepseek-ai/dsh-platform-services/space/errors
 */

/** Stable failure codes returned to a browser. */
export type SpaceErrorCode =
  | 'space-disabled'
  | 'space-halted'
  | 'integrity-failed'
  | 'not-found'
  | 'unauthenticated'
  | 'forbidden'
  | 'origin-invalid'
  | 'csrf-invalid'
  | 'invalid-request'
  | 'method-not-allowed'
  | 'invalid-name'
  | 'invalid-folder'
  | 'folder-cycle'
  | 'folder-not-empty'
  | 'name-conflict'
  | 'scope-mismatch'
  | 'stale-generation'
  | 'upload-too-large'
  | 'upload-empty'
  | 'upload-expired'
  | 'upload-mismatch'
  | 'quota-exceeded'
  | 'version-conflict'
  | 'binding-conflict'
  | 'asset-in-use'
  | 'stale-revision'
  | 'not-ready'
  | 'storage-unavailable'
  | 'isolation-unavailable'
  | 'bridge-unavailable'
  | 'archive-failed'
  | 'internal'

/** One failure with its HTTP status and stable code. */
export class SpaceError extends Error {
  readonly status: number
  readonly code: SpaceErrorCode
  /** Additional JSON-safe facts for the response; never contains paths or tokens. */
  readonly detail: Readonly<Record<string, unknown>>

  /**
   * @param code - stable failure code.
   * @param status - HTTP status the browser receives.
   * @param message - actionable English message for the response body.
   * @param detail - additional JSON-safe facts.
   */
  constructor(code: SpaceErrorCode, status: number, message: string, detail: Readonly<Record<string, unknown>> = {}) {
    super(message)
    this.name = 'SpaceError'
    this.code = code
    this.status = status
    this.detail = detail
  }
}

/**
 * Report whether a value is a {@link SpaceError}.
 * @param value - candidate value.
 * @returns true for an instance of {@link SpaceError}.
 */
export function isSpaceError(value: unknown): value is SpaceError {
  return value instanceof SpaceError
}
