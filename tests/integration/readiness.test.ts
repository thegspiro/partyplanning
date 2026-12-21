import mysql, { type Pool } from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { databaseReadiness } from '../../src/readiness.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

let database: TestDatabase;
let pool: Pool;

beforeEach(async () => {
  database = await createTestDatabase();
  pool = createPool(database.config);
});

afterEach(async () => {
  await pool.end();
  await database.drop();
});

describe('databaseReadiness', () => {
  test('goes from pending to ready once migrations are applied', async () => {
    const migrations = await loadMigrations(MIGRATIONS_DIR);
    const check = databaseReadiness(pool, migrations, () => undefined);
    expect(await check()).toEqual({ ready: false, reason: 'migrations_pending' });

    const connection = await mysql.createConnection(connectionOptions(database.config));
    await migrate(connection, migrations);
    await connection.end();
    expect(await check()).toEqual({ ready: true });
  });

  test('stays ready when the schema is newer than the release, so rollback works', async () => {
    const migrations = await loadMigrations(MIGRATIONS_DIR);
    const connection = await mysql.createConnection(connectionOptions(database.config));
    await migrate(connection, migrations);
    await connection.end();
    const check = databaseReadiness(pool, [], () => undefined);
    expect(await check()).toEqual({ ready: true });
  });

  test('reports an unreachable database and passes the error to the logger', async () => {
    const unreachable = createPool({ ...database.config, port: 1 });
    const errors: unknown[] = [];
    const check = databaseReadiness(unreachable, [], (error) => errors.push(error));
    expect(await check()).toEqual({ ready: false, reason: 'database_unavailable' });
    expect(errors).toHaveLength(1);
    await unreachable.end();
  });
});
