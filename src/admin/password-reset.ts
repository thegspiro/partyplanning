import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { inTransaction } from '../db/transaction.ts';
import { hashToken, randomToken } from '../security/tokens.ts';
import { lockEnabledAdmins, normalizeEmail, setPassword } from './admins.ts';
import { recordAudit } from './audit.ts';
import { deleteSessionsOf } from './sessions.ts';

export const RESET_LINK_MINUTES = 60;
/** Unused links per admin at any time, so nobody can flood an admin's mailbox. */
const MAX_OPEN_LINKS = 3;

/** Sends email to admins. */
export interface AdminEmail {
  /** False when the server has no email settings. */
  enabled: boolean;
  /** Queues on the caller's connection, so nothing is sent unless its transaction commits. */
  queueToAdmin: (
    connection: Connection,
    message: { adminId: number; subject: string; bodyMd: string; expiresAt: Date },
  ) => Promise<unknown>;
}

export type ResetRequestResult = 'queued' | 'not_eligible' | 'too_many';

/**
 * Emails a reset link. An admin without a passkey gets none: their next sign-in sets one up, so
 * whoever can read their email would get in with the link alone.
 */
export async function requestPasswordReset(
  pool: Pool,
  { baseUrl, adminEmail }: { baseUrl: URL; adminEmail: AdminEmail },
  email: string,
): Promise<ResetRequestResult> {
  return inTransaction(pool, async (connection) => {
    // The lock makes requests at the same moment count each other's links.
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM admins
        WHERE email = ? AND disabled_at IS NULL AND password_hash IS NOT NULL
          AND must_enroll_passkey = FALSE
          FOR UPDATE`,
      [normalizeEmail(email)],
    );
    const adminId = rows[0]?.['id'] as number | undefined;
    if (adminId === undefined) return 'not_eligible';

    await connection.execute(
      'DELETE FROM admin_password_resets WHERE admin_id = ? AND expires_at <= UTC_TIMESTAMP(3)',
      [adminId],
    );
    const [open] = await connection.execute<RowDataPacket[]>(
      'SELECT id FROM admin_password_resets WHERE admin_id = ?',
      [adminId],
    );
    if (open.length >= MAX_OPEN_LINKS) return 'too_many';

    const token = randomToken();
    await connection.execute<ResultSetHeader>(
      `INSERT INTO admin_password_resets (admin_id, token_hash, expires_at)
       VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL ? MINUTE)`,
      [adminId, hashToken(token), RESET_LINK_MINUTES],
    );
    await adminEmail.queueToAdmin(connection, {
      adminId,
      subject: 'Reset your party admin password',
      bodyMd: resetEmailBody(new URL(`/admin/reset/${token}`, baseUrl)),
      // An email that is held up is not sent once its link has stopped working.
      expiresAt: new Date(Date.now() + RESET_LINK_MINUTES * 60_000),
    });
    return 'queued';
  });
}

function resetEmailBody(link: URL): string {
  return `Someone asked to reset your admin password on ${link.host}. If it was you, choose a new one here:

<${link.href}>

The link works once, for ${RESET_LINK_MINUTES} minutes. You also need your passkey or a recovery code to sign in.

If it was not you, ignore this email. Your password has not changed.`;
}

/** The admin a reset link is for, or null if the link cannot be used (any more). */
export async function findAdminByResetToken(
  database: Connection | Pool,
  token: string,
): Promise<{ id: number; email: string } | null> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT a.id, a.email FROM admin_password_resets r JOIN admins a ON a.id = r.admin_id
      WHERE r.token_hash = ? AND r.expires_at > UTC_TIMESTAMP(3)
        AND a.disabled_at IS NULL AND a.must_enroll_passkey = FALSE`,
    [hashToken(token)],
  );
  const row = rows[0];
  return row ? { id: row['id'] as number, email: row['email'] as string } : null;
}

/**
 * Sets the new password, voids every reset link and signs the admin out everywhere. Returns false
 * if the link stopped working in the meantime. The second sign-in step stays as it was.
 */
export async function completePasswordReset(
  connection: Connection,
  adminId: number,
  token: string,
  passwordHash: string,
): Promise<boolean> {
  await lockEnabledAdmins(connection, [adminId]);
  // The delete reads the newest data, so of two submissions at once only one finds the link.
  const [used] = await connection.execute<ResultSetHeader>(
    `DELETE r FROM admin_password_resets r JOIN admins a ON a.id = r.admin_id
      WHERE r.admin_id = ? AND r.token_hash = ? AND r.expires_at > UTC_TIMESTAMP(3)
        AND a.disabled_at IS NULL AND a.must_enroll_passkey = FALSE`,
    [adminId, hashToken(token)],
  );
  if (used.affectedRows !== 1) return false;
  await setPassword(connection, adminId, passwordHash);
  await deleteSessionsOf(connection, adminId);
  await recordAudit(connection, {
    adminId,
    action: 'password.reset',
    entityType: 'admin',
    entityId: adminId,
    details: { via: 'email' },
  });
  return true;
}
