/**
 * Runtime-side bridge that archives finished AI deliveries into the W3 asset
 * space.
 *
 * The platform mounts this plugin only in a W3 runtime with
 * `DSH_SPACE_API_URL` and `DSH_SPACE_CAPABILITY_TOKEN` set. On each
 * `deliverables/presented` event it snapshots exactly the declared files and
 * posts their bytes to the internal platform surface. It never scans a
 * directory, never archives intermediate files, and never sends a host path to
 * the platform.
 *
 * @module @deepseek-ai/dsh-api-space-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import type {} from '@deepseek-ai/dsh-attachment'
import { archivePresented, type ArchiveTarget } from './archive.ts'
import { archiveChatFiles } from './chat.ts'
import { installSpaceScopeGuard } from './scope-guard.ts'
import { installSpaceRunInputs } from './run-inputs.ts'
import { installSourceArchiveSync } from './source-sync.ts'

export type { ArchiveOutcome, ArchiveTarget, PresentedEvent, PresentedFileRef } from './archive.ts'

/** Stable Loader identity. */
export const name = 'space-bridge'

/** No Cordis service is required; the bridge listens on the session event bus. */
export const inject = ['workspaceRegistry'] as const

/** Platform connection and delivery limits. */
export interface Config {
  /** Platform gateway origin, for example `http://platform:8080`. */
  apiUrl: string
  /** Short-lived runtime capability token. */
  capability: string
  /** Largest delivery the bridge will snapshot, in bytes. */
  maxFileBytes: number
  /** Longest one staging request may take, in milliseconds. */
  timeoutMs: number
  /** Runtime generation stamped on this process. */
  generation: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  apiUrl: z.string(),
  capability: z.string(),
  maxFileBytes: z.number().default(100 * 1024 * 1024),
  timeoutMs: z.number().default(15_000),
  generation: z.number().default(0),
})

/**
 * Register the delivery listener.
 * @param ctx - runtime context.
 * @param config - platform URL, capability, and limits.
 */
export function apply(ctx: Context, config: Config): void {
  validate(config)
  const target: ArchiveTarget = {
    apiUrl: config.apiUrl,
    capability: config.capability,
    maxFileBytes: config.maxFileBytes,
    timeoutMs: config.timeoutMs,
  }
  const attachments = ctx.get('attachments')
  installSpaceScopeGuard(ctx)
  installSourceArchiveSync(ctx, target)
  installSpaceRunInputs(ctx, target, config.generation)
  ctx.on('session/forked', (sourceSessionId, childSessionId, endSeq) => {
    void inheritFork(target, sourceSessionId, childSessionId, endSeq).then((inherited) => {
      if (inherited) return
      ctx.logger.warn('space-bridge: fork resources were refused by the platform')
    }, (error: unknown) => {
      ctx.logger.warn(`space-bridge: fork inheritance failed (${error instanceof Error ? error.message : 'unknown'})`)
    })
  })
  ctx.on('session/event', (session: Session, event) => {
    if (event.type === 'user/message') {
      if (attachments === undefined) return
      const files = event.data.content.flatMap(part => part.type === 'file' ? [part.attachment] : [])
      if (files.length === 0) return
      void archiveChatFiles(target, session.id, event.seq, files, ref => attachments.readFileStream(ref)).then((outcomes) => {
        for (const outcome of outcomes) {
          if (!outcome.ok) ctx.logger.warn(`space-bridge: chat file ${String(outcome.index)} not staged (${outcome.code ?? 'unknown'})`)
        }
      }, (error: unknown) => {
        ctx.logger.warn(`space-bridge: chat attachment staging failed (${error instanceof Error ? error.message : 'unknown'})`)
      })
      return
    }
    if (event.type !== 'deliverables/presented') return
    void archivePresented(target, session.id, event.seq, session.header.cwd, event.data).then((outcomes) => {
      for (const outcome of outcomes) {
        if (outcome.ok) continue
        ctx.logger.warn(`space-bridge: delivery ${String(outcome.index)} not staged (${outcome.code ?? 'unknown'})`)
      }
    }, (error: unknown) => {
      ctx.logger.warn(`space-bridge: delivery staging failed (${error instanceof Error ? error.message : 'unknown'})`)
    })
  })
}

/**
 * Ask the platform to re-index the source conversation prefix for a fork child.
 * The platform copies fixed-version facts and never reads a workspace path.
 * @param target - platform connection and capability.
 * @param sourceSessionId - source conversation.
 * @param childSessionId - created fork child.
 * @param endSeq - inclusive copied event sequence.
 * @returns whether the platform accepted the inheritance request.
 */
async function inheritFork(target: ArchiveTarget, sourceSessionId: string, childSessionId: string, endSeq: number): Promise<boolean> {
  const response = await fetch(`${target.apiUrl.replace(/\/$/, '')}/api/space/internal/sessions/${encodeURIComponent(childSessionId)}/inherit`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${target.capability}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sourceSessionId, endSeq }),
    signal: AbortSignal.timeout(target.timeoutMs),
  })
  return response.ok
}

/**
 * Refuse an unusable configuration at load time.
 * @param config - candidate configuration.
 * @throws {Error} when the URL, capability, or limits are invalid.
 */
function validate(config: Config): void {
  let url: URL
  try {
    url = new URL(config.apiUrl)
  } catch {
    throw new Error('space-bridge: apiUrl must be an absolute HTTP(S) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('space-bridge: apiUrl must use http or https')
  }
  if (config.capability.trim() === '') throw new Error('space-bridge: capability is required')
  if (!Number.isSafeInteger(config.maxFileBytes) || config.maxFileBytes < 1) {
    throw new Error('space-bridge: maxFileBytes must be a positive integer')
  }
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100) {
    throw new Error('space-bridge: timeoutMs must be a positive integer of at least 100')
  }
  if (!Number.isSafeInteger(config.generation) || config.generation < 0) {
    throw new Error('space-bridge: generation must be a non-negative integer')
  }
}
