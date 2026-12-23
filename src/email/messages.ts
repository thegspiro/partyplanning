import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { GUEST_JOB, queueJob } from './outbox.ts';
import type { GuestEmailKind } from './templates.ts';

type Database = Pool | Connection;

export type EmailStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled';

export interface EmailMessage {
  id: number;
  batchId: number | null;
  inviteId: number;
  contactId: number;
  to: string;
  kind: GuestEmailKind;
  subject: string;
  status: EmailStatus;
  queuedAt: Date;
  sentAt: Date | null;
  /** Why the last try failed or the email was cancelled. */
  lastError: string | null;
  /** Whether it is a reminder that the app sent on its own. */
  isAutomatic: boolean;
  /** The first time the pictures in it were loaded, which mail programs may do on their own. */
  openedAt: Date | null;
}

/** Emails to a party's guests, newest first. */
export async function listEmails(
  database: Database,
  { partyId, inviteId, kind }: { partyId: number; inviteId?: number; kind?: GuestEmailKind },
): Promise<EmailMessage[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT m.id, m.batch_id AS batchId, m.invite_id AS inviteId, m.contact_id AS contactId,
            m.to_address AS \`to\`, m.kind, m.subject, m.status, m.queued_at AS queuedAt,
            m.sent_at AS sentAt, m.last_error AS lastError,
            m.reminder_for IS NOT NULL AS isAutomatic,
            (SELECT MIN(e.occurred_at) FROM invite_events e
              WHERE e.email_message_id = m.id AND e.type = 'email_opened') AS openedAt
       FROM email_messages m
      WHERE m.party_id = ? AND (? IS NULL OR m.invite_id = ?) AND (? IS NULL OR m.kind = ?)
      ORDER BY m.id DESC`,
    [partyId, inviteId ?? null, inviteId ?? null, kind ?? null, kind ?? null],
  );
  return rows.map((row) => ({
    ...(row as unknown as EmailMessage),
    isAutomatic: Boolean(row['isAutomatic']),
  }));
}

/** Contacts who were sent this kind of email for this party, or are about to be. */
export async function alreadyEmailed(
  database: Database,
  partyId: number,
  kind: GuestEmailKind,
): Promise<Set<number>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT DISTINCT contact_id AS id FROM email_messages
      WHERE party_id = ? AND kind = ? AND status IN ('queued', 'sending', 'sent')`,
    [partyId, kind],
  );
  return new Set(rows.map((row) => row['id'] as number));
}

/**
 * Tries a party's failed emails again and returns how many. Leaves out one whose guest has been
 * sent a newer email of the same kind, unless that may well have said something else.
 */
export async function retryFailed(connection: Connection, partyId: number): Promise<number> {
  await connection.execute(
    `UPDATE email_messages old
       JOIN email_messages newer
         ON newer.party_id = old.party_id AND newer.contact_id = old.contact_id
        AND newer.kind = old.kind AND newer.id > old.id
        AND newer.status IN ('queued', 'sending', 'sent')
        SET old.status = 'cancelled', old.last_error = 'A newer email replaced it.'
      WHERE old.party_id = ? AND old.status = 'failed' AND old.kind NOT IN ('update', 'custom')`,
    [partyId],
  );
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id FROM email_messages WHERE party_id = ? AND status = 'failed' ORDER BY id FOR UPDATE`,
    [partyId],
  );
  for (const row of rows) {
    const id = row['id'] as number;
    await connection.execute(
      "UPDATE email_messages SET status = 'queued', last_error = NULL WHERE id = ?",
      [id],
    );
    await queueJob(connection, GUEST_JOB, id);
  }
  return rows.length;
}

/** Stops a party's emails that have not gone out yet. Returns how many there were. */
export async function cancelQueued(database: Database, partyId: number): Promise<number> {
  const [result] = await database.execute<ResultSetHeader>(
    `UPDATE email_messages SET status = 'cancelled', last_error = 'An admin stopped it.'
      WHERE party_id = ? AND status = 'queued'`,
    [partyId],
  );
  return result.affectedRows;
}

/** How many emails went out in the last 24 hours, whoever they were for. */
export async function countSentToday(database: Database): Promise<number> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS sent FROM email_messages
      WHERE sent_at > UTC_TIMESTAMP(3) - INTERVAL 1 DAY`,
  );
  return rows[0]?.['sent'] as number;
}

/**
 * When the daily limit next lets an email through, or null when it does now. That is a day
 * after the oldest email that has to drop out of the last 24 hours to make room.
 */
export async function limitedUntil(database: Database, dailyLimit: number): Promise<Date | null> {
  const [rows] = await database.query<RowDataPacket[]>(
    `SELECT sent_at + INTERVAL 1 DAY AS until FROM email_messages
      WHERE sent_at > UTC_TIMESTAMP(3) - INTERVAL 1 DAY
      ORDER BY sent_at DESC LIMIT 1 OFFSET ?`,
    [dailyLimit - 1],
  );
  return (rows[0]?.['until'] as Date | undefined) ?? null;
}

export interface EmailProblems {
  /** Parties with emails that were given up on in the last two weeks. */
  failed: { slug: string; title: string; count: number }[];
  /** Why emails that are still waiting could not be sent yet. */
  waiting: { count: number; reason: string } | null;
}

export async function emailProblems(database: Database): Promise<EmailProblems> {
  const [failed] = await database.execute<RowDataPacket[]>(
    `SELECT p.slug, p.title, COUNT(*) AS count
       FROM email_messages m JOIN parties p ON p.id = m.party_id
      WHERE m.status = 'failed' AND p.archived_at IS NULL
        AND m.queued_at > UTC_TIMESTAMP(3) - INTERVAL 14 DAY
      GROUP BY p.id ORDER BY p.starts_at, p.id`,
  );
  const [waiting] = await database.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS count,
            (SELECT last_error FROM email_messages
              WHERE status = 'queued' AND last_error IS NOT NULL
              ORDER BY id LIMIT 1) AS reason
       FROM email_messages WHERE status = 'queued'`,
  );
  const { count, reason } = waiting[0] as { count: number; reason: string | null };
  return {
    failed: failed as EmailProblems['failed'],
    waiting: reason === null ? null : { count, reason },
  };
}
