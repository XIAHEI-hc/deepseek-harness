/**
 * Server-side scope policy of the asset space.
 *
 * The browser names a target; it never proves ownership. A trusted host bridge
 * resolves the current conversation and project from the platform session, and
 * this policy refuses every request whose target disagrees with that record.
 * Without a bridge the policy fails closed: an unresolved or unavailable
 * resolver disables every execution-bearing surface instead of trusting a
 * browser-supplied id.
 *
 * @module @deepseek-ai/dsh-platform-services/space/policy
 */

import { SpaceError } from './errors.ts'

/** One conversation scope resolved by the trusted host. */
export interface TrustedSessionScope {
  readonly ownerId: string
  readonly sessionId: string
  /** Conversation workspace the host registered; a browser cannot choose it. */
  readonly workspaceId: string
  /** Project the conversation belongs to, or null for a personal conversation. */
  readonly projectId: string | null
  /** Runtime generation the conversation is currently bound to. */
  readonly generation: number
  readonly state: 'active' | 'archived' | 'deleted'
}

/** One project scope resolved by the trusted host. */
export interface TrustedProjectScope {
  readonly ownerId: string
  readonly projectId: string
  readonly workspaceId: string
  /** Conversation ids the Host currently accounts to this project. */
  readonly sessionIds: readonly string[]
  readonly state: 'active' | 'archived' | 'deleted'
}

/** Trusted host bridge that resolves session and project ownership. */
export interface SpaceScopeResolver {
  /**
   * Resolve one conversation to its owner, workspace, project, and generation.
   * @param input - platform owner, conversation id, and claimed coordinates.
   * @returns the trusted scope, or undefined when the conversation is unknown.
   */
  resolveSession(input: {
    readonly ownerId: string
    readonly sessionId: string
    readonly workspaceId?: string | undefined
    readonly generation?: number | undefined
  }): Promise<TrustedSessionScope | undefined>
  /**
   * Resolve one project to its owner and workspace.
   * @param input - platform owner and project id.
   * @returns the trusted scope, or undefined when the project is unknown.
   */
  resolveProject(input: { readonly ownerId: string; readonly projectId: string }): Promise<TrustedProjectScope | undefined>
}

/** Coordinates a request claims but cannot prove. */
export interface ClaimedScope {
  readonly workspaceId?: string | undefined
  readonly generation?: number | undefined
}

/** Scope checks used by every execution-bearing operation. */
export class SpacePolicy {
  private readonly resolver: SpaceScopeResolver | undefined

  /** @param resolver - trusted host bridge, or undefined when no bridge is mounted. */
  constructor(resolver: SpaceScopeResolver | undefined) {
    this.resolver = resolver
  }

  /**
   * Resolve one conversation and refuse a claimed mismatch.
   * @param ownerId - platform user id from the validated session.
   * @param sessionId - conversation id claimed by the browser.
   * @param claimed - workspace or generation the browser also claimed.
   * @returns the trusted scope.
   * @throws {SpaceError} `isolation-unavailable` without a bridge, `not-found` for another owner's conversation,
   * `scope-mismatch` for a different workspace or project, `stale-generation` for an old generation.
   */
  async session(ownerId: string, sessionId: string, claimed: ClaimedScope = {}): Promise<TrustedSessionScope> {
    const resolver = this.requireResolver()
    const scope = await resolver.resolveSession({ ownerId, sessionId, ...(claimed.workspaceId === undefined ? {} : { workspaceId: claimed.workspaceId }), ...(claimed.generation === undefined ? {} : { generation: claimed.generation }) })
    if (scope === undefined || scope.ownerId !== ownerId) throw new SpaceError('not-found', 404, 'The conversation does not exist.')
    if (scope.state !== 'active') throw new SpaceError('not-ready', 409, 'The conversation is not active.')
    if (claimed.workspaceId !== undefined && scope.workspaceId !== claimed.workspaceId) {
      throw new SpaceError('scope-mismatch', 409, 'The conversation does not belong to the selected project.')
    }
    if (claimed.generation !== undefined && scope.generation !== claimed.generation) {
      throw new SpaceError('stale-generation', 409, 'The conversation restarted; reopen it before using its files.')
    }
    return scope
  }

  /**
   * Resolve one project and refuse another owner's project.
   * @param ownerId - platform user id from the validated session.
   * @param projectId - project id claimed by the browser.
   * @returns the trusted project scope.
   * @throws {SpaceError} `isolation-unavailable` without a bridge, `not-found` for an unknown or foreign project,
   * `not-ready` for an archived project.
   */
  async project(ownerId: string, projectId: string): Promise<TrustedProjectScope> {
    const resolver = this.requireResolver()
    const scope = await resolver.resolveProject({ ownerId, projectId })
    if (scope === undefined || scope.ownerId !== ownerId) throw new SpaceError('not-found', 404, 'The project does not exist.')
    if (scope.state !== 'active') throw new SpaceError('not-ready', 409, 'The project is not active.')
    return scope
  }

  /**
   * Prove that a resolved conversation and a resolved project agree.
   * @param ownerId - platform user id.
   * @param sessionId - conversation id.
   * @param projectId - project id the run claims.
   * @param generation - runtime generation the run claims.
   * @returns the conversation scope after the project check.
   */
  async runScope(ownerId: string, sessionId: string, projectId: string | undefined, generation: number): Promise<TrustedSessionScope> {
    const scope = await this.session(ownerId, sessionId, { generation })
    if (projectId !== undefined) {
      const project = await this.project(ownerId, projectId)
      if (scope.projectId !== project.projectId || scope.workspaceId !== project.workspaceId) {
        throw new SpaceError('scope-mismatch', 409, 'The conversation and project do not share one workspace.')
      }
    }
    return scope
  }

  /** Require a mounted bridge. */
  private requireResolver(): SpaceScopeResolver {
    if (this.resolver === undefined) {
      throw new SpaceError('isolation-unavailable', 503, 'The trusted conversation bridge is not configured.')
    }
    return this.resolver
  }
}
