/**
 * Shared fixtures for the asset-space tests.
 *
 * Each test opens its own temporary database and object root so cases never
 * share quota rows, cursors, or staged bytes and can run in any order.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.support
 */

import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SyncDatabase } from '../src/storage/database.ts'
import { SqliteDatabase } from '../src/storage/sqlite-database.ts'
import { loadSpaceConfig, type SpaceConfig } from '../src/space/config.ts'
import { openSpaceService, type SpaceActor, type SpaceService } from '../src/space/service.ts'
import type { SpaceScopeResolver, TrustedProjectScope, TrustedSessionScope } from '../src/space/policy.ts'

/** One opened test space. */
export interface TestSpace {
  readonly service: SpaceService
  readonly config: SpaceConfig
  readonly database: SyncDatabase
  readonly directory: string
  /** Fixed clock so upload deadlines are deterministic. */
  readonly advance: (milliseconds: number) => void
  close(): Promise<void>
}

/** Default start time of every test space; anchored to the wall clock so filesystem mtimes compare correctly. */
const START = Date.now()

/** Trusted-scope bridge used by tests; strict mode returns no scope. */
export class FakeScopeResolver implements SpaceScopeResolver {
  /** When true, every lookup misses as an unknown conversation or project. */
  strict = false
  private readonly sessions = new Map<string, TrustedSessionScope>()
  private readonly projects = new Map<string, TrustedProjectScope>()

  /** Register one conversation scope keyed by owner and conversation. */
  addSession(scope: TrustedSessionScope): void {
    this.sessions.set(`${scope.ownerId}:${scope.sessionId}`, scope)
  }

  /** Register one project scope. */
  addProject(scope: TrustedProjectScope): void {
    this.projects.set(scope.projectId, scope)
  }

  async resolveSession(input: { readonly ownerId: string; readonly sessionId: string; readonly workspaceId?: string | undefined; readonly generation?: number | undefined }): Promise<TrustedSessionScope | undefined> {
    const registered = this.sessions.get(`${input.ownerId}:${input.sessionId}`)
    if (registered !== undefined) return registered
    if (this.strict) return undefined
    return { ownerId: input.ownerId, sessionId: input.sessionId, workspaceId: 'ws-1', projectId: 'proj-1', generation: 1, state: 'active' }
  }

  async resolveProject(input: { readonly ownerId: string; readonly projectId: string }): Promise<TrustedProjectScope | undefined> {
    const registered = this.projects.get(input.projectId)
    if (registered !== undefined) return registered
    if (this.strict) return undefined
    return { ownerId: input.ownerId, projectId: input.projectId, workspaceId: 'ws-1', sessionIds: [], state: 'active' }
  }
}

/**
 * Open one isolated asset space backed by SQLite.
 * @param overrides - space configuration overrides applied after the defaults.
 * @returns the opened service and its temporary directory.
 */
export async function openTestSpace(overrides: Partial<SpaceConfig> = {}, scopeResolver: SpaceScopeResolver | null = new FakeScopeResolver()): Promise<TestSpace> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-'))
  const config = loadSpaceConfig({
    APP_ENV: 'testing',
    DSH_SPACE_ENABLED: 'true',
    DSH_SPACE_ROOT: join(directory, 'space'),
    DSH_SPACE_MAX_ASSET_MIB: '8',
    DSH_SPACE_QUOTA_MIB: '64',
  }, {
    appEnv: 'testing',
    dataDir: join(directory, 'data'),
    runtimeRoot: join(directory, 'spaces'),
  })
  const merged: SpaceConfig = { ...config, ...overrides }
  const database = new SqliteDatabase(join(directory, 'data', 'identity.sqlite'))
  let now = START
  const clock = (): Date => new Date(now)
  const service = await openSpaceService({
    config: merged,
    database,
    secret: 'test-space-owner-secret-0123456789abcdef',
    realm: 'test',
    ...(scopeResolver === null ? {} : { scopeResolver }),
    clock,
  })
  return {
    service,
    config: merged,
    database,
    directory,
    advance: (milliseconds: number): void => {
      now += milliseconds
    },
    close: async (): Promise<void> => {
      database.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

/**
 * Build one authenticated actor for a test owner.
 * @param ownerId - owner id.
 * @param requestId - request id recorded in audit rows.
 * @returns the actor value.
 */
export function actor(ownerId: string, requestId = 'req-0001'): SpaceActor {
  return { ownerId, sessionId: `ses_${ownerId}`, requestId }
}

/**
 * Compute the lowercase hex SHA-256 of one buffer.
 * @param bytes - content bytes.
 * @returns the digest.
 */
export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Run one complete upload through reserve, receive, and commit.
 * @param service - open test service.
 * @param owner - owning user.
 * @param name - file name.
 * @param bytes - file bytes.
 * @param options - optional folder, asset update base, or idempotency key.
 * @returns the committed facts.
 */
export async function upload(
  service: SpaceService,
  owner: string,
  name: string,
  bytes: Uint8Array,
  options: { readonly folderId?: string; readonly assetId?: string; readonly baseVersionId?: string; readonly idempotencyKey?: string } = {},
): Promise<{ assetId: string; versionId: string; sha256: string; size: number }> {
  const actorValue = actor(owner)
  const digest = sha256(bytes)
  const reservation = service.createUpload(actorValue, {
    name,
    size: bytes.length,
    sha256: digest,
    folderId: options.folderId ?? '',
    ...(options.assetId === undefined ? {} : { assetId: options.assetId }),
    ...(options.baseVersionId === undefined ? {} : { baseVersionId: options.baseVersionId }),
  }, options.idempotencyKey)
  await service.receiveUpload(actorValue, reservation.id, (async function* stream(): AsyncGenerator<Uint8Array> {
    yield bytes
  })())
  const result = await service.commitUpload(actorValue, reservation.id, options.idempotencyKey)
  return { assetId: result.assetId, versionId: result.versionId, sha256: result.sha256, size: result.size }
}

/**
 * Read one download stream fully into a buffer.
 * @param stream - readable stream.
 * @returns the concatenated bytes.
 */
export async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    else chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}
