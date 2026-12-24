import type { FastifyBaseLogger } from 'fastify';
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import type { AdminAuth } from '../admin/auth.ts';
import { lockEnabledAdmins } from '../admin/admins.ts';
import { inTransaction } from '../db/transaction.ts';
import { lockGuestList } from '../invites/repository.ts';
import type { Party } from '../parties/party.ts';
import { findPartyById } from '../parties/repository.ts';
import { momentText } from '../party-time.ts';
import type { EmailOutbox } from './outbox.ts';
import { escapeMarkdown } from './render.ts';
import { finishScheduled, lockScheduled, type ScheduledEmail } from './scheduled.ts';
import { queueBatch, whyNotSendable } from './service.ts';
import { GUEST_EMAILS } from './templates.ts';

/** An email that is later than this, because the app was off, may no longer make sense. */
const MAX_DELAY_MS = 24 * 60 * 60 * 1000;

export interface ScheduledSendingOptions {
  pool: Pool;
  outbox: EmailOutbox;
  recordAudit: AdminAuth['recordAudit'];
  baseUrl: URL;
  logger: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
}

/** Queues every scheduled email whose time has come. */
export async function sendScheduled(
  { pool, logger, ...options }: ScheduledSendingOptions,
  now: Date,
): Promise<void> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT id, party_id AS partyId FROM scheduled_emails
      WHERE status = 'waiting' AND send_at <= ? ORDER BY send_at, id`,
    [now],
  );
  for (const { id, partyId } of rows as { id: number; partyId: number }[]) {
    // One email's trouble must not keep the others waiting.
    try {
      const result = await inTransaction(pool, (connection) =>
        sendOne(connection, options, partyId, id, now),
      );
      if (result?.problem !== undefined) {
        logger.warn({ scheduledEmailId: id, reason: result.problem }, 'scheduled email not sent');
      } else if (result) {
        logger.info({ scheduledEmailId: id, people: result.people }, 'scheduled email queued');
      }
    } catch (err) {
      logger.error({ err, scheduledEmailId: id }, 'scheduled email failed');
    }
  }
}

async function sendOne(
  connection: Connection,
  { outbox, recordAudit, baseUrl }: Omit<ScheduledSendingOptions, 'pool' | 'logger'>,
  partyId: number,
  id: number,
  now: Date,
): Promise<{ people: number; problem?: undefined } | { problem: string } | null> {
  await lockGuestList(connection, partyId);
  const email = await lockScheduled(connection, partyId, id);
  const party = await findPartyById(connection, partyId);
  // Stopped or moved to a later time in the meantime.
  if (!email || !party || email.sendAt > now) return null;

  const isLate = now.getTime() - email.sendAt.getTime() > MAX_DELAY_MS;
  // Its date may have moved, or been picked, since the email was planned.
  const hasBegun = !party.dateVoteOpen && party.startsAt <= now;
  const problem = isLate
    ? 'The app was not running, or could not send email, at that time.'
    : (whyNotSendable(email.kind, party) ?? (hasBegun ? 'The party had already started.' : null));
  if (problem !== null) {
    await finishScheduled(connection, id, { status: 'failed', problem });
    await tellAdmin(connection, outbox, baseUrl, party, email, problem);
    return { problem };
  }
  const people = await queueBatch(connection, outbox, recordAudit, email.createdBy, party, email);
  await finishScheduled(connection, id, { status: 'sent', people: people.length });
  return { people: people.length };
}

/** Whoever scheduled it believes that it went out. */
async function tellAdmin(
  connection: Connection,
  outbox: EmailOutbox,
  baseUrl: URL,
  party: Party,
  { kind, createdBy, sendAt }: ScheduledEmail,
  problem: string,
): Promise<void> {
  if ((await lockEnabledAdmins(connection, [createdBy])).length === 0) return;
  const { label } = GUEST_EMAILS[kind];
  await outbox.queueToAdmin(connection, {
    adminId: createdBy,
    subject: `Not sent: ${label} for ${party.title}`.slice(0, 200),
    bodyMd: `The email “${label}” for **${escapeMarkdown(party.title)}** was planned for ${momentText(sendAt, party.timezone)}, but it was not sent to anybody.

${escapeMarkdown(problem)}

[Open the party’s emails](${new URL(`/admin/parties/${party.slug}/email`, baseUrl).href})`,
  });
}
