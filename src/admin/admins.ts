import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { isDuplicateKey } from '../db/duplicate-key.ts';
import { hashToken, randomToken } from '../security/tokens.ts';

export const SETUP_LINK_HOURS = 72;

export interface AdminSummary {
  id: number;
  email: string;
  displayName: string;
  status: 'active' | 'waiting' | 'disabled';
  /** Matches what issueSetupToken accepts: no password yet, and not disabled. */
  canGetSetupLink: boolean;
  passkeys: number;
}

export class EmailInUseError extends Error {
  override name = 'EmailInUseError';
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Without a password hash the admin cannot sign in until they use a setup link. */
export async function createAdmin(
  connection: Connection,
  admin: { email: string; displayName: string; passwordHash: string | null },
): Promise<number> {
  try {
    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO admins (email, display_name, password_hash, created_at, updated_at)
       VALUES (?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [normalizeEmail(admin.email), admin.displayName, admin.passwordHash],
    );
    return result.insertId;
  } catch (error) {
    if (isDuplicateKey(error))
      throw new EmailInUseError('There is already an admin with this email.');
    throw error;
  }
}

export async function findCredentials(pool: Pool, email: string) {
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT id, password_hash, must_enroll_passkey FROM admins WHERE email = ? AND disabled_at IS NULL',
    [normalizeEmail(email)],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row['id'] as number,
    passwordHash: row['password_hash'] as string | null,
    mustEnrollPasskey: row['must_enroll_passkey'] === 1,
  };
}

/**
 * Locks these admins until the transaction ends and returns the ones that are enabled. Changes
 * that depend on, or end, an admin's access take this lock first, so that they happen in turn.
 */
export async function lockEnabledAdmins(
  connection: Connection,
  ids: readonly number[],
): Promise<{ id: number; passwordHash: string | null }[]> {
  // query, because a prepared statement cannot take a list.
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT id, password_hash, disabled_at FROM admins WHERE id IN (?) ORDER BY id FOR UPDATE',
    [ids],
  );
  return rows
    .filter((row) => row['disabled_at'] === null)
    .map((row) => ({
      id: row['id'] as number,
      passwordHash: row['password_hash'] as string | null,
    }));
}

export async function listAdmins(pool: Pool): Promise<AdminSummary[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT a.id, a.email, a.display_name, a.disabled_at IS NOT NULL AS disabled,
            a.password_hash IS NULL OR a.must_enroll_passkey AS waiting,
            a.password_hash IS NULL AND a.disabled_at IS NULL AS can_get_setup_link,
            (SELECT COUNT(*) FROM admin_passkeys p WHERE p.admin_id = a.id) AS passkeys
       FROM admins a ORDER BY a.display_name, a.id`,
  );
  return rows.map((row) => ({
    id: row['id'] as number,
    email: row['email'] as string,
    displayName: row['display_name'] as string,
    status: row['disabled'] === 1 ? 'disabled' : row['waiting'] === 1 ? 'waiting' : 'active',
    canGetSetupLink: row['can_get_setup_link'] === 1,
    passkeys: row['passkeys'] as number,
  }));
}

/**
 * Makes a one-time setup link and voids the earlier one. Returns null for an admin who already
 * has a password, because the link would let whoever holds it replace that password.
 */
export async function issueSetupToken(
  connection: Connection,
  adminId: number,
): Promise<string | null> {
  const token = randomToken();
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE admins SET setup_token_hash = ?, updated_at = UTC_TIMESTAMP(3),
            setup_expires_at = UTC_TIMESTAMP(3) + INTERVAL ? HOUR
      WHERE id = ? AND password_hash IS NULL AND disabled_at IS NULL`,
    [hashToken(token), SETUP_LINK_HOURS, adminId],
  );
  return result.affectedRows === 1 ? token : null;
}

export async function findAdminBySetupToken(connection: Connection | Pool, token: string) {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, email, display_name FROM admins
      WHERE setup_token_hash = ? AND setup_expires_at > UTC_TIMESTAMP(3) AND disabled_at IS NULL`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row['id'] as number,
    email: row['email'] as string,
    displayName: row['display_name'] as string,
  };
}

/** Sets the first password and uses up the link. False if the link was used in the meantime. */
export async function completeSetup(
  connection: Connection,
  token: string,
  passwordHash: string,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE admins SET password_hash = ?, setup_token_hash = NULL, setup_expires_at = NULL,
            updated_at = UTC_TIMESTAMP(3)
      WHERE setup_token_hash = ? AND setup_expires_at > UTC_TIMESTAMP(3)
        AND disabled_at IS NULL`,
    [passwordHash, hashToken(token)],
  );
  return result.affectedRows === 1;
}

/** Also voids links that could replace the new password. */
export async function setPassword(
  connection: Connection,
  adminId: number,
  passwordHash: string,
): Promise<void> {
  await connection.execute(
    `UPDATE admins SET password_hash = ?, setup_token_hash = NULL, setup_expires_at = NULL,
            updated_at = UTC_TIMESTAMP(3)
      WHERE id = ?`,
    [passwordHash, adminId],
  );
  await connection.execute('DELETE FROM admin_password_resets WHERE admin_id = ?', [adminId]);
}

/** Returns whether anything changed. */
export async function setDisabled(
  connection: Connection,
  adminId: number,
  disabled: boolean,
): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    disabled
      ? `UPDATE admins SET disabled_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
          WHERE id = ? AND disabled_at IS NULL`
      : `UPDATE admins SET disabled_at = NULL, updated_at = UTC_TIMESTAMP(3)
          WHERE id = ? AND disabled_at IS NOT NULL`,
    [adminId],
  );
  return result.affectedRows === 1;
}
