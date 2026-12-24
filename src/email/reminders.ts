import type { FastifyBaseLogger } from 'fastify';
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import { inTransaction } from '../db/transaction.ts';
import { lockGuestList } from '../invites/repository.ts';
import type { Party } from '../parties/party.ts';
import { findPartyById } from '../parties/repository.ts';
import { hourOnDay, localDay } from '../party-time.ts';
import type { EmailOutbox } from './outbox.ts';
import { findRecipients, type AudienceName, type Recipient } from './recipients.ts';
import { findTemplate } from './templates.ts';

type Database = Pool | Connection;

/** Guests are only reminded during the day, in the party's time zone. */
const FIRST_HOUR = 10;
const LAST_HOUR = 20;
/** Nobody is reminded this soon after an invitation, another reminder or their own reply. */
const QUIET_MS = 48 * 60 * 60 * 1000;

/** The reminders the app sends on its own, with who gets them. */
export const REMINDER_AUDIENCES = {
  reminder: 'waiting',
  coming: 'attending',
} as const satisfies Record<string, AudienceName>;
export type ReminderKind = keyof typeof REMINDER_AUDIENCES;
const REMINDER_KINDS = Object.keys(REMINDER_AUDIENCES) as ReminderKind[];

/** Days ahead, or null for no reminder. */
export interface ReminderSettings {
  /** Before the reply deadline. */
  replyDays: number | null;
  /** Before the party. */
  comingDays: number | null;
}

export async function findReminders(
  database: Database,
  partyId: number,
): Promise<ReminderSettings> {
  const [rows] = await database.execute<RowDataPacket[]>(
    'SELECT reply_days AS replyDays, coming_days AS comingDays FROM party_reminders WHERE party_id = ?',
    [partyId],
  );
  return (rows[0] as ReminderSettings | undefined) ?? { replyDays: null, comingDays: null };
}

export async function saveReminders(
  database: Database,
  partyId: number,
  { replyDays, comingDays }: ReminderSettings,
): Promise<void> {
  await database.execute(
    `INSERT INTO party_reminders (party_id, reply_days, coming_days) VALUES (?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE reply_days = new.reply_days, coming_days = new.coming_days`,
    [partyId, replyDays, comingDays],
  );
}

export interface ReminderWindow {
  from: Date;
  until: Date;
  /** The local date of the deadline or party it is about. */
  day: string;
}

/** When a reminder can go out, or null when it is off or there is nothing to remind about. */
export function reminderWindow(
  kind: ReminderKind,
  party: Pick<Party, 'startsAt' | 'rsvpDeadlineAt' | 'rsvpLocked' | 'timezone' | 'dateVoteOpen'>,
  { replyDays, comingDays }: ReminderSettings,
): ReminderWindow | null {
  const { startsAt, rsvpDeadlineAt, timezone } = party;
  // The date is made up, and guests cannot reply yet.
  if (party.dateVoteOpen) return null;
  const days = kind === 'reminder' ? replyDays : comingDays;
  const about = kind === 'reminder' ? rsvpDeadlineAt : startsAt;
  if (days === null || about === null) return null;
  if (kind === 'reminder' && party.rsvpLocked) return null;
  const day = localDay(about, timezone);
  return {
    from: hourOnDay(day, FIRST_HOUR, timezone, -days),
    until: new Date(Math.min(about.getTime(), startsAt.getTime())),
    day,
  };
}

function isDue({ from, until }: ReminderWindow, zone: string, now: Date): boolean {
  if (now < from || now >= until) return false;
  const today = localDay(now, zone);
  return now >= hourOnDay(today, FIRST_HOUR, zone) && now < hourOnDay(today, LAST_HOUR, zone);
}

/** Queues every automatic reminder that is due. Each guest gets one per deadline or party day. */
export async function sendReminders(
  {
    pool,
    outbox,
    logger,
  }: { pool: Pool; outbox: EmailOutbox; logger: Pick<FastifyBaseLogger, 'info' | 'error'> },
  now: Date,
): Promise<void> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT p.id FROM parties p JOIN party_reminders r ON r.party_id = p.id
      WHERE p.status = 'active' AND p.archived_at IS NULL
        AND (r.reply_days IS NOT NULL OR r.coming_days IS NOT NULL)
      ORDER BY p.id`,
  );
  for (const row of rows) {
    const partyId = row['id'] as number;
    for (const kind of REMINDER_KINDS) {
      // One party's trouble must not keep the others waiting.
      try {
        // Looks first without a lock, so that guests replying seldom wait for this.
        if (!(await findDue(pool, partyId, kind, now))) continue;
        const people = await inTransaction(pool, (connection) =>
          queueReminder(connection, outbox, partyId, kind, now),
        );
        if (people > 0) logger.info({ partyId, kind, people }, 'automatic reminders queued');
      } catch (err) {
        logger.error({ err, partyId, kind }, 'automatic reminders failed');
      }
    }
  }
}

async function findDue(database: Database, partyId: number, kind: ReminderKind, now: Date) {
  const party = await findPartyById(database, partyId);
  if (party?.status !== 'active' || party.archivedAt !== null) return null;
  const window = reminderWindow(kind, party, await findReminders(database, partyId));
  if (window === null || !isDue(window, party.timezone, now)) return null;
  const people = await peopleToRemind(database, partyId, kind, window.day, now);
  return people.length === 0 ? null : { window, people };
}

async function queueReminder(
  connection: Connection,
  outbox: EmailOutbox,
  partyId: number,
  kind: ReminderKind,
  now: Date,
): Promise<number> {
  await lockGuestList(connection, partyId);
  const due = await findDue(connection, partyId, kind, now);
  if (!due) return 0;
  const template = await findTemplate(connection, partyId, kind);
  for (const { invite, member } of due.people) {
    await outbox.queueToGuest(connection, {
      partyId,
      inviteId: invite.id,
      contactId: member.contactId,
      kind,
      reminderFor: due.window.day,
      expiresAt: due.window.until,
      ...template,
    });
  }
  return due.people.length;
}

interface EmailHistory {
  contactId: number;
  lastSentAt: Date | null;
  isWaiting: number;
  isReminded: number;
}

async function peopleToRemind(
  database: Database,
  partyId: number,
  kind: ReminderKind,
  day: string,
  now: Date,
): Promise<Recipient[]> {
  const { people } = await findRecipients(database, partyId, {
    who: REMINDER_AUDIENCES[kind],
    inviteId: null,
  });
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT contact_id AS contactId, MAX(sent_at) AS lastSentAt,
            MAX(status IN ('queued', 'sending')) AS isWaiting,
            COALESCE(MAX(kind = ? AND reminder_for = ?), 0) AS isReminded
       FROM email_messages
      WHERE party_id = ? AND kind IN ('invite', 'reminder', 'coming', 'date_poll')
      GROUP BY contact_id`,
    [kind, day, partyId],
  );
  const history = new Map((rows as EmailHistory[]).map((row) => [row.contactId, row]));
  return people.filter(({ invite, member, rsvp }) => {
    const emails = history.get(member.contactId);
    if (emails?.isReminded || emails?.isWaiting) return false;
    // A reminder must not be the first thing someone hears about the party.
    const wasInvited = Boolean(emails?.lastSentAt) || invite.status !== 'not_sent';
    if (!wasInvited) return false;
    return [emails?.lastSentAt, invite.linkSentAt, rsvp?.updatedAt].every(
      (at) => !at || now.getTime() - at.getTime() >= QUIET_MS,
    );
  });
}
