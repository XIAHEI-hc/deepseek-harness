/**
 * Materialize one run's authorized asset versions into the session workspace.
 *
 * The platform authorizes the versions and returns an alias manifest. This
 * module fetches each version through the runtime capability, verifies the
 * recorded digest, writes a read-only copy under `.dsh-space-inputs/<alias>/`,
 * and prepends a logged context message that names the copies. The model never
 * receives the personal library or an original host path.
 *
 * @module @deepseek-ai/dsh-api-space-bridge/run-inputs
 */

import { createHash } from 'node:crypto'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-working-directory'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ArchiveTarget } from './archive.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'space-inputs': {
      readonly kind: 'space-inputs'
      /** Project whose run manifest produced these copies, or the session directory marker. */
      readonly workspaceId: string
      /** Run id whose manifest this turn used. */
      readonly runId: string
      /** Version ids materialized for this turn. */
      readonly versionIds: readonly string[]
    }
  }
}

/** Coordinates sent to the platform run-preparation endpoint. */
interface RunPrepareInput {
  readonly runId: string
  readonly sessionId: string
  readonly workspaceId: string
  readonly generation: number
  readonly projectId?: string
}

/** One authorized manifest row. */
export interface RunInputManifest {
  readonly alias: string
  readonly name: string
  readonly mime: string
  readonly sha256: string
  readonly size: number
  readonly versionId: string
}

/** One materialized file. */
export interface MaterializedInput {
  readonly alias: string
  readonly relativePath: string
  readonly sha256: string
  readonly size: number
}

/** Directory under the session workspace holding the copies. */
export const RUN_INPUTS_DIRECTORY = '.dsh-space-inputs'

/**
 * Fetch and verify one version's bytes.
 * @param target - platform connection.
 * @param versionId - version id.
 * @param expectedSha - digest recorded in the manifest.
 * @param fetchImpl - fetch implementation.
 * @returns the verified bytes.
 * @throws {Error} when the response fails, the digest differs, or the size differs.
 */
export async function fetchVersionBytes(
  target: ArchiveTarget,
  versionId: string,
  expectedSha: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const response = await fetchImpl(`${target.apiUrl.replace(/\/$/, '')}/api/space/internal/versions/${encodeURIComponent(versionId)}/content`, {
    headers: { authorization: `Bearer ${target.capability}` },
    signal: AbortSignal.timeout(target.timeoutMs),
  })
  if (!response.ok) throw new Error(`version-fetch-${String(response.status)}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > target.maxFileBytes) throw new Error('too-large')
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha) throw new Error('digest-mismatch')
  return bytes
}

/**
 * Write every manifest row as a read-only copy under the session workspace.
 * @param workspaceRoot - session working directory.
 * @param items - authorized manifest rows.
 * @param target - platform connection.
 * @param fetchImpl - fetch implementation.
 * @returns the materialized relative paths.
 */
export async function materializeRunInputs(
  workspaceRoot: string,
  items: readonly RunInputManifest[],
  target: ArchiveTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<MaterializedInput[]> {
  if (items.length === 0) return []
  const root = join(workspaceRoot, RUN_INPUTS_DIRECTORY)
  const seen = new Set<string>()
  const materialized: MaterializedInput[] = []
  for (const item of items) {
    if (!/^a[0-9]{2}$/.test(item.alias)) throw new Error('invalid-alias')
    if (seen.has(item.alias)) throw new Error('duplicate-alias')
    seen.add(item.alias)
    const name = basename(item.name)
    if (name === '' || name === '.' || name === '..') throw new Error('invalid-name')
    const bytes = await fetchVersionBytes(target, item.versionId, item.sha256, fetchImpl)
    if (bytes.length !== item.size) throw new Error('size-mismatch')
    const directory = join(root, item.alias)
    // Earlier turns leave read-only copies behind; clear the alias directory
    // before writing so a later turn can materialize a new version at the
    // same path instead of failing to overwrite a 0400 file.
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, name)
    await writeFile(path, bytes, { mode: 0o400 })
    await chmod(path, 0o400).catch(() => undefined)
    materialized.push({ alias: item.alias, relativePath: `${RUN_INPUTS_DIRECTORY}/${item.alias}/${name}`, sha256: item.sha256, size: item.size })
  }
  return materialized
}

/**
 * Install the pre-step listener that prepares and materializes run inputs.
 * @param ctx - runtime context.
 * @param target - platform connection.
 * @param generation - runtime generation for the run manifest.
 */
export function installSpaceRunInputs(ctx: Context, target: ArchiveTarget, generation: number): void {
  ctx.inject(['workingDirectory'], (scope) => {
    scope.on('agent/pre-step', async ({ agent, signal, turn }, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const directory = await scope.workingDirectory.ensure(agent, signal)
      const projectId = ctx.workspaceRegistry.sessionProject(agent.session.id)
      const workspaceId = projectId === undefined ? directory : String(projectId)
      const runId = `space-${agent.session.id}-${String(turn)}`
      const prepared = await fetchManifest(target, {
        runId,
        sessionId: agent.session.id,
        workspaceId,
        generation,
        ...(projectId === undefined ? {} : { projectId: String(projectId) }),
      })
      if (prepared.length === 0) return decision
      const copies = await materializeRunInputs(directory, prepared, target)
      const lines = [
        'Authorized library files for this turn are available as read-only copies:',
        ...copies.map(copy => `- ${copy.relativePath} (sha256 ${copy.sha256})`),
      ]
      const injection = createUserMessage({
        content: [{ type: 'text', text: lines.join('\n') }],
        source: { kind: 'space-inputs', workspaceId, runId, versionIds: prepared.map(item => item.versionId) },
      })
      return { ...decision, messages: [injection, ...decision.messages] }
    })
  })
}

/**
 * Ask the platform to prepare one run manifest.
 * @param target - platform connection.
 * @param input - run coordinates.
 * @returns the manifest rows.
 */
async function fetchManifest(
  target: ArchiveTarget,
  input: RunPrepareInput,
): Promise<readonly RunInputManifest[]> {
  const response = await fetch(`${target.apiUrl.replace(/\/$/, '')}/api/space/internal/runs/prepare`, {
    method: 'POST',
    headers: { authorization: `Bearer ${target.capability}`, 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(target.timeoutMs),
  })
  if (!response.ok) throw new Error(`run-prepare-${String(response.status)}`)
  const body = await response.json() as { items?: readonly RunInputManifest[] }
  return body.items ?? []
}

/**
 * Remove the materialized directory after a run finishes or is revoked.
 * @param workspaceRoot - session working directory.
 */
export async function clearRunInputs(workspaceRoot: string): Promise<void> {
  await rm(join(workspaceRoot, RUN_INPUTS_DIRECTORY), { recursive: true, force: true })
}
