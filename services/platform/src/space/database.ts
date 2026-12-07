/**
 * Open the metadata database that holds the asset-space side tables.
 *
 * SQLite deployments keep the space schema in its own `space.sqlite` beside the
 * identity database; PostgreSQL deployments reuse the platform connection URL
 * and record their versions in `space_schema_migrations`, so the two schemas
 * upgrade independently.
 *
 * @module @deepseek-ai/dsh-platform-services/space/database
 */

import { join } from 'node:path'
import type { IdentityStorageConfig } from '../config.ts'
import type { SyncDatabase } from '../storage/database.ts'
import { PostgresDatabase } from '../storage/postgres-database.ts'
import { SqliteDatabase } from '../storage/sqlite-database.ts'

/**
 * Open the configured asset-space database.
 * @param storage - platform storage backend and URL.
 * @param dataDir - platform data directory for the SQLite file.
 * @returns the open synchronous database handle.
 */
export function openSpaceDatabase(storage: IdentityStorageConfig, dataDir: string): SyncDatabase {
  if (storage.kind === 'postgres') return new PostgresDatabase(storage.postgresUrl)
  return new SqliteDatabase(join(dataDir, 'space.sqlite'))
}
