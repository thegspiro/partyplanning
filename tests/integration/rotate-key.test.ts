import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { rotateEncryptionKey, SEALED_COLUMNS } from '../../src/crypto/rotate-key.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const OLD = Buffer.alloc(32, 1);
const NEW = Buffer.alloc(32, 2);
const LOST = Buffer.alloc(32, 3);

let database: TestDatabase;
let connection: Connection;

beforeEach(async () => {
  database = await createTestDatabase();
  connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  // Only the sealed columns matter here, not whom the rows belong to.
  await connection.query("SET SESSION foreign_key_checks = 0, SESSION sql_mode = ''");
});

afterEach(async () => {
  await connection.end();
  await database.drop();
});

async function addInvites(count: number, key: Buffer): Promise<void> {
  const box = createSecretBox(key);
  await connection.query('INSERT INTO invites (party_id, token_hash, token_enc) VALUES ?', [
    Array.from({ length: count }, (_, index) => [
      1,
      Buffer.from(`${key[0]}-${index}`.padEnd(32)),
      box.seal(`token ${index}`, 'invite-token'),
    ]),
  ]);
}

/** What a column says when it is read with a key, by id. Null where that key does not fit. */
async function read(
  key: Buffer,
  table = 'invites',
  column = 'token_enc',
  context = 'invite-token',
) {
  const box = createSecretBox(key);
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT ?? AS sealed FROM ?? WHERE ?? IS NOT NULL ORDER BY id',
    [column, table, column],
  );
  return rows.map((row) => {
    try {
      return box.open(row['sealed'] as Buffer, context);
    } catch {
      return null;
    }
  });
}

test('knows every encrypted column', async () => {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME LIKE '%\\_enc' ORDER BY name`,
  );
  expect(rows.map((row) => row['name'] as string)).toEqual(
    SEALED_COLUMNS.map(({ table, column }) => `${table}.${column}`).sort(),
  );
});

test('seals everything with the new key, and can run again', async () => {
  // More than one batch.
  await addInvites(501, OLD);
  const box = createSecretBox(OLD);
  await connection.query('INSERT INTO parties (slug, memtly_gallery_key_enc) VALUES ?', [
    [
      ['a', box.seal('gallery', 'memtly-key')],
      ['b', null],
    ],
  ]);
  await connection.query('INSERT INTO email_messages (open_token_hash, body_enc) VALUES ?', [
    [
      [Buffer.alloc(32, 1), box.seal('Hello', 'email-body')],
      [Buffer.alloc(32, 2), null],
    ],
  ]);
  const before = await read(OLD);
  expect(await rotateEncryptionKey(connection, OLD, NEW)).toContain(
    '503 changed, 0 had it already',
  );
  expect(await read(NEW)).toEqual(before);
  expect(new Set(await read(OLD))).toEqual(new Set([null]));
  expect(await read(NEW, 'parties', 'memtly_gallery_key_enc', 'memtly-key')).toEqual(['gallery']);
  expect(await read(NEW, 'email_messages', 'body_enc', 'email-body')).toEqual(['Hello']);

  expect(await rotateEncryptionKey(connection, OLD, NEW)).toContain(
    '0 changed, 503 had it already',
  );
  expect(await read(NEW)).toEqual(before);
});

test('leaves what an earlier lost key sealed, and says so', async () => {
  await addInvites(1, LOST);
  await addInvites(2, OLD);
  expect(await rotateEncryptionKey(connection, OLD, NEW)).toContain('1 could not be read');
  expect(await read(NEW)).toEqual([null, 'token 0', 'token 1']);
  expect(await read(LOST)).toEqual(['token 0', null, null]);
});

test('changes nothing with a wrong or the same key, or while the app runs', async () => {
  await addInvites(2, OLD);
  await expect(rotateEncryptionKey(connection, LOST, NEW)).rejects.toThrow(
    'does not open anything',
  );
  await expect(rotateEncryptionKey(connection, OLD, OLD)).rejects.toThrow('the same');
  const app = await mysql.createConnection(connectionOptions(database.config));
  await expect(rotateEncryptionKey(connection, OLD, NEW)).rejects.toThrow('still running');
  await app.end();
  expect(await read(OLD)).toEqual(['token 0', 'token 1']);
});
