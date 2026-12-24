import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { lockedUntil } from './lockout.ts';

export interface Attempter {
  email: string;
  ipPrefix: string;
}

export type AttemptResult = 'ok' | 'wrong' | 'locked';

/**
 * Runs a password or recovery code check, unless this email or network has failed too often.
 * The attempt is stored as a failure first and removed if it succeeds, so sending many guesses
 * at once does not get more of them through.
 */
export async function limitAttempts(
  pool: Pool,
  { email, ipPrefix }: Attempter,
  check: () => Promise<boolean>,
): Promise<AttemptResult> {
  const [inserted] = await pool.execute<ResultSetHeader>(
    `INSERT INTO login_attempts (email, ip_prefix, succeeded, created_at)
     VALUES (?, ?, FALSE, UTC_TIMESTAMP(3))`,
    [email, ipPrefix],
  );
  const id = inserted.insertId;
  const forget = () => pool.execute('DELETE FROM login_attempts WHERE id = ?', [id]);

  const locks = [
    lockedUntil(await earlierFailures(pool, 'email', email, id)),
    lockedUntil(await earlierFailures(pool, 'ip_prefix', ipPrefix, id)),
  ];
  if (locks.some((until) => until !== null && until > new Date())) {
    await forget();
    return 'locked';
  }
  if (!(await check())) return 'wrong';
  await forget();
  return 'ok';
}

/** Failures in the last day, since the last complete sign-in. */
async function earlierFailures(
  pool: Pool,
  column: 'email' | 'ip_prefix',
  value: string,
  beforeId: number,
): Promise<Date[]> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT created_at FROM login_attempts
      WHERE ${column} = ? AND succeeded = FALSE AND id < ?
        AND created_at > UTC_TIMESTAMP(3) - INTERVAL 1 DAY
        AND id > COALESCE(
          (SELECT MAX(id) FROM login_attempts WHERE ${column} = ? AND succeeded = TRUE), 0)
      ORDER BY id`,
    [value, beforeId, value],
  );
  return rows.map((row) => row['created_at'] as Date);
}

/** Call only once both factors are done; a password alone must not clear the failures. */
export async function recordSignIn(pool: Pool, { email, ipPrefix }: Attempter): Promise<void> {
  await pool.execute(
    `INSERT INTO login_attempts (email, ip_prefix, succeeded, created_at)
     VALUES (?, ?, TRUE, UTC_TIMESTAMP(3))`,
    [email, ipPrefix],
  );
  await pool.execute(
    'DELETE FROM login_attempts WHERE created_at < UTC_TIMESTAMP(3) - INTERVAL 90 DAY',
  );
}
