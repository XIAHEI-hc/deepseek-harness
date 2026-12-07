/**
 * Runtime capability tokens for the asset-space internal surface.
 *
 * The per-user DSH runtime calls `/api/space/internal/*` with a short-lived
 * bearer token instead of a browser session. The token names one user and one
 * permission version; the platform re-checks the signature and expiry on every
 * call and then derives the owner id from the claims, never from the body.
 *
 * @module @deepseek-ai/dsh-platform-services/space/capability
 */

import type { PlatformUser } from '../contracts.ts'
import {
  mintRuntimeCapability,
  verifyRuntimeCapability,
  type RuntimeCapabilityClaims,
} from '../integration/capability.ts'

/** Issues and verifies one runtime capability token. */
export class SpaceRuntimeCapability {
  private readonly secret: string

  /** @param secret - platform HMAC secret; never given to the runtime. */
  constructor(secret: string) {
    this.secret = secret
  }

  /**
   * Mint one token for a runtime.
   * @param user - user the runtime belongs to.
   * @param permissionVersion - current user permission version.
   * @returns the wire token.
   */
  mint(user: PlatformUser, permissionVersion: number): string {
    return mintRuntimeCapability(this.secret, user, permissionVersion)
  }

  /**
   * Verify one token.
   * @param token - bearer token from the runtime.
   * @param nowMs - current epoch milliseconds.
   * @returns the claims, or undefined for a malformed, tampered, or expired token.
   */
  verify(token: string, nowMs: number = Date.now()): RuntimeCapabilityClaims | undefined {
    return verifyRuntimeCapability(this.secret, token, nowMs)
  }
}
