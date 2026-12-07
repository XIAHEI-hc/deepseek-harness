/**
 * Mirror the Workspace archive lifecycle into the asset-space origins.
 *
 * Archiving a conversation marks its archived files' origins as unavailable
 * while leaving the bytes and versions intact; unarchiving clears the flag.
 * The Host event fires after durable archival, and this listener performs a
 * best-effort capability call so a space outage never blocks archiving.
 *
 * @module @deepseek-ai/dsh-api-space-bridge/source-sync
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import type { SessionActivityRequest } from '@deepseek-ai/dsh-workspace'
import type { ArchiveTarget } from './archive.ts'

/** Archive state to write into the platform. */
type SourceState = 'deleted' | 'restored'

/**
 * Install the archive/unarchive listeners.
 * @param ctx - runtime context that owns the Workspace registry.
 * @param target - platform connection with the runtime capability.
 * @param fetchImpl - fetch implementation, injectable for tests.
 */
export function installSourceArchiveSync(ctx: Context, target: ArchiveTarget, fetchImpl: typeof fetch = fetch): void {
  const update = async (sessionId: string, state: SourceState): Promise<void> => {
    try {
      const response = await fetchImpl(`${target.apiUrl.replace(/\/$/, '')}/api/space/internal/sessions/${encodeURIComponent(sessionId)}/${state}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${target.capability}` },
        signal: AbortSignal.timeout(target.timeoutMs),
      })
      if (!response.ok) ctx.logger.warn('space-bridge: source state %s for %s returned %s', state, sessionId, String(response.status))
    } catch (error) {
      ctx.logger.warn('space-bridge: source state %s for %s failed: %s', state, sessionId, error instanceof Error ? error.message : String(error))
    }
  }
  ctx.on('workspace/session-archived', (request: SessionActivityRequest) => {
    void update(request.sessionId, 'deleted')
  })
  ctx.on('workspace/session-unarchiving', (request: SessionActivityRequest) => {
    void update(request.sessionId, 'restored')
  })
}
