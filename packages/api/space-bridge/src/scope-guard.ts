/**
 * Project/directory consistency guard for space-backed conversations.
 *
 * The panel and composer show a conversation's project, while the agent runs in
 * a working directory resolved from the Session. When those two disagree, the
 * run must stop instead of injecting another project's material. The guard
 * compares the registered session project with the workspace that owns the
 * resolved directory and rejects the step on a mismatch.
 *
 * @module @deepseek-ai/dsh-api-space-bridge/scope-guard
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/**
 * Install the pre-step guard.
 * @param ctx - runtime context carrying the workspace registry.
 */
export function installSpaceScopeGuard(ctx: Context): void {
  ctx.inject(['workingDirectory'], (scope) => {
    scope.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const directory = await scope.workingDirectory.ensure(agent, signal)
      const projectId = ctx.workspaceRegistry.sessionProject(agent.session.id)
      if (projectId === undefined) return decision
      const actual = await ctx.workspaceRegistry.resolveByPath(directory)
      if (!scopeMismatch(projectId, actual?.id)) return decision
      ctx.logger.error('space-bridge: the conversation project does not match the execution directory; refusing the step')
      throw new Error('This conversation shows a project that does not match its working directory. Reopen it from the project before sending.')
    })
  })
}

/**
 * Report whether a conversation's registered project differs from the workspace
 * that owns its execution directory.
 * @param projectId - project the conversation is displayed under, or undefined.
 * @param actualId - workspace resolved from the execution directory, or undefined.
 * @returns true when the run must be rejected.
 */
export function scopeMismatch(projectId: WorkspaceId | undefined, actualId: WorkspaceId | undefined): boolean {
  return projectId !== undefined && projectId !== actualId
}
