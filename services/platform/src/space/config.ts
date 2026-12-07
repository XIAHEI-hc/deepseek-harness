/**
 * Configuration and on-disk roots of the W3 asset space.
 *
 * The feature is off by default. Enabling it requires a dedicated root outside
 * the per-user runtime spaces: the space stores original bytes that no user
 * runtime may read directly. Validation runs at boot so a deployment cannot
 * start with overlapping roots or a quota smaller than one asset.
 *
 * @module @deepseek-ai/dsh-platform-services/space/config
 */

import { lstat, mkdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AppEnv } from '../config.ts'

/** Resolved asset-space configuration. */
export interface SpaceConfig {
  /** Whether the browser and internal APIs are mounted. */
  readonly enabled: boolean
  /** Absolute directory holding objects, staging, snapshots, and operator records. */
  readonly root: string
  /** Largest accepted single asset, in bytes. */
  readonly maxAssetBytes: number
  /** Per-user byte limit covering live assets and trash. */
  readonly quotaBytes: number
  /** Days a trashed asset keeps its bytes before the cleanup job may delete them. */
  readonly trashRetentionDays: number
  /** Lifetime of an uncommitted upload reservation, in milliseconds. */
  readonly uploadTtlMs: number
  /** Longest lifetime of one run input manifest, in milliseconds. */
  readonly runTtlMs: number
  /** Lifetime of one draft conversation selection, in milliseconds. */
  readonly selectionTtlMs: number
  /** Whether the outbox worker pauses new archival passes. */
  readonly outboxPaused: boolean
  /** Optional webhook receiving sanitized space alerts. */
  readonly alertWebhookUrl: string
  /** Pending rows that trigger a backlog alert and automatic pause; 0 disables. */
  readonly backlogAlertThreshold: number
  /** Whether text and safe images may be rendered inline by the browser. */
  readonly inlinePreview: boolean
  /** Whether the delivery archival worker runs in this process. */
  readonly archiveWorker: boolean
  /** How often the archival worker scans for due deliveries, in milliseconds. */
  readonly archiveIntervalMs: number
  /** Interval of the trash and orphan cleanup sweep, in milliseconds. */
  readonly cleanupIntervalMs: number
  /** Age an unreferenced object or staging directory must reach before cleanup deletes it. */
  readonly orphanGraceMs: number
  /** Default page size of list endpoints. */
  readonly listDefaultLimit: number
  /** Largest accepted page size of list endpoints. */
  readonly listMaxLimit: number
}

/** Directory layout derived from one space root. */
export interface SpacePaths {
  readonly root: string
  /** Committed original objects named by owner key, shard, and blob id. */
  readonly objects: string
  /** In-flight upload bodies; never visible to readers. */
  readonly staging: string
  /** Immutable delivery snapshots written before archival. */
  readonly snapshots: string
  /** Operator batch manifests, checksums, and rollback records. */
  readonly ops: string
}

/** Configuration inputs a deployment provides outside the space section. */
export interface SpaceConfigContext {
  readonly appEnv: AppEnv
  readonly dataDir: string
  /** Root of the per-user runtime spaces; the asset space must not overlap it. */
  readonly runtimeRoot: string
}

/** Default single-asset limit: 100 MiB. */
export const DEFAULT_SPACE_MAX_ASSET_BYTES = 100 * 1024 * 1024
/** Default per-user quota: 5 GiB. */
export const DEFAULT_SPACE_QUOTA_BYTES = 5 * 1024 * 1024 * 1024
/** Default trash retention: 30 days. */
export const DEFAULT_SPACE_TRASH_DAYS = 30
/** Default uncommitted upload lifetime: two hours. */
export const DEFAULT_SPACE_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000
/** Default draft selection lifetime: sixty minutes. */
export const DEFAULT_SPACE_SELECTION_TTL_MS = 60 * 60 * 1000
/** Default run manifest lifetime: fifteen minutes. */
export const DEFAULT_SPACE_RUN_TTL_MS = 15 * 60 * 1000
/** Default archival scan interval: fifteen seconds. */
export const DEFAULT_SPACE_ARCHIVE_INTERVAL_MS = 15 * 1000
/** Default cleanup sweep interval: fifteen minutes. */
export const DEFAULT_SPACE_CLEANUP_INTERVAL_MS = 15 * 60 * 1000
/** Default grace for an unreferenced object or staging directory: sixty minutes. */
export const DEFAULT_SPACE_ORPHAN_GRACE_MS = 60 * 60 * 1000
/** Default list page size. */
export const DEFAULT_SPACE_LIST_LIMIT = 50
/** Largest accepted list page size. */
export const MAX_SPACE_LIST_LIMIT = 100

/**
 * Read one non-negative integer environment value.
 * @param raw - raw environment text.
 * @param name - variable name for the error message.
 * @param fallback - value used when the text is blank.
 * @returns the parsed integer.
 * @throws {Error} when the text is not a non-negative integer.
 */
function integer(raw: string, name: string, fallback: number): number {
  if (raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  return Number(raw)
}

/**
 * Read one boolean environment value.
 * @param raw - raw environment text.
 * @param name - variable name for the error message.
 * @param fallback - value used when the text is blank.
 * @returns the parsed boolean.
 * @throws {Error} when the text is not a recognized boolean.
 */
function boolean(raw: string, name: string, fallback: boolean): boolean {
  if (raw === '') return fallback
  const normalized = raw.toLowerCase()
  if (['true', '1', 'yes'].includes(normalized)) return true
  if (['false', '0', 'no'].includes(normalized)) return false
  throw new Error(`${name} must be a boolean, got ${JSON.stringify(raw)}`)
}

/**
 * Prove one path is inside another without being the root itself.
 * @param root - containing root.
 * @param candidate - path to prove.
 * @returns true when the candidate is strictly below the root.
 */
function isStrictlyInside(root: string, candidate: string): boolean {
  const offset = relative(resolve(root), resolve(candidate))
  return offset !== '' && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
}

/**
 * Resolve the asset-space configuration from an environment mapping.
 * @param env - environment mapping.
 * @param context - deployment facts the space section does not own.
 * @returns the resolved configuration.
 * @throws {Error} listing every invalid setting.
 */
export function loadSpaceConfig(env: NodeJS.ProcessEnv, context: SpaceConfigContext): SpaceConfig {
  const read = (name: string, fallback: string): string => {
    const value = env[name]
    return value === undefined || value.trim() === '' ? fallback : value.trim()
  }
  const enabled = boolean(read('DSH_SPACE_ENABLED', 'false'), 'DSH_SPACE_ENABLED', false)
  const root = resolve(read('DSH_SPACE_ROOT', join(context.dataDir, 'space')))
  const maxAssetBytes = integer(read('DSH_SPACE_MAX_ASSET_MIB', ''), 'DSH_SPACE_MAX_ASSET_MIB', DEFAULT_SPACE_MAX_ASSET_BYTES / (1024 * 1024)) * 1024 * 1024
  const quotaBytes = integer(read('DSH_SPACE_QUOTA_MIB', ''), 'DSH_SPACE_QUOTA_MIB', DEFAULT_SPACE_QUOTA_BYTES / (1024 * 1024)) * 1024 * 1024
  const trashRetentionDays = integer(read('DSH_SPACE_TRASH_DAYS', ''), 'DSH_SPACE_TRASH_DAYS', DEFAULT_SPACE_TRASH_DAYS)
  const uploadTtlMs = integer(read('DSH_SPACE_UPLOAD_TTL_MINUTES', ''), 'DSH_SPACE_UPLOAD_TTL_MINUTES', DEFAULT_SPACE_UPLOAD_TTL_MS / 60_000) * 60_000
  const runTtlMs = integer(read('DSH_SPACE_RUN_TTL_MINUTES', ''), 'DSH_SPACE_RUN_TTL_MINUTES', DEFAULT_SPACE_RUN_TTL_MS / 60_000) * 60_000
  const outboxPaused = boolean(read('DSH_SPACE_OUTBOX_PAUSED', ''), 'DSH_SPACE_OUTBOX_PAUSED', false)
  const alertWebhookUrl = read('DSH_SPACE_ALERT_WEBHOOK_URL', '')
  const backlogAlertThreshold = integer(read('DSH_SPACE_BACKLOG_ALERT_THRESHOLD', ''), 'DSH_SPACE_BACKLOG_ALERT_THRESHOLD', 0)
  const selectionTtlMs = integer(read('DSH_SPACE_SELECTION_TTL_MINUTES', ''), 'DSH_SPACE_SELECTION_TTL_MINUTES', DEFAULT_SPACE_SELECTION_TTL_MS / 60_000) * 60_000
  const inlinePreview = boolean(read('DSH_SPACE_INLINE_PREVIEW', ''), 'DSH_SPACE_INLINE_PREVIEW', true)
  const archiveWorker = boolean(read('DSH_SPACE_ARCHIVE_WORKER', ''), 'DSH_SPACE_ARCHIVE_WORKER', true)
  const archiveIntervalMs = integer(read('DSH_SPACE_ARCHIVE_INTERVAL_SECONDS', ''), 'DSH_SPACE_ARCHIVE_INTERVAL_SECONDS', DEFAULT_SPACE_ARCHIVE_INTERVAL_MS / 1000) * 1000
  const cleanupIntervalMs = integer(read('DSH_SPACE_CLEANUP_INTERVAL_SECONDS', ''), 'DSH_SPACE_CLEANUP_INTERVAL_SECONDS', DEFAULT_SPACE_CLEANUP_INTERVAL_MS / 1000) * 1000
  const orphanGraceMs = integer(read('DSH_SPACE_ORPHAN_GRACE_MINUTES', ''), 'DSH_SPACE_ORPHAN_GRACE_MINUTES', DEFAULT_SPACE_ORPHAN_GRACE_MS / 60_000) * 60_000
  const listDefaultLimit = integer(read('DSH_SPACE_LIST_DEFAULT_LIMIT', ''), 'DSH_SPACE_LIST_DEFAULT_LIMIT', DEFAULT_SPACE_LIST_LIMIT)
  const listMaxLimit = integer(read('DSH_SPACE_LIST_MAX_LIMIT', ''), 'DSH_SPACE_LIST_MAX_LIMIT', MAX_SPACE_LIST_LIMIT)
  const config: SpaceConfig = {
    enabled,
    root,
    maxAssetBytes,
    quotaBytes,
    trashRetentionDays,
    uploadTtlMs,
    runTtlMs,
    selectionTtlMs,
    outboxPaused,
    alertWebhookUrl,
    backlogAlertThreshold,
    inlinePreview,
    archiveWorker,
    archiveIntervalMs,
    cleanupIntervalMs,
    orphanGraceMs,
    listDefaultLimit,
    listMaxLimit,
  }
  validateSpaceConfig(config, context)
  return config
}

/**
 * Re-check one resolved space configuration against deployment roots.
 *
 * Embedded deployments merge partial overrides after the environment load, so
 * the overlap and limit rules are re-applied to the merged value.
 * @param config - candidate configuration.
 * @param context - deployment facts the space section does not own.
 * @throws {Error} listing every invalid setting.
 */
export function validateSpaceConfig(config: SpaceConfig, context: SpaceConfigContext): void {
  const problems: string[] = []
  if (config.maxAssetBytes <= 0) problems.push('DSH_SPACE_MAX_ASSET_MIB must be greater than zero')
  if (config.quotaBytes < config.maxAssetBytes) problems.push('DSH_SPACE_QUOTA_MIB must be at least DSH_SPACE_MAX_ASSET_MIB')
  if (config.trashRetentionDays < 1 || config.trashRetentionDays > 3650) problems.push('DSH_SPACE_TRASH_DAYS must be between 1 and 3650')
  if (config.uploadTtlMs < 60_000) problems.push('DSH_SPACE_UPLOAD_TTL_MINUTES must be at least one minute')
  if (config.selectionTtlMs < 60_000 || config.selectionTtlMs > 24 * 60 * 60 * 1000) problems.push('DSH_SPACE_SELECTION_TTL_MINUTES must be between one and 1440 minutes')
  if (config.runTtlMs < 60_000 || config.runTtlMs > 60 * 60 * 1000) problems.push('DSH_SPACE_RUN_TTL_MINUTES must be between one and sixty minutes')
  if (config.archiveIntervalMs < 15_000 || config.archiveIntervalMs > 300_000) problems.push('DSH_SPACE_ARCHIVE_INTERVAL_SECONDS must be between fifteen and three hundred seconds')
  if (config.cleanupIntervalMs < 60_000) problems.push('DSH_SPACE_CLEANUP_INTERVAL_SECONDS must be at least sixty seconds')
  if (config.orphanGraceMs < 60_000) problems.push('DSH_SPACE_ORPHAN_GRACE_MINUTES must be at least one minute')
  if (config.listDefaultLimit < 1 || config.listDefaultLimit > MAX_SPACE_LIST_LIMIT) problems.push('DSH_SPACE_LIST_DEFAULT_LIMIT must be between 1 and 100')
  if (config.listMaxLimit < config.listDefaultLimit || config.listMaxLimit > MAX_SPACE_LIST_LIMIT) problems.push('DSH_SPACE_LIST_MAX_LIMIT must be between DSH_SPACE_LIST_DEFAULT_LIMIT and 100')
  if (config.backlogAlertThreshold < 0) problems.push('DSH_SPACE_BACKLOG_ALERT_THRESHOLD must not be negative')
  if (config.alertWebhookUrl !== '') {
    try {
      const url = new URL(config.alertWebhookUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol')
    } catch {
      problems.push('DSH_SPACE_ALERT_WEBHOOK_URL must be an http or https URL')
    }
  }
  if (isStrictlyInside(context.runtimeRoot, config.root) || isStrictlyInside(config.root, context.runtimeRoot) || resolve(context.runtimeRoot) === resolve(config.root)) {
    problems.push('DSH_SPACE_ROOT must not overlap DSH_RUNTIME_ROOT: user runtimes must not reach original asset bytes')
  }
  if (config.enabled && context.appEnv === 'production' && !isAbsolute(config.root)) {
    problems.push('DSH_SPACE_ROOT must be absolute')
  }
  if (problems.length > 0) throw new Error(`Invalid DSH space configuration:\n- ${[...new Set(problems)].join('\n- ')}`)
}

/**
 * Derive every directory of one space root.
 * @param config - resolved space configuration.
 * @returns the absolute directory paths.
 */
export function resolveSpacePaths(config: SpaceConfig): SpacePaths {
  return {
    root: config.root,
    objects: join(config.root, 'objects'),
    staging: join(config.root, 'staging'),
    snapshots: join(config.root, 'snapshots'),
    ops: join(config.root, 'ops'),
  }
}

/**
 * Create the space directories and refuse a root that is a symbolic link.
 *
 * A symlinked root would make every later object lookup follow a path the
 * deployment did not choose, so it is rejected instead of repaired.
 * @param config - resolved space configuration.
 * @returns the derived directory paths.
 * @throws {Error} when the root or a child directory is a symbolic link or not a directory.
 */
export async function ensureSpaceRoots(config: SpaceConfig): Promise<SpacePaths> {
  const paths = resolveSpacePaths(config)
  await mkdir(paths.root, { recursive: true, mode: 0o700 })
  const rootStat = await lstat(paths.root)
  if (rootStat.isSymbolicLink()) throw new Error(`DSH_SPACE_ROOT "${paths.root}" is a symbolic link`)
  if (!rootStat.isDirectory()) throw new Error(`DSH_SPACE_ROOT "${paths.root}" is not a directory`)
  for (const directory of [paths.objects, paths.staging, paths.snapshots, paths.ops]) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const stat = await lstat(directory)
    if (stat.isSymbolicLink()) throw new Error(`space directory "${directory}" is a symbolic link`)
    if (!stat.isDirectory()) throw new Error(`space directory "${directory}" is not a directory`)
  }
  return paths
}
