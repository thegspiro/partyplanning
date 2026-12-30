import type { Connection, RowDataPacket } from 'mysql2/promise';
import { BODY_CONTEXT } from '../email/outbox.ts';
import { TOKEN_CONTEXT } from '../invites/token.ts';
import { GALLERY_KEY_CONTEXT } from '../photos/galleries.ts';
import { createSecretBox, type SecretBox } from './secret-box.ts';

/** Every column that holds sealed bytes, and what they are sealed as. */
export const SEALED_COLUMNS = [
  { table: 'invites', column: 'token_enc', context: TOKEN_CONTEXT },
  { table: 'parties', column: 'memtly_gallery_key_enc', context: GALLERY_KEY_CONTEXT },
  { table: 'email_messages', column: 'body_enc', context: BODY_CONTEXT },
] as const;

const BATCH = 500;

/**
 * Seals everything in the database with a new key, or changes nothing at all. Running it again
 * with the same keys is safe. Returns what to tell the person who ran it.
 */
export async function rotateEncryptionKey(
  connection: Connection,
  oldKey: Buffer,
  newKey: Buffer,
): Promise<string> {
  if (oldKey.equals(newKey)) throw new Error('The new key is the same as the current one.');
  if (await appIsConnected(connection)) {
    throw new Error(
      'The app is still running and could save something with the old key. Stop it first.',
    );
  }
  const [before, after] = [createSecretBox(oldKey), createSecretBox(newKey)];
  const counts = { changed: 0, done: 0, unreadable: 0 };
  await connection.beginTransaction();
  try {
    for (const { table, column, context } of SEALED_COLUMNS) {
      for (let last = 0; ;) {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT id, ${column} AS sealed FROM ${table}
            WHERE id > ? AND ${column} IS NOT NULL ORDER BY id LIMIT ${BATCH} FOR UPDATE`,
          [last],
        );
        for (const row of rows) {
          const { id, sealed } = row as unknown as { id: number; sealed: Buffer };
          last = id;
          const text = openWith(before, sealed, context);
          if (text !== null) {
            await connection.execute(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, [
              after.seal(text, context),
              id,
            ]);
            counts.changed += 1;
          } else if (openWith(after, sealed, context) !== null) counts.done += 1;
          else counts.unreadable += 1;
        }
        if (rows.length < BATCH) break;
      }
    }
    const { changed, done, unreadable } = counts;
    // Some may be left from a key that was lost before, but all of them means this key is wrong.
    if (unreadable > 0 && changed === 0 && done === 0) {
      throw new Error(
        'The current key does not open anything in the database. Nothing was changed.',
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  return summary(counts);
}

function summary({ changed, done, unreadable }: Record<'changed' | 'done' | 'unreadable', number>) {
  return [
    `Everything is encrypted with the new key (${changed} changed, ${done} had it already).`,
    ...(unreadable > 0
      ? [`${unreadable} could not be read with either key and stay as they were.`]
      : []),
    'Now put the new key in place of the old one and start the app.',
  ].join('\n');
}

function openWith(box: SecretBox, sealed: Buffer, context: string): string | null {
  try {
    return box.open(sealed, context);
  } catch {
    return null;
  }
}

/** The app keeps connections open, which the same database user can see. */
async function appIsConnected(connection: Connection): Promise<boolean> {
  const [rows] = await connection.query<RowDataPacket[]>('SHOW PROCESSLIST');
  const own = rows.find((row) => row['Id'] === connection.threadId);
  return rows.some(
    (row) => row !== own && row['db'] === own?.['db'] && row['User'] === own?.['User'],
  );
}
