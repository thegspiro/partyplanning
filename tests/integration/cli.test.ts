import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { connectionOptions } from '../../src/db/connection.ts';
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
  return cliWithInput('', ...args);
}

function cliWithInput(input: string, ...args: string[]) {
  const { config } = database;
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    input,
    env: {
      DB_HOST: config.host,
      DB_PORT: String(config.port),
      DB_NAME: config.name,
      DB_USER: config.user,
      DB_PASSWORD: config.password,
      APP_BASE_URL: 'https://party.example.com',
      APP_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'),
      APP_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64'),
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

describe('cli create-admin', () => {
  const answers = 'Owner@Example.com\nThe Owner\nlong enough password\nlong enough password\n';

  test('creates an admin who still has to add a passkey', async () => {
    cli('migrate');
    const run = cliWithInput(answers, 'create-admin');
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('long enough password');
    expect(await admins()).toEqual([
      { email: 'owner@example.com', display_name: 'The Owner', must_enroll_passkey: 1 },
    ]);
    expect(cliWithInput(answers, 'create-admin').status).toBe(1);
  });

  test.each([
    ['a bad email', 'nope\nThe Owner\nlong enough password\nlong enough password\n'],
    ['a short password', 'a@example.com\nThe Owner\nshort\nshort\n'],
    ['different passwords', 'a@example.com\nThe Owner\nlong enough password\nother password!\n'],
    ['missing answers', 'a@example.com\n'],
  ])('refuses %s', async (_name, input) => {
    cli('migrate');
    expect(cliWithInput(input, 'create-admin').status).toBe(1);
    expect(await admins()).toEqual([]);
  });
});

describe('cli reset-passkeys', () => {
  test('removes passkeys, recovery codes and sessions so the admin enrols again', async () => {
    cli('migrate');
    cliWithInput('a@example.com\nA\nlong enough password\nlong enough password\n', 'create-admin');
    await query('UPDATE admins SET must_enroll_passkey = FALSE');
    await query(`INSERT INTO admin_passkeys
      (admin_id, credential_id, public_key, sign_count, transports, nickname, created_at)
      SELECT id, 'x', 'x', 0, '[]', 'Phone', NOW() FROM admins`);
    await query(`INSERT INTO admin_recovery_codes (admin_id, batch_id, code_hash, created_at)
      SELECT id, 'x', 'x', NOW() FROM admins`);
    await query(`INSERT INTO admin_sessions
      (id, admin_id, stage, csrf_secret, created_at, last_seen_at, expires_at, ip_prefix, user_agent)
      SELECT 'x', id, 'full', 'x', NOW(), NOW(), NOW(), 'x', 'x' FROM admins`);

    expect(cli('reset-passkeys', '--email', 'A@example.com').status).toBe(0);
    for (const table of ['admin_passkeys', 'admin_recovery_codes', 'admin_sessions']) {
      expect(await query(`SELECT * FROM ${table}`)).toEqual([]);
    }
    expect(await admins()).toMatchObject([{ must_enroll_passkey: 1 }]);
    expect(await query('SELECT action FROM audit_log')).toContainEqual({
      action: 'passkey.reset',
    });
  });

  test('fails for an unknown email and without one', () => {
    cli('migrate');
    expect(cli('reset-passkeys', '--email', 'nobody@example.com').status).toBe(1);
    expect(cli('reset-passkeys').status).toBe(2);
  });
});

describe('cli report-failure', () => {
  test('says so when email is not set up, and wants to know what failed', () => {
    const run = cliWithInput('ERROR: disk full\n', 'report-failure', 'backup');
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('email is not set up, so nobody was told\n');
    expect(cli('report-failure').status).toBe(2);
    expect(cli('report-failure', 'party').status).toBe(2);
  });
});

async function query(sql: string) {
  const connection = await mysql.createConnection(connectionOptions(database.config));
  try {
    const [rows] = await connection.query(sql);
    return rows;
  } finally {
    await connection.end();
  }
}

function admins() {
  return query('SELECT email, display_name, must_enroll_passkey FROM admins');
}
