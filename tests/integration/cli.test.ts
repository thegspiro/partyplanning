import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createTestDatabase, type TestDatabase } from './database.ts';

const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
let database: TestDatabase;

beforeEach(async () => {
  database = await createTestDatabase();
});

afterEach(async () => {
  await database.drop();
});

function cli(...args: string[]) {
  const { config } = database;
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: {
      DB_HOST: config.host,
      DB_PORT: String(config.port),
      DB_NAME: config.name,
      DB_USER: config.user,
      DB_PASSWORD: config.password,
    },
  });
}

describe('cli migrate', () => {
  test('--dry-run and --status list pending work without applying it', () => {
    expect(cli('migrate', '--dry-run').stdout).toContain('would apply 0001_create_app_settings');
    const status = cli('migrate', '--status');
    expect(status.status).toBe(0);
    expect(status.stdout).toContain('pending 0001_create_app_settings');
  });

  test('applies migrations and then reports them as applied', () => {
    const run = cli('migrate');
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(cli('migrate', '--status').stdout).toContain('applied 0001_create_app_settings');
    expect(cli('migrate').stdout).toContain('up to date');
  });

  test('exits 2 on unknown commands and flags', () => {
    expect(cli('explode').status).toBe(2);
    expect(cli('migrate', '--force').status).toBe(2);
    expect(cli('migrate', '--status', '--dry-run').status).toBe(2);
  });

  test('exits 1 without leaking the password when the database rejects it', () => {
    database.config.password = 'wrong-password';
    const run = cli('migrate');
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain('wrong-password');
  });
});
