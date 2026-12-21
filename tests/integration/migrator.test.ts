import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { connectionOptions } from '../../src/db/connection.ts';
import { loadMigrations, type Migration } from '../../src/db/migration-files.ts';
import { migrate, migrationStatus, MIGRATION_LOCK } from '../../src/db/migrator.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

let database: TestDatabase;
let connection: Connection;

beforeEach(async () => {
  database = await createTestDatabase();
  connection = await mysql.createConnection(connectionOptions(database.config));
});

afterEach(async () => {
  await connection.end();
  await database.drop();
});

async function migrationsFrom(files: Record<string, string>): Promise<Migration[]> {
  const path = mkdtempSync(join(tmpdir(), 'party-migrations-'));
  for (const [name, sql] of Object.entries(files)) {
    writeFileSync(join(path, `${name}.up.sql`), sql);
    writeFileSync(join(path, `${name}.down.sql`), 'SELECT 1;');
  }
  return loadMigrations(path);
}

async function tables(): Promise<string[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY 1',
  );
  return rows.map((row) => row['name'] as string);
}

/** Column and index layout, without AUTO_INCREMENT counters or timestamps. */
async function schema(): Promise<unknown> {
  const [columns] = await connection.query(
    `SELECT table_name AS t, column_name AS c, column_type AS ty, is_nullable AS n, column_default AS d
       FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name <> 'schema_migrations' ORDER BY 1, 2`,
  );
  const [indexes] = await connection.query(
    `SELECT table_name AS t, index_name AS i, seq_in_index AS s, column_name AS c
       FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name <> 'schema_migrations' ORDER BY 1, 2, 3`,
  );
  const [constraints] = await connection.query(
    `SELECT table_name AS t, constraint_name AS c, constraint_type AS ty
       FROM information_schema.table_constraints
      WHERE table_schema = DATABASE() AND table_name <> 'schema_migrations' ORDER BY 1, 2`,
  );
  return { columns, indexes, constraints };
}

describe('migrate', () => {
  test('applies pending migrations in order and records them', async () => {
    const migrations = await migrationsFrom({
      '0002_fill': 'INSERT INTO a (id) VALUES (7);',
      '0001_create': 'CREATE TABLE a (id INT PRIMARY KEY);',
    });
    const applied = await migrate(connection, migrations);
    expect(applied.map((m) => m.version)).toEqual([1, 2]);

    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT version, name, checksum, applied_at, duration_ms FROM schema_migrations ORDER BY version',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      version: 1,
      name: 'create',
      checksum: migrations[0]?.checksum,
    });
    expect(rows[0]?.['applied_at']).toBeInstanceOf(Date);
    expect(rows[0]?.['duration_ms']).toBeGreaterThanOrEqual(0);
  });

  test('is a no-op the second time', async () => {
    const migrations = await migrationsFrom({
      '0001_create': 'CREATE TABLE a (id INT PRIMARY KEY);',
    });
    await migrate(connection, migrations);
    expect(await migrate(connection, migrations)).toEqual([]);
  });

  test('refuses to run when an applied file has changed, and applies nothing', async () => {
    await migrate(connection, await migrationsFrom({ '0001_a': 'CREATE TABLE a (id INT);' }));
    const edited = await migrationsFrom({
      '0001_a': 'CREATE TABLE a (id BIGINT);',
      '0002_b': 'CREATE TABLE b (id INT);',
    });
    await expect(migrate(connection, edited)).rejects.toThrow(/0001_a.*changed/);
    expect(await tables()).not.toContain('b');
  });

  test('stops at a failing migration and can be re-run after a partial failure', async () => {
    const good = 'CREATE TABLE a (id INT);';
    const broken = await migrationsFrom({
      '0001_a': good,
      '0002_b': 'ALTER TABLE a ADD COLUMN note TEXT NULL; SELECT * FROM missing_table;',
    });
    await expect(migrate(connection, broken)).rejects.toThrow(/0002_b/);
    expect((await migrationStatus(connection, broken)).pending.map((m) => m.version)).toEqual([2]);

    // The column already exists from the failed run; the guard must skip it.
    const fixed = await migrationsFrom({
      '0001_a': good,
      '0002_b': 'ALTER TABLE a ADD COLUMN note TEXT NULL; CREATE TABLE b (id INT);',
    });
    expect((await migrate(connection, fixed)).map((m) => m.version)).toEqual([2]);
    expect(await tables()).toContain('b');
  });

  test('accepts a database migrated by a newer release', async () => {
    const newer = await migrationsFrom({
      '0001_a': 'CREATE TABLE a (id INT);',
      '0002_b': 'CREATE TABLE b (id INT);',
    });
    await migrate(connection, newer);
    const older = newer.slice(0, 1);
    expect(await migrate(connection, older)).toEqual([]);
    expect((await migrationStatus(connection, older)).unknown).toEqual([2]);
  });

  test('gives up when another process holds the lock', async () => {
    const other = await mysql.createConnection(connectionOptions(database.config));
    try {
      await other.query('SELECT GET_LOCK(?, 0)', [MIGRATION_LOCK]);
      const migrations = await migrationsFrom({ '0001_a': 'CREATE TABLE a (id INT);' });
      await expect(migrate(connection, migrations, { lockTimeoutSeconds: 1 })).rejects.toThrow(
        /lock/,
      );
      expect(await tables()).toEqual([]);
    } finally {
      await other.end();
    }
  });

  test('two processes migrating at once apply each migration once', async () => {
    const other = await mysql.createConnection(connectionOptions(database.config));
    try {
      const migrations = await migrationsFrom({ '0001_a': 'CREATE TABLE a (id INT);' });
      const results = await Promise.all([
        migrate(connection, migrations),
        migrate(other, migrations),
      ]);
      expect(results.flat().map((m) => m.version)).toEqual([1]);
    } finally {
      await other.end();
    }
  });

  test('releases the lock after a failure', async () => {
    const broken = await migrationsFrom({ '0001_a': 'SELECT * FROM missing_table;' });
    await expect(migrate(connection, broken)).rejects.toThrow();
    const [rows] = await connection.query<RowDataPacket[]>('SELECT IS_FREE_LOCK(?) AS free', [
      MIGRATION_LOCK,
    ]);
    expect(rows[0]?.['free']).toBe(1);
  });
});

describe('migrationStatus', () => {
  test('changes nothing on an empty database', async () => {
    const migrations = await migrationsFrom({ '0001_a': 'CREATE TABLE a (id INT);' });
    const status = await migrationStatus(connection, migrations);
    expect(status.applied).toEqual([]);
    expect(status.pending.map((m) => m.version)).toEqual([1]);
    expect(await tables()).toEqual([]);
  });
});

describe('the shipped migrations', () => {
  test('each down script reverses its up script, and each up can be re-run', async () => {
    for (const migration of await loadMigrations(MIGRATIONS_DIR)) {
      const before = await schema();
      await migrate(connection, [migration]);
      const after = await schema();

      await connection.query('DELETE FROM schema_migrations');
      await migrate(connection, [migration]);
      expect(await schema()).toEqual(after);

      for (const statement of migration.down) await connection.query(statement);
      expect(await schema()).toEqual(before);

      await connection.query('DELETE FROM schema_migrations');
      await migrate(connection, [migration]);
    }
  });
});
