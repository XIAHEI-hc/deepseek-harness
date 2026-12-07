/**
 * PostgreSQL migration test of the asset space.
 *
 * Runs only when `DSH_TEST_POSTGRES_URL` names a reachable database; the default
 * suite keeps exercising SQLite. The database must be dedicated to this test
 * because the case drops and recreates only the `space_` tables.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.postgres.spec
 */

import { describe, expect, it } from 'vitest'
import { PostgresDatabase } from '../src/storage/postgres-database.ts'
import { migrateIdentityDatabase } from '../src/identity/migrations.ts'
import { migrateSpaceDatabase, SPACE_SCHEMA_VERSION, spaceSchemaVersion } from '../src/space/migrations.ts'
import { SpaceQuotaStore } from '../src/space/quota.ts'

const postgresUrl = process.env.DSH_TEST_POSTGRES_URL ?? ''

/** Drop every space table so the case starts from an empty namespace. */
const DROP_SPACE_TABLES = `
  DROP TABLE IF EXISTS space_selections CASCADE;
  DROP TABLE IF EXISTS space_legacy_map CASCADE;
  DROP TABLE IF EXISTS space_import_batches CASCADE;
  DROP TABLE IF EXISTS space_outbox CASCADE;
  DROP TABLE IF EXISTS space_run_inputs CASCADE;
  DROP TABLE IF EXISTS space_runs CASCADE;
  DROP TABLE IF EXISTS space_bindings CASCADE;
  DROP TABLE IF EXISTS space_origins CASCADE;
  DROP TABLE IF EXISTS space_idempotency CASCADE;
  DROP TABLE IF EXISTS space_events CASCADE;
  DROP TABLE IF EXISTS space_uploads CASCADE;
  DROP TABLE IF EXISTS space_quotas CASCADE;
  DROP TABLE IF EXISTS space_versions CASCADE;
  DROP TABLE IF EXISTS space_blobs CASCADE;
  DROP TABLE IF EXISTS space_assets CASCADE;
  DROP TABLE IF EXISTS space_folders CASCADE;
  DROP TABLE IF EXISTS space_schema_migrations CASCADE;
`

describe.skipIf(postgresUrl === '')('space over PostgreSQL', () => {
  it('applies migrations twice without duplicate rows and keeps the identity schema', () => {
    const database = new PostgresDatabase(postgresUrl)
    try {
      database.exec(DROP_SPACE_TABLES)
      migrateIdentityDatabase(database, '2026-12-07T00:00:00.000Z')
      expect(migrateSpaceDatabase(database, '2026-12-07T00:00:00.000Z')).toEqual([1, 2, 3, 4, 5])
      expect(migrateSpaceDatabase(database, '2026-12-07T00:00:01.000Z')).toEqual([])
      expect(spaceSchemaVersion(database)).toBe(SPACE_SCHEMA_VERSION)
      const tables = database
        .prepare("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'space_%' ORDER BY table_name")
        .all()
        .map(row => String(row['table_name']))
      expect(tables).toEqual(expect.arrayContaining([
        'space_assets', 'space_blobs', 'space_bindings', 'space_events', 'space_folders',
        'space_idempotency', 'space_import_batches', 'space_legacy_map', 'space_outbox', 'space_selections',
        'space_quotas', 'space_run_inputs', 'space_runs', 'space_uploads', 'space_versions',
      ]))
      const quota = new SpaceQuotaStore(database)
      quota.ensure('pg-owner', 5 * 1024 * 1024 * 1024, '2026-12-07T00:00:00.000Z')
      quota.reserve('pg-owner', 1024, '2026-12-07T00:00:01.000Z')
      const read = quota.read('pg-owner', 5 * 1024 * 1024 * 1024, '2026-12-07T00:00:02.000Z')
      expect(read.reservedBytes).toBe(1024)
      expect(read.limitBytes).toBe(5 * 1024 * 1024 * 1024)
      const migrations = database.prepare('SELECT COUNT(*) AS count FROM space_schema_migrations').get()
      expect(Number(migrations?.['count'])).toBe(SPACE_SCHEMA_VERSION)
      database.exec("DELETE FROM space_quotas WHERE owner_id = 'pg-owner'")
    } finally {
      database.close()
    }
  })
})
