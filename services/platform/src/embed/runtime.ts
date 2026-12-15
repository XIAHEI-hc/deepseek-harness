/**
 * Private grant and embed-session state for the PixLab embed.
 *
 * Codes and session tokens exist only in the issuing response and the browser
 * cookie. The server stores SHA-256 digests, so logs, heap dumps, and later
 * audits never contain a usable ticket. Redemption is a single synchronous
 * check-and-consume step: concurrent HTTP requests can have exactly one winner.
 *
 * @module @deepseek-ai/dsh-platform-services/embed/runtime
 */

import { createHash, randomBytes } from 'node:crypto'
import type { EmbedConfig } from './config.ts'

/** One private grant request from PixLab. */
export interface EmbedGrantRequest {
  readonly issuer: string
  readonly subject: string
  readonly sessionRef: string
  readonly permissionVersion: number
  readonly instanceId: string
  readonly audience: string
  readonly parentOrigin: string
  readonly channelId: string
  readonly frameNonce: string
  readonly mode: 'workspace' | 'assistant'
  readonly contextRef: string
}

/** Facts returned only to the private control caller. */
export interface IssuedEmbedGrant {
  readonly code: string
  readonly grantRef: string
  readonly expiresAt: number
  readonly contextRef: string
  readonly revision: number
}

/** Successful redeem result. */
export interface RedeemedEmbedSession {
  readonly embedSessionRef: string
  readonly token: string
  readonly expiresAt: number
  readonly subject: string
  readonly mode: 'workspace' | 'assistant'
  readonly contextRef: string
  readonly revision: number
}

/** Stable redeem failure codes. */
export type EmbedRedeemFailure =
  | 'INVALID_CODE'
  | 'CODE_CONSUMED'
  | 'CODE_EXPIRED'
  | 'WRONG_INSTANCE'
  | 'WRONG_AUDIENCE'
  | 'WRONG_ORIGIN'
  | 'WRONG_CHANNEL'
  | 'WRONG_NONCE'

/** Redeem result. */
export type EmbedRedeemResult =
  | { readonly ok: true; readonly session: RedeemedEmbedSession }
  | { readonly ok: false; readonly code: EmbedRedeemFailure }

/** Embed session view returned to the authenticated shell. */
export interface EmbedSessionView {
  readonly embedSessionRef: string
  readonly subject: string
  readonly mode: 'workspace' | 'assistant'
  readonly contextRef: string
  readonly revision: number
  readonly expiresAt: number
}

interface StoredGrant extends EmbedGrantRequest {
  readonly grantRef: string
  readonly codeHash: string
  readonly revision: number
  readonly expiresAt: number
  consumedAt: number | undefined
  revokedAt: number | undefined
}

interface StoredSession {
  readonly tokenHash: string
  readonly embedSessionRef: string
  readonly grantRef: string
  readonly subject: string
  readonly sessionRef: string
  readonly instanceId: string
  readonly mode: 'workspace' | 'assistant'
  readonly contextRef: string
  readonly revision: number
  readonly expiresAt: number
  revokedAt: number | undefined
}

interface StoredThreadRef {
  readonly subject: string
  readonly sessionRef: string
  readonly sessionId: string
  readonly expiresAt: number
}

/** Constructor budgets; all positive and bounded by the config loader. */
export interface EmbedRuntimeOptions {
  readonly grantTtlMs: number
  readonly sessionTtlMs: number
}

/** Grant and session stores used by both the control listener and gateway. */
export class EmbedRuntime {
  private readonly grants = new Map<string, StoredGrant>()
  private readonly sessions = new Map<string, StoredSession>()
  /** Opaque thread references the trusted inner app minted for one embed subject. */
  private readonly threadRefs = new Map<string, StoredThreadRef>()
  /** Stable reference per subject and Session so repeated reports do not mint duplicates. */
  private readonly threadRefBySession = new Map<string, string>()
  private readonly grantTtlMs: number
  private readonly sessionTtlMs: number
  private revision = 0

  /** @param options - grant and session lifetimes. */
  constructor(options: EmbedRuntimeOptions) {
    this.grantTtlMs = options.grantTtlMs
    this.sessionTtlMs = options.sessionTtlMs
  }

  /**
   * Issue one opaque code for a validated private grant request.
   * @param request - identity, instance, and context binding facts.
   * @returns the code and grant facts; only the caller sees the code.
   */
  issue(request: EmbedGrantRequest): IssuedEmbedGrant {
    this.sweep()
    const code = randomToken()
    const grantRef = randomToken()
    const now = Date.now()
    const expiresAt = now + this.grantTtlMs
    this.revision += 1
    this.grants.set(hash(code), {
      ...request,
      grantRef,
      codeHash: hash(code),
      revision: this.revision,
      expiresAt,
      consumedAt: undefined,
      revokedAt: undefined,
    })
    return { code, grantRef, expiresAt, contextRef: request.contextRef, revision: this.revision }
  }

  /**
   * Atomically consume one code and create a bound embed session.
   * @param code - opaque code from the parent.
   * @param binding - browser facts that must match the grant exactly.
   * @returns the session or a stable failure code.
   */
  redeem(code: string, binding: {
    readonly instanceId: string
    readonly audience: string
    readonly parentOrigin: string
    readonly channelId: string
    readonly frameNonce: string
  }): EmbedRedeemResult {
    this.sweep()
    const grant = this.grants.get(hash(code))
    if (grant === undefined) return { ok: false, code: 'INVALID_CODE' }
    if (grant.consumedAt !== undefined) return { ok: false, code: 'CODE_CONSUMED' }
    if (grant.revokedAt !== undefined || grant.expiresAt <= Date.now()) return { ok: false, code: 'CODE_EXPIRED' }
    if (grant.instanceId !== binding.instanceId) return { ok: false, code: 'WRONG_INSTANCE' }
    if (grant.audience !== binding.audience) return { ok: false, code: 'WRONG_AUDIENCE' }
    if (grant.parentOrigin !== binding.parentOrigin) return { ok: false, code: 'WRONG_ORIGIN' }
    if (grant.channelId !== binding.channelId) return { ok: false, code: 'WRONG_CHANNEL' }
    if (grant.frameNonce !== binding.frameNonce) return { ok: false, code: 'WRONG_NONCE' }
    // This assignment is the atomic consume point for the single Node event loop.
    grant.consumedAt = Date.now()
    const token = randomToken()
    const embedSessionRef = randomToken()
    const expiresAt = Date.now() + this.sessionTtlMs
    this.sessions.set(hash(token), {
      tokenHash: hash(token),
      embedSessionRef,
      grantRef: grant.grantRef,
      subject: grant.subject,
      sessionRef: grant.sessionRef,
      instanceId: grant.instanceId,
      mode: grant.mode,
      contextRef: grant.contextRef,
      revision: grant.revision,
      expiresAt,
      revokedAt: undefined,
    })
    return {
      ok: true,
      session: {
        embedSessionRef,
        token,
        expiresAt,
        subject: grant.subject,
        mode: grant.mode,
        contextRef: grant.contextRef,
        revision: grant.revision,
      },
    }
  }

  /**
   * Resolve a browser embed cookie without refreshing or extending it.
   * @param token - raw HttpOnly cookie value.
   * @returns the session view, or undefined when absent, expired, or revoked.
   */
  resolve(token: string | undefined): EmbedSessionView | undefined {
    const session = this.liveSession(token)
    if (session === undefined) return undefined
    return {
      embedSessionRef: session.embedSessionRef,
      subject: session.subject,
      mode: session.mode,
      contextRef: session.contextRef,
      revision: session.revision,
      expiresAt: session.expiresAt,
    }
  }

  /** @param token - raw embed session cookie. @returns the live stored session. */
  private liveSession(token: string | undefined): StoredSession | undefined {
    if (token === undefined || token === '') return undefined
    const session = this.sessions.get(hash(token))
    if (session === undefined || session.revokedAt !== undefined || session.expiresAt <= Date.now()) return undefined
    return session
  }

  /**
   * Mint or reuse an opaque thread reference for one Session of the live embed subject.
   * @param token - raw embed session cookie.
   * @param sessionId - Session the trusted inner app currently shows.
   * @returns the opaque reference, or undefined without a live embed session.
   */
  mintThreadRef(token: string | undefined, sessionId: string): string | undefined {
    const session = this.liveSession(token)
    if (session === undefined) return undefined
    const key = `${session.subject}\u0000${sessionId}`
    const existing = this.threadRefBySession.get(key)
    const stored = existing === undefined ? undefined : this.threadRefs.get(existing)
    if (existing !== undefined && stored !== undefined && stored.expiresAt > Date.now()) return existing
    const ref = randomToken()
    this.threadRefs.set(ref, {
      subject: session.subject,
      sessionRef: session.sessionRef,
      sessionId,
      expiresAt: session.expiresAt,
    })
    this.threadRefBySession.set(key, ref)
    return ref
  }

  /**
   * Resolve an opaque thread reference for the live embed subject.
   * @param token - raw embed session cookie.
   * @param ref - opaque reference a parent sent back.
   * @returns the Session id, or undefined for an unknown, foreign, expired, or revoked reference.
   */
  resolveThreadRef(token: string | undefined, ref: string): string | undefined {
    const session = this.liveSession(token)
    if (session === undefined) return undefined
    const stored = this.threadRefs.get(ref)
    if (stored === undefined) return undefined
    if (stored.subject !== session.subject) return undefined
    if (stored.expiresAt <= Date.now()) return undefined
    return stored.sessionId
  }

  /**
   * Report whether one subject holds a live embed session.
   *
   * Runtime capability calls carry no browser cookie, so the space surface uses
   * this to tell an embed login apart from a signed but abandoned token.
   * @param subject - W3 subject of the embed login.
   * @param nowMs - current epoch milliseconds.
   * @returns true when at least one session is unexpired and not revoked.
   */
  hasLiveSessionFor(subject: string, nowMs: number = Date.now()): boolean {
    for (const session of this.sessions.values()) {
      if (session.subject !== subject) continue
      if (session.revokedAt !== undefined) continue
      if (session.expiresAt <= nowMs) continue
      return true
    }
    return false
  }

  /**
   * Revoke every grant and session for one PixLab auth session.
   * @param sessionRef - PixLab auth session reference.
   * @param reason - stable audit reason; not returned to the browser.
   * @returns number of revoked grants and sessions.
   */
  revokeBySessionRef(sessionRef: string, reason: string): { readonly grants: number; readonly sessions: number } {
    void reason
    const now = Date.now()
    let grants = 0
    let sessions = 0
    for (const grant of this.grants.values()) {
      if (grant.sessionRef === sessionRef && grant.revokedAt === undefined) {
        grant.revokedAt = now
        grants += 1
      }
    }
    for (const session of this.sessions.values()) {
      if (session.sessionRef === sessionRef && session.revokedAt === undefined) {
        session.revokedAt = now
        sessions += 1
      }
    }
    this.dropThreadRefs(entry => entry.sessionRef === sessionRef)
    return { grants, sessions }
  }

  /** Revoke every live grant and session for one subject. */
  revokeBySubject(subject: string, reason: string): { readonly grants: number; readonly sessions: number } {
    void reason
    const now = Date.now()
    let grants = 0
    let sessions = 0
    for (const grant of this.grants.values()) {
      if (grant.subject === subject && grant.revokedAt === undefined) {
        grant.revokedAt = now
        grants += 1
      }
    }
    for (const session of this.sessions.values()) {
      if (session.subject === subject && session.revokedAt === undefined) {
        session.revokedAt = now
        sessions += 1
      }
    }
    this.dropThreadRefs(entry => entry.subject === subject)
    return { grants, sessions }
  }

  /** Remove thread references selected by one revocation, plus their per-Session lookup entries. */
  private dropThreadRefs(selected: (entry: StoredThreadRef) => boolean): void {
    for (const [ref, entry] of this.threadRefs) {
      if (!selected(entry)) continue
      this.threadRefs.delete(ref)
      this.threadRefBySession.delete(`${entry.subject}\u0000${entry.sessionId}`)
    }
  }

  /** Remove expired grants and sessions; safe to call on every request. */
  sweep(): void {
    const now = Date.now()
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt + 60_000 < now) this.grants.delete(key)
    }
    for (const [key, session] of this.sessions) {
      if (session.expiresAt + 60_000 < now) this.sessions.delete(key)
    }
    for (const [ref, entry] of this.threadRefs) {
      if (entry.expiresAt + 60_000 < now) {
        this.threadRefs.delete(ref)
        this.threadRefBySession.delete(`${entry.subject}\u0000${entry.sessionId}`)
      }
    }
  }

  /** Number of live (unconsumed, unexpired) grants; diagnostics only. */
  get liveGrantCount(): number {
    const now = Date.now()
    let count = 0
    for (const grant of this.grants.values()) {
      if (grant.consumedAt === undefined && grant.revokedAt === undefined && grant.expiresAt > now) count += 1
    }
    return count
  }
}

/** Create a runtime with flat grant/session budgets from one config. */
export function createEmbedRuntime(config: EmbedConfig): EmbedRuntime {
  return new EmbedRuntime({
    grantTtlMs: config.grantTtlMs,
    sessionTtlMs: config.sessionTtlMs,
  })
}

function randomToken(): string {
  return randomBytes(32).toString('base64url')
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
