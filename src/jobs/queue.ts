import { randomUUID } from 'node:crypto';
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { inTransaction } from '../db/transaction.ts';

export interface NewJob {
  type: string;
  payload: Record<string, unknown>;
  maxAttempts: number;
}

export interface ClaimedJob {
  id: number;
  type: string;
  payload: unknown;
  /** This attempt included, so 1 the first time. */
  attempts: number;
  maxAttempts: number;
}

/** Longer than any handler takes. When it runs out, the job's process is taken for dead. */
const LOCK_MINUTES = 5;
/** Wait after the first failed attempt, the second and so on. The last one repeats. */
const RETRY_SECONDS = [60, 5 * 60, 30 * 60, 2 * 60 * 60];
const MAX_ERROR_LENGTH = 1000;

/** On the caller's connection, so the job exists only if the caller's transaction commits. */
export async function enqueueJob(
  database: Pool | Connection,
  { type, payload, maxAttempts }: NewJob,
): Promise<void> {
  await database.execute(
    `INSERT INTO jobs (type, payload, run_at, max_attempts)
     VALUES (?, ?, UTC_TIMESTAMP(3), ?)`,
    [type, JSON.stringify(payload), maxAttempts],
  );
}

/** Stops further attempts. An attempt that is already running still finishes. */
export async function cancelJobs(
  database: Pool | Connection,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await database.execute(
    `UPDATE jobs SET done_at = UTC_TIMESTAMP(3)
      WHERE done_at IS NULL AND type = ? AND payload = CAST(? AS JSON)`,
    [type, JSON.stringify(payload)],
  );
}

/** One process's view of the queue. */
export function jobQueue(pool: Pool) {
  const worker = randomUUID();
  return {
    /** Takes the next due job of these types, or null. Counts as an attempt. */
    claim: (types: readonly string[]): Promise<ClaimedJob | null> => {
      if (types.length === 0) return Promise.resolve(null);
      return inTransaction(pool, async (connection) => {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT id, type, payload, attempts + 1 AS attempts, max_attempts AS maxAttempts
             FROM jobs
            WHERE done_at IS NULL AND run_at <= UTC_TIMESTAMP(3) AND attempts < max_attempts
              AND (locked_until IS NULL OR locked_until < UTC_TIMESTAMP(3))
              AND type IN (${types.map(() => '?').join(', ')})
            ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [...types],
        );
        const job = rows[0] as ClaimedJob | undefined;
        if (!job) return null;
        await connection.execute(
          `UPDATE jobs SET attempts = attempts + 1, locked_by = ?,
                  locked_until = UTC_TIMESTAMP(3) + INTERVAL ${LOCK_MINUTES} MINUTE
            WHERE id = ?`,
          [worker, job.id],
        );
        return job;
      });
    },

    succeed: async (job: ClaimedJob): Promise<void> => {
      await pool.execute<ResultSetHeader>(
        `UPDATE jobs SET done_at = UTC_TIMESTAMP(3), last_error = NULL,
                locked_by = NULL, locked_until = NULL
          WHERE id = ? AND locked_by = ?`,
        [job.id, worker],
      );
    },

    /** Puts the job back until a later time, without counting this attempt. */
    postpone: async (job: ClaimedJob, until: Date): Promise<void> => {
      await pool.execute<ResultSetHeader>(
        `UPDATE jobs SET run_at = ?, attempts = attempts - 1, locked_by = NULL, locked_until = NULL
          WHERE id = ? AND locked_by = ?`,
        [until, job.id, worker],
      );
    },

    fail: async (job: ClaimedJob, message: string): Promise<void> => {
      const wait = RETRY_SECONDS[Math.min(job.attempts, RETRY_SECONDS.length) - 1] ?? 0;
      await pool.execute<ResultSetHeader>(
        `UPDATE jobs SET run_at = UTC_TIMESTAMP(3) + INTERVAL ? SECOND, last_error = ?,
                locked_by = NULL, locked_until = NULL
          WHERE id = ? AND locked_by = ?`,
        [wait, message.slice(0, MAX_ERROR_LENGTH), job.id, worker],
      );
    },
  };
}
