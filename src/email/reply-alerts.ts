import type { FastifyBaseLogger } from 'fastify';
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import { inTransaction } from '../db/transaction.ts';
import { headcount } from '../invites/headcount.ts';
import { findInvite, inviteName, listInvites, lockGuestList } from '../invites/repository.ts';
import type { Party } from '../parties/party.ts';
import { findPartyById } from '../parties/repository.ts';
import { hourOnDay, localDay } from '../party-time.ts';
import { listRsvps, type RsvpSnapshot } from '../rsvp/repository.ts';
import { replyText } from '../rsvp/service.ts';
import type { EmailOutbox } from './outbox.ts';
import { escapeMarkdown, type EmailTemplate } from './render.ts';

type Database = Pool | Connection;

export const ALERT_MODES = ['each', 'daily'] as const;
export type AlertMode = (typeof ALERT_MODES)[number];

/** After an alert, replies are collected this long, so a busy evening is not a flood of email. */
const COLLECT_MS = 10 * 60 * 1000;
/** When daily summaries go out, in the party's time zone. */
const SUMMARY_HOUR = 8;

export interface AlertChoice {
  adminId: number;
  name: string;
  email: string;
  mode: AlertMode | null;
}

/** Every admin who can sign in, with what they get about this party's replies. */
export async function listAlertChoices(
  database: Database,
  partyId: number,
): Promise<AlertChoice[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT a.id AS adminId, a.display_name AS name, a.email, r.mode
       FROM admins a LEFT JOIN reply_alerts r ON r.admin_id = a.id AND r.party_id = ?
      WHERE a.disabled_at IS NULL ORDER BY a.display_name, a.id`,
    [partyId],
  );
  return rows as unknown as AlertChoice[];
}

/**
 * Turning alerts on starts from now: earlier replies are not reported. The caller holds the guest
 * list's lock, so no reply is being saved at the same time.
 */
export async function saveAlert(
  connection: Connection,
  partyId: number,
  adminId: number,
  mode: AlertMode | null,
): Promise<void> {
  if (mode === null) {
    await connection.execute('DELETE FROM reply_alerts WHERE party_id = ? AND admin_id = ?', [
      partyId,
      adminId,
    ]);
    return;
  }
  const [newest] = await connection.query<RowDataPacket[]>(
    'SELECT COALESCE(MAX(id), 0) AS id FROM rsvp_history',
  );
  await connection.execute(
    `INSERT INTO reply_alerts (party_id, admin_id, mode, last_history_id, last_run_at)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3)) AS new
     ON DUPLICATE KEY UPDATE mode = new.mode`,
    [partyId, adminId, mode, newest[0]?.['id'] as number],
  );
}

interface Alert {
  partyId: number;
  adminId: number;
  mode: AlertMode;
  lastHistoryId: number;
  lastRunAt: Date;
}

export interface ReplyAlertOptions {
  pool: Pool;
  outbox: EmailOutbox;
  baseUrl: URL;
  logger: Pick<FastifyBaseLogger, 'info' | 'error'>;
}

/** Emails admins about new and changed replies, where that is due. */
export async function sendReplyAlerts(
  { pool, outbox, baseUrl, logger }: ReplyAlertOptions,
  now: Date,
): Promise<void> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT r.party_id AS partyId, r.admin_id AS adminId, r.mode, r.last_history_id AS lastHistoryId,
            r.last_run_at AS lastRunAt, p.timezone,
            EXISTS (SELECT 1 FROM invites i
                      JOIN rsvps v ON v.invite_id = i.id
                      JOIN rsvp_history h ON h.rsvp_id = v.id
                     WHERE i.party_id = r.party_id AND h.id > r.last_history_id
                       AND h.changed_by = 'guest') AS hasNews
       FROM reply_alerts r
       JOIN parties p ON p.id = r.party_id AND p.archived_at IS NULL
       JOIN admins a ON a.id = r.admin_id AND a.disabled_at IS NULL
      ORDER BY r.party_id, r.admin_id`,
  );
  for (const row of rows) {
    const alert = row as unknown as Alert;
    if (!isDue(alert, row['timezone'] as string, now)) continue;
    // A summary's time also passes when there is nothing to report.
    if (!row['hasNews'] && alert.mode === 'each') continue;
    const { partyId, adminId } = alert;
    try {
      const replies = await inTransaction(pool, (connection) =>
        queueAlert(connection, outbox, baseUrl, alert, now),
      );
      if (replies > 0) logger.info({ partyId, adminId, replies }, 'reply alert queued');
    } catch (err) {
      logger.error({ err, partyId, adminId }, 'reply alert failed');
    }
  }
}

function isDue({ mode, lastRunAt }: Alert, zone: string, now: Date): boolean {
  if (mode === 'each') return now.getTime() - lastRunAt.getTime() >= COLLECT_MS;
  const today = localDay(now, zone);
  const hour = hourOnDay(today, SUMMARY_HOUR, zone);
  return lastRunAt < (now >= hour ? hour : hourOnDay(today, SUMMARY_HOUR, zone, -1));
}

async function queueAlert(
  connection: Connection,
  outbox: EmailOutbox,
  baseUrl: URL,
  { partyId, adminId, mode, lastHistoryId, lastRunAt }: Alert,
  now: Date,
): Promise<number> {
  // Replies hold this lock while they are saved, so none with a lower id can appear later.
  await lockGuestList(connection, partyId);
  const [current] = await connection.execute<RowDataPacket[]>(
    `SELECT 1 FROM reply_alerts
      WHERE party_id = ? AND admin_id = ? AND mode = ? AND last_history_id = ? AND last_run_at = ?
        FOR UPDATE`,
    [partyId, adminId, mode, lastHistoryId, lastRunAt],
  );
  const party = await findPartyById(connection, partyId);
  // Changed, turned off or sent in the meantime.
  if (current.length === 0 || !party) return 0;

  const { replies, newestId } = await newReplies(connection, partyId, lastHistoryId);
  if (replies.length > 0) {
    const totals = await totalsText(connection, party);
    await outbox.queueToAdmin(connection, {
      adminId,
      ...alertEmail(party, replies, totals, new URL(`/admin/parties/${party.slug}/`, baseUrl)),
    });
  }
  await connection.execute(
    `UPDATE reply_alerts SET last_history_id = ?, last_run_at = ?
      WHERE party_id = ? AND admin_id = ?`,
    [newestId, now, partyId, adminId],
  );
  return replies.length;
}

export interface NewReply {
  name: string;
  now: RsvpSnapshot;
  /** What it said when the admin last heard about it, or null for a first reply. */
  before: RsvpSnapshot | null;
}

/** What guests replied after a history row: one entry per invite, with only its latest version. */
async function newReplies(
  connection: Connection,
  partyId: number,
  lastHistoryId: number,
): Promise<{ replies: NewReply[]; newestId: number }> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT h.id, v.id AS rsvpId, v.invite_id AS inviteId, h.snapshot
       FROM rsvp_history h
       JOIN rsvps v ON v.id = h.rsvp_id
       JOIN invites i ON i.id = v.invite_id
      WHERE i.party_id = ? AND h.id > ? AND h.changed_by = 'guest'
      ORDER BY h.id`,
    [partyId, lastHistoryId],
  );
  const changes = rows as {
    id: number;
    rsvpId: number;
    inviteId: number;
    snapshot: RsvpSnapshot;
  }[];
  const latest = new Map(changes.map((change) => [change.rsvpId, change]));
  const replies: NewReply[] = [];
  for (const { rsvpId, inviteId, snapshot } of latest.values()) {
    const invite = await findInvite(connection, partyId, inviteId);
    const first = changes.find((change) => change.rsvpId === rsvpId);
    const [earlier] = await connection.execute<RowDataPacket[]>(
      'SELECT snapshot FROM rsvp_history WHERE rsvp_id = ? AND id < ? ORDER BY id DESC LIMIT 1',
      [rsvpId, first?.id ?? 0],
    );
    replies.push({
      name: invite ? inviteName(invite) : 'A guest',
      now: snapshot,
      before: (earlier[0]?.['snapshot'] as RsvpSnapshot | undefined) ?? null,
    });
  }
  return { replies, newestId: changes.at(-1)?.id ?? lastHistoryId };
}

async function totalsText(connection: Connection, party: Party): Promise<string> {
  const rsvps = await listRsvps(connection, party.id);
  const { coming, waitingInvites } = headcount(
    party,
    await listInvites(connection, party.id),
    rsvps,
  );
  const waiting =
    waitingInvites === 0
      ? 'every invite has a reply'
      : waitingInvites === 1
        ? '1 invite has no reply yet'
        : `${waitingInvites} invites have no reply yet`;
  return `So far ${coming} ${coming === 1 ? 'person is' : 'people are'} coming, and ${waiting}.`;
}

const comingNames = ({ attendees }: RsvpSnapshot) =>
  attendees.filter(({ attending }) => attending).map(({ name }) => name);

function snapshotText(snapshot: RsvpSnapshot): string {
  return replyText({
    response: snapshot.response,
    attendeeCount: comingNames(snapshot).length,
  });
}

/**
 * Says who replied what. Answers to questions, such as allergies, stay on the site.
 * `pages` is the address of the party's admin pages.
 */
export function alertEmail(
  { title }: Pick<Party, 'title'>,
  replies: readonly NewReply[],
  totals: string,
  pages: URL,
): EmailTemplate {
  const [first] = replies;
  const subject =
    replies.length === 1 && first
      ? `${first.name} replied ${snapshotText(first.now)}: ${title}`
      : `${replies.length} replies for ${title}`;
  return {
    subject: subject.slice(0, 200),
    bodyMd: [
      `New about **${escapeMarkdown(title)}**:`,
      ...replies.map(describeReply),
      totals,
      `[See all replies](${new URL('responses', pages).href})`,
      `You can turn these emails off under [Reminders and alerts](${new URL('email/automatic', pages).href}).`,
    ].join('\n\n'),
  };
}

function describeReply({ name, now, before }: NewReply): string {
  const text = snapshotText(now);
  const names = comingNames(now);
  const lines = [`**${escapeMarkdown(name)}**: ${text}`];
  if (before) {
    const earlier = snapshotText(before);
    lines.push(earlier === text ? 'They changed their reply.' : `Before, they said ${earlier}.`);
  }
  if (now.response !== 'no' && now.attendees.length > 1) {
    lines.push(`Who: ${escapeMarkdown(names.join(', '))}`);
  }
  const paragraph = lines.join('\n');
  if (now.message === null || now.message === before?.message) return paragraph;
  const quote = escapeMarkdown(now.message).replaceAll('\n', '\n> ');
  return `${paragraph}\n\n> ${quote}`;
}
