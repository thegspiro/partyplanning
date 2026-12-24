import { randomInt, randomUUID } from 'node:crypto';
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { hashPassword, verifyPassword } from './passwords.ts';

const CODE_COUNT = 10;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Ten codes of 60 random bits each, such as k3fa-9xyz-abcd. */
export function generateRecoveryCodes(): string[] {
  return Array.from({ length: CODE_COUNT }, () => {
    const characters = Array.from({ length: 12 }, () => ALPHABET.charAt(randomInt(32))).join('');
    return format(characters);
  });
}

function format(characters: string): string {
  return `${characters.slice(0, 4)}-${characters.slice(4, 8)}-${characters.slice(8)}`;
}

/** Accepts any case, spacing and dashes. Returns null when it cannot be a code. */
export function normalizeRecoveryCode(input: string): string | null {
  const characters = input.toLowerCase().replace(/[\s-]/g, '');
  return /^[a-z2-7]{12}$/.test(characters) ? format(characters) : null;
}

/** Hashing is slow on purpose, so do it before opening a transaction. */
export async function hashRecoveryCodes(codes: readonly string[]): Promise<string[]> {
  const hashes: string[] = [];
  for (const code of codes) hashes.push(await hashPassword(code));
  return hashes;
}

/** Voids the unused codes and stores a new batch. */
export async function replaceRecoveryCodes(
  connection: Connection,
  adminId: number,
  hashes: readonly string[],
): Promise<void> {
  await connection.execute(
    'DELETE FROM admin_recovery_codes WHERE admin_id = ? AND used_at IS NULL',
    [adminId],
  );
  const batch = randomUUID();
  for (const hash of hashes) {
    await connection.execute(
      `INSERT INTO admin_recovery_codes (admin_id, batch_id, code_hash, created_at)
       VALUES (?, ?, ?, UTC_TIMESTAMP(3))`,
      [adminId, batch, hash],
    );
  }
}

export async function countUnusedRecoveryCodes(pool: Pool, adminId: number): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT COUNT(*) AS total FROM admin_recovery_codes WHERE admin_id = ? AND used_at IS NULL',
    [adminId],
  );
  return rows[0]?.['total'] as number;
}

/** Returns the id of the unused code that matches, without using it up. */
export async function findRecoveryCode(
  pool: Pool,
  adminId: number,
  input: string,
): Promise<number | null> {
  const code = normalizeRecoveryCode(input);
  if (code === null) return null;
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT id, code_hash FROM admin_recovery_codes WHERE admin_id = ? AND used_at IS NULL',
    [adminId],
  );
  for (const row of rows) {
    if (await verifyPassword(row['code_hash'] as string, code)) return row['id'] as number;
  }
  return null;
}

/** Uses up a code. Of two requests with the same code, only one gets true. */
export async function redeemRecoveryCode(connection: Connection, id: number): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE admin_recovery_codes SET used_at = UTC_TIMESTAMP(3)
      WHERE id = ? AND used_at IS NULL`,
    [id],
  );
  return result.affectedRows === 1;
}
