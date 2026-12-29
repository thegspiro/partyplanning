import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { contactName } from '../contacts/repository.ts';
import type { SealedToken } from './token.ts';

type Database = Pool | Connection;

/** What admins can guess about whether someone will come. */
export const GUESSES = ['likely', 'maybe', 'unlikely'] as const;
export type Guess = (typeof GUESSES)[number];

export interface InviteMember {
  contactId: number;
  name: string;
  firstName: string;
  email: string | null;
  /** What admins noted on the contact. Guests never see these. */
  dietary: string | null;
  accessibility: string | null;
  /** Whether admins think they will come. Guests never see this. */
  guess: Guess | null;
}

export interface Invite {
  id: number;
  partyId: number;
  kind: 'individual' | 'household';
  householdName: string | null;
  sealedToken: Buffer;
  /** Null means the party's usual number. */
  plusOnesOverride: number | null;
  personalMessage: string | null;
  status: 'not_sent' | 'sent' | 'opened' | 'responded';
  createdAt: Date;
  revokedAt: Date | null;
  tier: number;
  /** When a second-tier invite was let through. */
  releasedAt: Date | null;
  /** When an admin last sent the link themselves, outside this app. */
  linkSentAt: Date | null;
  /** The primary member first. */
  members: InviteMember[];
}

/** What to call the people an invite is for. */
export function inviteName({ householdName, members }: Invite): string {
  return householdName ?? new Intl.ListFormat('en-US').format(members.map(({ name }) => name));
}

/** A second-tier invite that is not released yet. Its link must not work. */
export function isHeld({ tier, releasedAt }: Pick<Invite, 'tier' | 'releasedAt'>): boolean {
  return tier > 1 && releasedAt === null;
}

async function loadInvites(
  database: Database,
  where: string,
  values: (number | Buffer)[],
  lock = '',
): Promise<Invite[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT i.id, i.party_id AS partyId, i.kind, i.household_name AS householdName,
            i.token_enc AS sealedToken, i.plus_ones_override AS plusOnesOverride,
            i.personal_message AS personalMessage, i.status, i.created_at AS createdAt,
            i.revoked_at AS revokedAt, i.tier, i.released_at AS releasedAt,
            i.link_sent_at AS linkSentAt
       FROM invites i WHERE ${where} ORDER BY i.id ${lock}`,
    values,
  );
  if (rows.length === 0) return [];
  const [members] = await database.execute<RowDataPacket[]>(
    `SELECT m.invite_id AS inviteId, c.id AS contactId, c.first_name, c.last_name, c.display_name,
            c.email, c.default_dietary AS dietary, c.default_accessibility AS accessibility,
            m.guess
       FROM invites i
       JOIN invite_members m ON m.invite_id = i.id
       JOIN contacts c ON c.id = m.contact_id
      WHERE ${where} ORDER BY m.is_primary DESC, c.id`,
    values,
  );
  const invites = new Map(
    rows.map((row) => [row['id'] as number, { ...(row as unknown as Invite), members: [] }]),
  ) as Map<number, Invite>;
  for (const row of members) {
    invites.get(row['inviteId'] as number)?.members.push({
      contactId: row['contactId'] as number,
      name: contactName(row as unknown as Parameters<typeof contactName>[0]),
      firstName: row['first_name'] as string,
      email: row['email'] as string | null,
      dietary: row['dietary'] as string | null,
      accessibility: row['accessibility'] as string | null,
      guess: row['guess'] as Guess | null,
    });
  }
  return [...invites.values()];
}

export function listInvites(database: Database, partyId: number): Promise<Invite[]> {
  return loadInvites(database, 'i.party_id = ?', [partyId]);
}

/** Finds an invite of this party only, so an address cannot mix two parties. */
export async function findInvite(
  database: Database,
  partyId: number,
  id: number,
): Promise<Invite | null> {
  const invites = await loadInvites(database, 'i.party_id = ? AND i.id = ?', [partyId, id]);
  return invites[0] ?? null;
}

/** Like findInvite, but nobody else can change the invite or its RSVP until the end. */
export async function lockInvite(
  connection: Connection,
  partyId: number,
  id: number,
): Promise<Invite | null> {
  const values = [partyId, id];
  const invites = await loadInvites(
    connection,
    'i.party_id = ? AND i.id = ?',
    values,
    'FOR UPDATE',
  );
  return invites[0] ?? null;
}

/** Revoked invites are not found, like links that never existed. */
export async function findInviteByToken(
  database: Database,
  tokenHash: Buffer,
): Promise<Invite | null> {
  const where = 'i.token_hash = ? AND i.revoked_at IS NULL';
  return (await loadInvites(database, where, [tokenHash]))[0] ?? null;
}

/** Makes changes to one party's guest list take turns. */
export async function lockGuestList(connection: Connection, partyId: number): Promise<void> {
  await connection.execute('SELECT id FROM parties WHERE id = ? FOR UPDATE', [partyId]);
}

/** Contacts of this party's invites, revoked ones included. */
export async function invitedContactIds(database: Database, partyId: number): Promise<Set<number>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    'SELECT contact_id AS id FROM invite_members WHERE party_id = ?',
    [partyId],
  );
  return new Set(rows.map((row) => row['id'] as number));
}

/** Which of these contacts exist and are not archived, in the order given. */
export async function invitableContactIds(
  database: Database,
  ids: readonly number[],
): Promise<number[]> {
  if (ids.length === 0) return [];
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT id FROM contacts
      WHERE archived_at IS NULL AND id IN (${ids.map(() => '?').join(', ')})`,
    [...ids],
  );
  const found = new Set(rows.map((row) => row['id'] as number));
  return [...new Set(ids)].filter((id) => found.has(id));
}

export async function insertInvite(
  connection: Connection,
  partyId: number,
  token: SealedToken,
  {
    contactIds,
    householdName,
    tier,
    releasedAt = null,
  }: {
    contactIds: readonly number[];
    householdName: string | null;
    tier: number;
    releasedAt?: Date | null;
  },
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO invites
       (party_id, kind, household_name, token_hash, token_enc, tier, released_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
    [
      partyId,
      contactIds.length > 1 ? 'household' : 'individual',
      householdName,
      token.hash,
      token.sealed,
      tier,
      releasedAt,
    ],
  );
  for (const [index, contactId] of contactIds.entries()) {
    await connection.execute(
      'INSERT INTO invite_members (invite_id, party_id, contact_id, is_primary) VALUES (?, ?, ?, ?)',
      [result.insertId, partyId, contactId, index === 0],
    );
  }
  return result.insertId;
}

/** Returns false if this contact is not on the party's guest list. */
export async function setGuess(
  database: Database,
  partyId: number,
  contactId: number,
  guess: Guess | null,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    'UPDATE invite_members SET guess = ? WHERE party_id = ? AND contact_id = ?',
    [guess, partyId, contactId],
  );
  return result.affectedRows === 1;
}

export async function updateInvite(
  database: Database,
  id: number,
  settings: Pick<Invite, 'householdName' | 'plusOnesOverride' | 'personalMessage'>,
): Promise<void> {
  await database.execute(
    `UPDATE invites SET household_name = ?, plus_ones_override = ?, personal_message = ?
      WHERE id = ?`,
    [settings.householdName, settings.plusOnesOverride, settings.personalMessage, id],
  );
}

/** Makes the link of a held invite work. */
export async function releaseInvite(database: Database, id: number): Promise<void> {
  await database.execute('UPDATE invites SET released_at = UTC_TIMESTAMP(3) WHERE id = ?', [id]);
}

/** Puts an invite in the second tier, so its link stops working until it is released. */
export async function holdInvite(database: Database, id: number): Promise<void> {
  await database.execute('UPDATE invites SET tier = 2, released_at = NULL WHERE id = ?', [id]);
}

/** Returns false if the invite was already revoked. */
export async function revokeInvite(database: Database, id: number): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    'UPDATE invites SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ? AND revoked_at IS NULL',
    [id],
  );
  return result.affectedRows === 1;
}

/** The old link stops working, and a revoked invite works again with the new, unsent one. */
export async function replaceToken(
  database: Database,
  id: number,
  token: SealedToken,
): Promise<void> {
  await database.execute(
    `UPDATE invites SET token_hash = ?, token_enc = ?, revoked_at = NULL, link_sent_at = NULL,
            status = IF(status = 'sent', 'not_sent', status)
      WHERE id = ?`,
    [token.hash, token.sealed, id],
  );
}

/** Moves everything of some invites into another, then removes them. */
export async function mergeInvites(
  connection: Connection,
  target: { id: number; householdName: string | null },
  otherIds: readonly number[],
): Promise<void> {
  for (const id of otherIds) {
    await connection.execute(
      'UPDATE invite_members SET invite_id = ?, is_primary = FALSE WHERE invite_id = ?',
      [target.id, id],
    );
    await connection.execute('UPDATE invite_events SET invite_id = ? WHERE invite_id = ?', [
      target.id,
      id,
    ]);
    await connection.execute('UPDATE email_messages SET invite_id = ? WHERE invite_id = ?', [
      target.id,
      id,
    ]);
    // Where both voted on a date, the vote of the invite that stays counts.
    await connection.execute(
      'UPDATE IGNORE party_date_votes SET invite_id = ? WHERE invite_id = ?',
      [target.id, id],
    );
    await connection.execute(
      `UPDATE scheduled_emails SET audience = JSON_SET(audience, '$.inviteId', ?)
        WHERE status = 'waiting' AND JSON_EXTRACT(audience, '$.inviteId') = ?`,
      [target.id, id],
    );
    await connection.execute('DELETE FROM invites WHERE id = ?', [id]);
  }
  await connection.execute(
    "UPDATE invites SET kind = 'household', household_name = ? WHERE id = ?",
    [target.householdName, target.id],
  );
}

/** Leaves only the primary member on the invite. */
export async function keepPrimaryMember(connection: Connection, id: number): Promise<void> {
  await connection.execute('DELETE FROM invite_members WHERE invite_id = ? AND NOT is_primary', [
    id,
  ]);
  await connection.execute(
    "UPDATE invites SET kind = 'individual', household_name = NULL WHERE id = ?",
    [id],
  );
}

export type InviteEventType =
  | 'link_opened'
  | 'invite_viewed'
  | 'rsvp_submitted'
  | 'rsvp_updated'
  | 'email_opened'
  | 'gallery_link_clicked';

/** Records what a guest did, and moves the invite's status forward, never back. */
export async function recordEvent(
  database: Database,
  inviteId: number,
  type: InviteEventType,
  userAgent: string | undefined,
): Promise<void> {
  await database.execute(
    `INSERT INTO invite_events (invite_id, type, occurred_at, user_agent)
     VALUES (?, ?, UTC_TIMESTAMP(3), ?)`,
    [inviteId, type, userAgent?.slice(0, 255) ?? null],
  );
  if (type === 'link_opened') {
    await database.execute(
      "UPDATE invites SET status = 'opened' WHERE id = ? AND status IN ('not_sent', 'sent')",
      [inviteId],
    );
  }
}

/** Notes that an admin sent the link themselves. */
export async function markLinkSent(database: Database, id: number): Promise<void> {
  await database.execute(
    `UPDATE invites SET link_sent_at = UTC_TIMESTAMP(3),
            status = IF(status = 'not_sent', 'sent', status)
      WHERE id = ?`,
    [id],
  );
}

/** Takes that note back. An invite that was also emailed still counts as sent. */
export async function unmarkLinkSent(database: Database, id: number): Promise<void> {
  await database.execute(
    `UPDATE invites i SET link_sent_at = NULL,
            status = IF(status = 'sent' AND NOT EXISTS (
              SELECT 1 FROM email_messages m
               WHERE m.invite_id = i.id AND m.status = 'sent' AND m.kind IN ('invite', 'reminder', 'date_poll')
            ), 'not_sent', status)
      WHERE id = ?`,
    [id],
  );
}

/** Records that a guest saw the invitation, at most once a day (UTC). */
export async function recordView(
  database: Database,
  inviteId: number,
  userAgent: string | undefined,
): Promise<void> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT 1 FROM invite_events
      WHERE invite_id = ? AND type = 'invite_viewed' AND occurred_at >= UTC_DATE() LIMIT 1`,
    [inviteId],
  );
  if (rows.length === 0) await recordEvent(database, inviteId, 'invite_viewed', userAgent);
}

export async function markResponded(database: Database, inviteId: number): Promise<void> {
  await database.execute("UPDATE invites SET status = 'responded' WHERE id = ?", [inviteId]);
}

export interface InviteEvent {
  type: InviteEventType;
  occurredAt: Date;
}

/** Newest first. Capped, because a guest can open their link any number of times. */
export async function listEvents(database: Database, inviteId: number): Promise<InviteEvent[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT type, occurred_at AS occurredAt FROM invite_events
      WHERE invite_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 200`,
    [inviteId],
  );
  return rows as unknown as InviteEvent[];
}

export interface OpenCount {
  opens: number;
  firstOpenedAt: Date;
  lastOpenedAt: Date;
}

/** When each invite was first seen, by invite id. Never seen means no entry. */
export async function firstViews(database: Database, partyId: number): Promise<Map<number, Date>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT e.invite_id AS inviteId, MIN(e.occurred_at) AS firstViewedAt
       FROM invite_events e JOIN invites i ON i.id = e.invite_id
      WHERE i.party_id = ? AND e.type = 'invite_viewed'
      GROUP BY e.invite_id`,
    [partyId],
  );
  return new Map(rows.map((row) => [row['inviteId'] as number, row['firstViewedAt'] as Date]));
}

/** How often each invite's link was opened, by invite id. Never opened means no entry. */
export async function countOpens(
  database: Database,
  partyId: number,
): Promise<Map<number, OpenCount>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT e.invite_id AS inviteId, COUNT(*) AS opens, MIN(e.occurred_at) AS firstOpenedAt,
            MAX(e.occurred_at) AS lastOpenedAt
       FROM invite_events e JOIN invites i ON i.id = e.invite_id
      WHERE i.party_id = ? AND e.type = 'link_opened'
      GROUP BY e.invite_id`,
    [partyId],
  );
  return new Map(rows.map((row) => [row['inviteId'] as number, row as unknown as OpenCount]));
}
