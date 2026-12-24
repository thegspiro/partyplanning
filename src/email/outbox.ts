import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { SecretBox } from '../crypto/secret-box.ts';
import { enqueueJob } from '../jobs/queue.ts';
import type { EmailTemplate } from './render.ts';
import type { GuestEmailKind } from './templates.ts';

/** Guests' emails wait their turn behind each other. Admins' emails do not wait for them. */
export const GUEST_JOB = 'email.guest';
export const ADMIN_JOB = 'email.admin';
/** Spread over about two and a half hours. */
const MAX_ATTEMPTS = 5;
export const BODY_CONTEXT = 'email-body';

export interface GuestEmail extends EmailTemplate {
  partyId: number;
  inviteId: number;
  /** The person on the invite. */
  contactId: number;
  kind: GuestEmailKind;
  batchId?: number;
  /** For reminders the app sends on its own: the local date they are about, as YYYY-MM-DD. */
  reminderFor?: string;
  /** Not sent after this time. */
  expiresAt?: Date;
}

export interface AdminEmail extends EmailTemplate {
  adminId: number;
  /** Not sent after this time, for example because a link in it has stopped working. */
  expiresAt?: Date;
}

/**
 * Queues emails on the caller's connection, so they are sent only if its transaction commits.
 * Bodies are Markdown.
 */
export interface EmailOutbox {
  /** False when no mail server is set up. Queuing then throws. */
  enabled: boolean;
  /**
   * {{variables}} are filled in when the email is sent. Returns the message's id, or null when
   * the contact has no email address.
   */
  queueToGuest: (connection: Connection, email: GuestEmail) => Promise<number | null>;
  /** The body is stored encrypted and erased once the email is sent or given up on. */
  queueToAdmin: (connection: Connection, email: AdminEmail) => Promise<number>;
}

export function createOutbox({
  secrets,
  enabled,
}: {
  secrets: SecretBox;
  enabled: boolean;
}): EmailOutbox {
  async function addressOf(connection: Connection, table: 'contacts' | 'admins', id: number) {
    if (!enabled) throw new Error('Email is not set up');
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT email FROM ${table} WHERE id = ?`,
      [id],
    );
    if (!rows[0]) throw new Error(`Nobody with id ${id} in ${table}`);
    return rows[0]['email'] as string | null;
  }

  return {
    enabled,

    queueToGuest: async (connection, email) => {
      const address = await addressOf(connection, 'contacts', email.contactId);
      if (address === null) return null;
      const [{ insertId }] = await connection.execute<ResultSetHeader>(
        `INSERT INTO email_messages
           (batch_id, party_id, invite_id, contact_id, kind, to_address, subject, body_enc,
            reminder_for, expires_at, queued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
        [
          email.batchId ?? null,
          email.partyId,
          email.inviteId,
          email.contactId,
          email.kind,
          address,
          email.subject,
          secrets.seal(email.bodyMd, BODY_CONTEXT),
          email.reminderFor ?? null,
          email.expiresAt ?? null,
        ],
      );
      await queueJob(connection, GUEST_JOB, insertId);
      return insertId;
    },

    queueToAdmin: async (connection, email) => {
      const address = await addressOf(connection, 'admins', email.adminId);
      const [{ insertId }] = await connection.execute<ResultSetHeader>(
        `INSERT INTO email_messages
           (admin_recipient_id, kind, to_address, subject, body_enc, queued_at, expires_at)
         VALUES (?, 'admin', ?, ?, ?, UTC_TIMESTAMP(3), ?)`,
        [
          email.adminId,
          address,
          email.subject,
          secrets.seal(email.bodyMd, BODY_CONTEXT),
          email.expiresAt ?? null,
        ],
      );
      await queueJob(connection, ADMIN_JOB, insertId);
      return insertId;
    },
  };
}

export function queueJob(
  connection: Connection,
  type: typeof GUEST_JOB | typeof ADMIN_JOB,
  messageId: number,
): Promise<void> {
  return enqueueJob(connection, { type, payload: { messageId }, maxAttempts: MAX_ATTEMPTS });
}
