import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import type { Migration } from './migration-files.ts';
import { parseAddColumn, parseAddConstraint } from './sql.ts';

export const MIGRATION_LOCK = 'party_migrations';

const QUERY_TIMEOUT_MS = 5000;

const CREATE_SCHEMA_MIGRATIONS = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INT UNSIGNED NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    checksum CHAR(64) NOT NULL,
    applied_at DATETIME(3) NOT NULL,
    duration_ms INT UNSIGNED NOT NULL
  ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci`;

export interface MigrationStatus {
  applied: Migration[];
  pending: Migration[];
  /** Versions in the database that this release does not have, left by a newer release. */
  unknown: number[];
}

/** Compares the database with the given migrations. Only reads. */
export async function migrationStatus(
  connection: Connection | Pool,
  migrations: readonly Migration[],
): Promise<MigrationStatus> {
  const checksums = await appliedChecksums(connection);
  const known = new Set(migrations.map((migration) => migration.version));
  return {
    applied: migrations.filter((migration) => checksums.has(migration.version)),
    pending: migrations.filter((migration) => !checksums.has(migration.version)),
    unknown: [...checksums.keys()].filter((version) => !known.has(version)),
  };
}

export interface MigrateOptions {
  lockTimeoutSeconds?: number;
  onApplied?: (migration: Migration, durationMs: number) => void;
}

/**
 * Applies pending migrations in order and returns them. Needs a single connection, not a
 * pool, because MySQL named locks belong to the connection.
 */
export async function migrate(
  connection: Connection,
  migrations: readonly Migration[],
  { lockTimeoutSeconds = 60, onApplied }: MigrateOptions = {},
): Promise<Migration[]> {
  const [lock] = await connection.query<RowDataPacket[]>('SELECT GET_LOCK(?, ?) AS acquired', [
    MIGRATION_LOCK,
    lockTimeoutSeconds,
  ]);
  if (lock[0]?.['acquired'] !== 1) {
    throw new Error('Could not get the migration lock; another migration is running');
  }

  try {
    await connection.query(CREATE_SCHEMA_MIGRATIONS);
    const checksums = await appliedChecksums(connection);
    for (const migration of migrations) {
      const applied = checksums.get(migration.version);
      if (applied !== undefined && applied !== migration.checksum) {
        throw new Error(
          `Migration ${migration.label} has changed since it was applied; add a new migration instead`,
        );
      }
    }

    const pending = migrations.filter((migration) => !checksums.has(migration.version));
    for (const migration of pending) {
      const durationMs = await apply(connection, migration);
      onApplied?.(migration, durationMs);
    }
    return pending;
  } finally {
    // If the connection dropped, the server has already released the lock.
    await connection.query('SELECT RELEASE_LOCK(?)', [MIGRATION_LOCK]).catch(() => undefined);
  }
}

async function apply(connection: Connection, migration: Migration): Promise<number> {
  const started = performance.now();
  try {
    for (const statement of migration.up) {
      if (await alreadyDone(connection, statement)) continue;
      await connection.query(statement);
    }
  } catch (error) {
    throw new Error(
      `Migration ${migration.label} failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const durationMs = Math.round(performance.now() - started);
  await connection.execute(
    `INSERT INTO schema_migrations (version, name, checksum, applied_at, duration_ms)
     VALUES (?, ?, ?, UTC_TIMESTAMP(3), ?)`,
    [migration.version, migration.name, migration.checksum, durationMs],
  );
  return durationMs;
}

async function appliedChecksums(connection: Connection | Pool): Promise<Map<number, string>> {
  const [tables] = await connection.query<RowDataPacket[]>({
    sql: `SELECT 1 FROM information_schema.tables
           WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'`,
    timeout: QUERY_TIMEOUT_MS,
  });
  if (tables.length === 0) return new Map();
  const [rows] = await connection.query<RowDataPacket[]>({
    sql: 'SELECT version, checksum FROM schema_migrations ORDER BY version',
    timeout: QUERY_TIMEOUT_MS,
  });
  return new Map(rows.map((row) => [row['version'] as number, row['checksum'] as string]));
}

/** Whether an earlier, failed run already made this change. MySQL has no IF NOT EXISTS for it. */
async function alreadyDone(connection: Connection, statement: string): Promise<boolean> {
  const column = parseAddColumn(statement);
  if (column) {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [column.table, column.column],
    );
    return rows.length > 0;
  }
  const added = parseAddConstraint(statement);
  if (added) {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT 1 FROM information_schema.table_constraints
        WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = ?`,
      [added.table, added.constraint],
    );
    return rows.length > 0;
  }
  return false;
}
