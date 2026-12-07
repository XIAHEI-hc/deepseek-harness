/**
 * Versioned DDL migrations for the W3 asset-space database.
 *
 * The space schema lives beside the identity schema in the same database but
 * records its own versions in `space_schema_migrations`, so enabling or
 * upgrading the feature never rewrites an identity migration. Statements avoid
 * dialect-specific types: bytes are `BIGINT`, booleans are `INTEGER`, and
 * timestamps are ISO-8601 UTC `TEXT` values on both PostgreSQL and SQLite.
 *
 * @module @deepseek-ai/dsh-platform-services/space/migrations
 */

import type { SyncDatabase } from '../storage/database.ts'

/** One numbered space schema migration. */
export interface SpaceMigration {
  /** Monotonic migration number; applied versions are never rewritten. */
  readonly version: number
  /** DDL executed exactly once inside the migration transaction. */
  readonly statements: string
}

/** Bumped whenever a new statement is appended to {@link SPACE_MIGRATIONS}. */
export const SPACE_SCHEMA_VERSION = 5

/**
 * Space schema migrations.
 *
 * Version 1 creates the personal asset store. Version 2 adds the durable
 * delivery outbox. Version 3 adds the legacy import ledger used by `space-import`.
 */
export const SPACE_MIGRATIONS: readonly SpaceMigration[] = [
  {
    version: 1,
    statements: `
      CREATE TABLE space_folders (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        parent_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE UNIQUE INDEX space_folders_parent_name ON space_folders (owner_id, parent_id, normalized_name);
      CREATE INDEX space_folders_owner ON space_folders (owner_id, updated_at);

      CREATE TABLE space_assets (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        folder_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('upload','chat','delivery','answer','legacy')),
        current_version_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ready','trashed')),
        favorite INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        PRIMARY KEY (owner_id, id)
      );
      CREATE INDEX space_assets_list ON space_assets (owner_id, status, updated_at, id);
      CREATE INDEX space_assets_folder ON space_assets (owner_id, folder_id, status, updated_at);
      CREATE INDEX space_assets_name ON space_assets (owner_id, normalized_name);

      CREATE TABLE space_versions (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        blob_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size BIGINT NOT NULL,
        mime TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, id),
        UNIQUE (owner_id, asset_id, ordinal)
      );
      CREATE INDEX space_versions_asset ON space_versions (owner_id, asset_id, ordinal);

      CREATE TABLE space_blobs (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        opaque_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('staged','ready','deleted')),
        size BIGINT NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE UNIQUE INDEX space_blobs_key ON space_blobs (owner_id, opaque_key);

      CREATE TABLE space_origins (
        owner_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('upload','chat','delivery','answer','legacy')),
        workspace_id TEXT,
        session_id TEXT,
        turn_id TEXT,
        event_key TEXT,
        source_deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX space_origins_version ON space_origins (owner_id, version_id);
      CREATE INDEX space_origins_event ON space_origins (owner_id, event_key);

      CREATE TABLE space_bindings (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('project','session')),
        scope_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        granted_by TEXT NOT NULL,
        revoked_at TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE UNIQUE INDEX space_bindings_project_version ON space_bindings (owner_id, scope_id, asset_id)
        WHERE scope_kind = 'project' AND revoked_at IS NULL;
      CREATE UNIQUE INDEX space_bindings_session_version ON space_bindings (owner_id, scope_id, version_id)
        WHERE scope_kind = 'session' AND revoked_at IS NULL;
      CREATE INDEX space_bindings_scope ON space_bindings (owner_id, scope_kind, scope_id, revoked_at);

      CREATE TABLE space_runs (
        owner_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared','started','revoked','finished')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, run_id)
      );
      CREATE INDEX space_runs_session ON space_runs (owner_id, session_id, expires_at);

      CREATE TABLE space_run_inputs (
        owner_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        version_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size BIGINT NOT NULL,
        grant_reasons TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, run_id, alias)
      );

      CREATE TABLE space_uploads (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        folder_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'delivery',
        asset_id TEXT,
        base_version_id TEXT,
        expected_size BIGINT NOT NULL,
        reserved_bytes BIGINT NOT NULL,
        sha256 TEXT NOT NULL,
        blob_id TEXT,
        received_size BIGINT,
        received_sha256 TEXT,
        state TEXT NOT NULL CHECK (state IN ('open','committed','aborted','expired')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE INDEX space_uploads_state ON space_uploads (owner_id, state, expires_at);

      CREATE TABLE space_quotas (
        owner_id TEXT NOT NULL PRIMARY KEY,
        used_bytes BIGINT NOT NULL DEFAULT 0,
        reserved_bytes BIGINT NOT NULL DEFAULT 0,
        limit_bytes BIGINT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE space_idempotency (
        owner_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result_id TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (owner_id, operation, key)
      );

      CREATE TABLE space_events (
        id TEXT NOT NULL PRIMARY KEY,
        owner_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        result TEXT NOT NULL,
        reason_code TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX space_events_owner_time ON space_events (owner_id, created_at);
    `,
  },
  {
    version: 2,
    statements: `
      CREATE TABLE space_outbox (
        owner_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        item_index INTEGER NOT NULL,
        snapshot_id TEXT NOT NULL,
        blob_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size BIGINT NOT NULL,
        sha256 TEXT NOT NULL,
        folder_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'delivery',
        asset_id TEXT,
        version_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('pending','copying','ready','retryable','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at TEXT,
        lease_until TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, event_key)
      );
      CREATE INDEX space_outbox_due ON space_outbox (state, retry_at, lease_until);
      CREATE INDEX space_outbox_session ON space_outbox (owner_id, session_id, seq);
    `,
  },
  {
    version: 3,
    statements: `
      CREATE TABLE space_legacy_map (
        owner_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_scope TEXT NOT NULL,
        legacy_key TEXT NOT NULL,
        version_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        binding_id TEXT,
        batch_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (owner_id, source_kind, source_scope, legacy_key)
      );
      CREATE INDEX space_legacy_batch ON space_legacy_map (batch_id, state);
      CREATE TABLE space_import_batches (
        id TEXT NOT NULL PRIMARY KEY,
        owner_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        state TEXT NOT NULL,
        scanned INTEGER NOT NULL DEFAULT 0,
        imported INTEGER NOT NULL DEFAULT 0,
        missing INTEGER NOT NULL DEFAULT 0,
        conflict INTEGER NOT NULL DEFAULT 0,
        unknown INTEGER NOT NULL DEFAULT 0,
        excluded INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    statements: `
      CREATE TABLE space_selections (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        draft_id TEXT,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE UNIQUE INDEX space_selections_active ON space_selections (owner_id, session_id, version_id)
        WHERE consumed_at IS NULL;
      CREATE INDEX space_selections_session ON space_selections (owner_id, session_id, consumed_at, expires_at);
    `,
  },
  {
    version: 5,
    statements: `
      ALTER TABLE space_run_inputs ADD COLUMN name TEXT NOT NULL DEFAULT '';
      ALTER TABLE space_run_inputs ADD COLUMN mime TEXT NOT NULL DEFAULT 'application/octet-stream';
    `,
  },
]

/**
 * Apply every migration the database does not record yet.
 * @param database - open metadata database handle.
 * @param appliedAt - ISO timestamp recorded for migrations applied by this call.
 * @returns the migration versions this call applied.
 */
export function migrateSpaceDatabase(database: SyncDatabase, appliedAt: string): readonly number[] {
  database.exec(
    'CREATE TABLE IF NOT EXISTS space_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
  )
  const applied = new Set<number>()
  for (const row of database.prepare('SELECT version FROM space_schema_migrations').all()) {
    const version = row['version']
    if (typeof version === 'number') applied.add(version)
    else if (typeof version === 'bigint') applied.add(Number(version))
    else throw new Error('space schema_migrations.version is not an integer')
  }
  const appliedNow: number[] = []
  for (const migration of SPACE_MIGRATIONS) {
    if (applied.has(migration.version)) continue
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(migration.statements)
      database
        .prepare('INSERT INTO space_schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, appliedAt)
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
    appliedNow.push(migration.version)
  }
  return appliedNow
}

/**
 * Read the highest applied space migration version.
 * @param database - open metadata database handle.
 * @returns the version, or 0 when the space schema is absent.
 */
export function spaceSchemaVersion(database: SyncDatabase): number {
  try {
    const row = database.prepare('SELECT MAX(version) AS version FROM space_schema_migrations').get()
    const value = row?.['version']
    return typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0
  } catch {
    return 0
  }
}
