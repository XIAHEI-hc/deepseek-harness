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
  RUNTIME_CAPABILITY_TTL_MS,
  type RuntimeCapabilityClaims,
} from '../integration/capability.ts'

/**
 * Space capability lifetime in milliseconds.
 *
 * A runtime mints this token once, at container start, and never refreshes it:
 * the runtime outlives the 15-minute fusion default, so the space surface uses a
 * longer deployment-configurable lifetime (24 hours by default).
 * @param env - process environment to read.
 * @returns the lifetime in milliseconds.
 */
export function spaceCapabilityTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DSH_SPACE_CAPABILITY_TTL_SECONDS
  const seconds = raw === undefined || raw.trim() === '' ? 86_400 : Number(raw)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : RUNTIME_CAPABILITY_TTL_MS
}

/** Issues and verifies one runtime capability token. */
export class SpaceRuntimeCapability {
  private readonly secret: string
  private readonly ttlMs: number

  /**
   * @param secret - platform HMAC secret; never given to the runtime.
   * @param ttlMs - token lifetime; defaults to the deployment policy.
   */
  constructor(secret: string, ttlMs: number = spaceCapabilityTtlMs()) {
    this.secret = secret
    this.ttlMs = ttlMs
  }

  /**
   * Mint one token for a runtime.
   * @param user - user the runtime belongs to.
   * @param permissionVersion - current user permission version.
   * @returns the wire token.
   */
  mint(user: PlatformUser, permissionVersion: number): string {
    return mintRuntimeCapability(this.secret, user, permissionVersion, Date.now(), this.ttlMs)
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
