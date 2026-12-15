/**
 * Trusted conversation scope resolved from the owning per-user DSH runtime.
 *
 * The platform gateway is the only component allowed to mint the Ed25519
 * assertion a runtime accepts. This bridge uses that authority to ask the
 * user's own runtime whether a conversation exists and which workspace and
 * project own it. A conversation in another user's runtime does not exist
 * there, so a cross-owner id resolves exactly like an unknown id.
 *
 * The runtime is the authority for its own Session directory: the bridge reads
 * only the workspace identity and the personal flag through the documented
 * Remote endpoints. Host paths, session contents, and object keys never leave
 * the runtime.
 *
 * @module @deepseek-ai/dsh-platform-services/space/runtime-scope
 */

import { randomUUID } from 'node:crypto'
import type { RuntimeEnsureResult, RuntimeManager, RuntimeTarget } from '../contracts.ts'
import type { AssertionSigner } from '../gateway/signer.ts'
import { GATEWAY_ASSERTION_HEADER } from '../gateway/signer.ts'
import { SpaceError } from './errors.ts'
import type { SpaceScopeResolver, TrustedProjectScope, TrustedSessionScope } from './policy.ts'

/** One browser-free Remote envelope answer. */
interface RemoteAnswer {
  readonly result?: {
    readonly ok?: boolean
    readonly value?: unknown
    readonly error?: { readonly code?: string; readonly message?: string }
  }
}

/** One Workspace row the runtime projects. */
interface WorkspaceRow {
  readonly workspaceId?: string
  readonly personal?: boolean
  readonly sessionIds?: readonly string[]
}

/** Dependencies of the runtime scope bridge. */
export interface RuntimeScopeResolverInput {
  /** Runtime lifecycle owner; ensures the user has a READY runtime. */
  readonly runtime: RuntimeManager
  /** Assertion signer the gateway also uses; the runtime verifies its signature. */
  readonly signer: AssertionSigner
  /** Current permission version of one platform user, or undefined for an inactive user. */
  readonly permissionVersionOf: (userId: string) => number | undefined
  /** Public authority the runtime's Host fence accepts. */
  readonly publicAuthority: string
  /** Fetch implementation, injectable for tests. */
  readonly fetchImpl?: typeof fetch | undefined
  /** Longest one runtime round-trip may take. */
  readonly timeoutMs?: number | undefined
}

/** One resolved call target with the generation the platform stamped. */
interface ResolvedTarget {
  readonly target: RuntimeTarget
  readonly permissionVersion: number
}

/**
 * Build the runtime-backed scope resolver.
 * @param input - runtime manager, signer, identity configuration, and transport options.
 * @returns the resolver the asset-space policy calls.
 */
export function createRuntimeScopeResolver(input: RuntimeScopeResolverInput): SpaceScopeResolver {
  const fetchImpl = input.fetchImpl ?? fetch
  const timeoutMs = input.timeoutMs ?? 5_000

  /**
   * Resolve one READY runtime target and the caller's permission version.
   * @param ownerId - platform user id from the validated browser session.
   * @returns the target and permission version, or undefined for an inactive user.
   * @throws {SpaceError} `bridge-unavailable` when the runtime cannot be reached.
   */
  const targetOf = async (ownerId: string): Promise<ResolvedTarget | undefined> => {
    const permissionVersion = input.permissionVersionOf(ownerId)
    if (permissionVersion === undefined) return undefined
    let ensured: RuntimeEnsureResult
    try {
      ensured = await input.runtime.ensure(ownerId)
    } catch (error) {
      void error
      throw new SpaceError('bridge-unavailable', 503, 'The conversation authority is not available.')
    }
    if (ensured.state !== 'READY' || ensured.target === undefined) {
      throw new SpaceError('bridge-unavailable', 503, 'The conversation authority is starting.')
    }
    return { target: ensured.target, permissionVersion }
  }

  /**
   * Call one Remote endpoint on the user's runtime with a fresh assertion.
   * @param resolved - target and permission version.
   * @param ownerId - platform user id the assertion names.
   * @param method - Remote method name.
   * @param args - method arguments.
   * @returns the decoded envelope, or undefined when the endpoint refused.
   * @throws {SpaceError} `bridge-unavailable` when the runtime cannot answer.
   */
  const call = async (resolved: ResolvedTarget, ownerId: string, method: string, args: Readonly<Record<string, unknown>>): Promise<RemoteAnswer | undefined> => {
    const body = JSON.stringify({
      type: 'client-request',
      rpcId: randomUUID(),
      method,
      payload: { args },
    })
    let response: Response
    try {
      response = await fetchImpl(`http://${resolved.target.host}:${String(resolved.target.port)}/api/${method}`, {
        method: 'POST',
        headers: {
          host: input.publicAuthority,
          'content-type': 'application/json',
          'x-forwarded-proto': 'http',
          'x-request-id': randomUUID(),
          [GATEWAY_ASSERTION_HEADER]: input.signer.sign({
            subject: ownerId,
            sessionId: `scope:${ownerId}`,
            permissionVersion: resolved.permissionVersion,
            generation: resolved.target.generation,
          }),
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      void error
      throw new SpaceError('bridge-unavailable', 503, 'The conversation authority did not answer.')
    }
    if (!response.ok) throw new SpaceError('bridge-unavailable', 503, 'The conversation authority did not answer.')
    try {
      return (await response.json()) as RemoteAnswer
    } catch (error) {
      void error
      throw new SpaceError('bridge-unavailable', 503, 'The conversation authority returned an unreadable answer.')
    }
  }

  /**
   * List the runtime's Workspace projections.
   * @param resolved - target and permission version.
   * @param ownerId - platform user id.
   * @returns the projected Workspace rows.
   * @throws {SpaceError} `bridge-unavailable` when the list cannot be read.
   */
  const workspaces = async (resolved: ResolvedTarget, ownerId: string): Promise<WorkspaceRow[]> => {
    const answer = await call(resolved, ownerId, 'workspace/list', {})
    if (answer?.result?.ok !== true) {
      throw new SpaceError('bridge-unavailable', 503, 'The conversation authority did not list Workspaces.')
    }
    const value = answer.result.value as { items?: readonly WorkspaceRow[] } | undefined
    return [...(value?.items ?? [])]
  }

  return {
    async resolveSession({ ownerId, sessionId }: { readonly ownerId: string; readonly sessionId: string }): Promise<TrustedSessionScope | undefined> {
      const resolved = await targetOf(ownerId)
      if (resolved === undefined) return undefined
      const page = await call(resolved, ownerId, 'session/page', {
        request: { address: { kind: 'session', sessionId }, maxMessages: 1 },
      })
      if (page?.result?.ok !== true) return undefined
      const rows = await workspaces(resolved, ownerId)
      const workspace = rows.find(row => (row.sessionIds ?? []).includes(sessionId))
      const projectId = workspace !== undefined && workspace.personal !== true ? workspace.workspaceId ?? null : null
      return {
        ownerId,
        sessionId,
        workspaceId: workspace?.workspaceId ?? '',
        projectId,
        generation: resolved.target.generation,
        state: 'active',
      }
    },
    async resolveProject({ ownerId, projectId }: { readonly ownerId: string; readonly projectId: string }): Promise<TrustedProjectScope | undefined> {
      const resolved = await targetOf(ownerId)
      if (resolved === undefined) return undefined
      const rows = await workspaces(resolved, ownerId)
      const workspace = rows.find(row => row.workspaceId === projectId && row.personal !== true)
      if (workspace === undefined) return undefined
      return { ownerId, projectId, workspaceId: projectId, sessionIds: workspace.sessionIds ?? [], state: 'active' }
    },
  }
}
