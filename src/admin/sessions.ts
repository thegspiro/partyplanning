import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { hashToken, randomToken } from '../security/tokens.ts';
import type { AdminIdentity } from './auth.ts';

export type SessionStage = 'password_ok' | 'full';

export interface Session {
  id: string;
  stage: SessionStage;
  csrfSecret: string;
  admin: AdminIdentity;
  mustEnrollPasskey: boolean;
}

/** How long a session can last, in seconds. */
export const SESSION_SECONDS: Record<SessionStage, number> = {
  password_ok: 10 * 60,
  full: 30 * 24 * 60 * 60,
};
const IDLE_HOURS = 12;
const CHALLENGE_MINUTES = 5;

export interface NewSession {
  adminId: number;
  stage: SessionStage;
  ipPrefix: string;
  userAgent: string;
}

/** Returns the token for the cookie. Only its hash is stored. */
export async function createSession(connection: Connection | Pool, session: NewSession) {
  const token = randomToken();
  await connection.execute(
    `INSERT INTO admin_sessions
       (id, admin_id, stage, csrf_secret, created_at, last_seen_at, expires_at, ip_prefix, user_agent)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3),
             UTC_TIMESTAMP(3) + INTERVAL ? SECOND, ?, ?)`,
    [
      hashToken(token),
      session.adminId,
      session.stage,
      randomToken(),
      SESSION_SECONDS[session.stage],
      session.ipPrefix,
      session.userAgent.slice(0, 255),
    ],
  );
  await connection.execute('DELETE FROM admin_sessions WHERE expires_at < UTC_TIMESTAMP(3)');
  return token;
}

export async function findSession(pool: Pool, token: string): Promise<Session | null> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT s.id, s.stage, s.csrf_secret, s.last_seen_at < UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE AS stale,
            a.id AS admin_id, a.email, a.display_name, a.must_enroll_passkey
       FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
      WHERE s.id = ? AND a.disabled_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3)
        AND s.last_seen_at > UTC_TIMESTAMP(3) - INTERVAL ? HOUR`,
    [hashToken(token), IDLE_HOURS],
  );
  const row = rows[0];
  if (!row) return null;
  const id = row['id'] as string;
  if (row['stale'] === 1) {
    await pool.execute('UPDATE admin_sessions SET last_seen_at = UTC_TIMESTAMP(3) WHERE id = ?', [
      id,
    ]);
  }
  return {
    id,
    stage: row['stage'] as SessionStage,
    csrfSecret: row['csrf_secret'] as string,
    admin: {
      id: row['admin_id'] as number,
      email: row['email'] as string,
      displayName: row['display_name'] as string,
    },
    mustEnrollPasskey: row['must_enroll_passkey'] === 1,
  };
}

/** Returns false if the session was gone already. */
export async function deleteSession(connection: Connection | Pool, id: string): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    'DELETE FROM admin_sessions WHERE id = ?',
    [id],
  );
  return result.affectedRows === 1;
}

/** Signs the admin out everywhere, except in the session to keep, if there is one. */
export async function deleteSessionsOf(
  connection: Connection | Pool,
  adminId: number,
  keepId = '',
): Promise<void> {
  await connection.execute('DELETE FROM admin_sessions WHERE admin_id = ? AND id <> ?', [
    adminId,
    keepId,
  ]);
}

export async function saveChallenge(pool: Pool, id: string, challenge: string): Promise<void> {
  await pool.execute(
    `UPDATE admin_sessions SET webauthn_challenge = ?,
            webauthn_challenge_expires_at = UTC_TIMESTAMP(3) + INTERVAL ? MINUTE
      WHERE id = ?`,
    [challenge, CHALLENGE_MINUTES, id],
  );
}

/** Returns the challenge once. Asking again gives null, so a passkey answer cannot be replayed. */
export async function takeChallenge(pool: Pool, id: string): Promise<string | null> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT webauthn_challenge AS challenge FROM admin_sessions
      WHERE id = ? AND webauthn_challenge_expires_at > UTC_TIMESTAMP(3)`,
    [id],
  );
  const challenge = (rows[0]?.['challenge'] ?? null) as string | null;
  if (challenge === null) return null;
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE admin_sessions SET webauthn_challenge = NULL, webauthn_challenge_expires_at = NULL
      WHERE id = ? AND webauthn_challenge = ?`,
    [id, challenge],
  );
  return result.affectedRows === 1 ? challenge : null;
}
