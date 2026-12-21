import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadMigrations } from '../../src/db/migration-files.ts';

function directory(files: Record<string, string>): string {
  const path = mkdtempSync(join(tmpdir(), 'party-migrations-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(path, name), content);
  return path;
}

describe('loadMigrations', () => {
  test('returns migrations in version order with a SHA-256 checksum', async () => {
    const migrations = await loadMigrations(
      directory({
        '0010_later.up.sql': 'SELECT 2;',
        '0010_later.down.sql': 'SELECT 2;',
        '0002_first_one.up.sql': 'SELECT 1;',
        '0002_first_one.down.sql': 'SELECT 1;',
        'README.md': 'ignored',
      }),
    );
    expect(migrations.map((m) => [m.version, m.name])).toEqual([
      [2, 'first_one'],
      [10, 'later'],
    ]);
    // printf 'SELECT 1;' | sha256sum
    expect(migrations[0]?.checksum).toBe(
      '17db4fd369edb9244b9f91d9aeed145c3d04ad8ba6e95d06247f07a63527d11a',
    );
  });

  test('rejects an up script with no down script', async () => {
    await expect(loadMigrations(directory({ '0001_a.up.sql': 'SELECT 1;' }))).rejects.toThrow(
      /0001_a\.down\.sql/,
    );
  });

  test('rejects a down script with no up script', async () => {
    await expect(loadMigrations(directory({ '0001_a.down.sql': 'SELECT 1;' }))).rejects.toThrow(
      /0001_a\.up\.sql/,
    );
  });

  test('rejects two migrations with the same version', async () => {
    const files = {
      '0001_a.up.sql': 'SELECT 1;',
      '0001_a.down.sql': 'SELECT 1;',
      '0001_b.up.sql': 'SELECT 1;',
      '0001_b.down.sql': 'SELECT 1;',
    };
    await expect(loadMigrations(directory(files))).rejects.toThrow(/version 0001/);
  });

  test('rejects a misnamed SQL file instead of skipping it', async () => {
    await expect(loadMigrations(directory({ '1-oops.sql': 'SELECT 1;' }))).rejects.toThrow(
      /1-oops\.sql/,
    );
  });

  test('rejects an invalid statement before anything runs', async () => {
    const files = { '0001_a.up.sql': "SELECT 'open", '0001_a.down.sql': 'SELECT 1;' };
    await expect(loadMigrations(directory(files))).rejects.toThrow(
      /0001_a\.up\.sql.*unterminated/i,
    );
  });
});
