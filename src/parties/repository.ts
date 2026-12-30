import { randomUUID } from 'node:crypto';
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { findReminders, saveReminders } from '../email/reminders.ts';
import { copyTemplates } from '../email/templates.ts';
import { addBuiltinFields, copyFields } from '../rsvp/repository.ts';
import { containsPattern } from '../db/like.ts';
import { DEFAULT_THEME, readTheme, type Theme } from '../themes/theme.ts';
import { copyExtraDetails } from './extra-details.ts';
import {
  slugify,
  type FoodSettings,
  type Party,
  type PartyDetails,
  type PartyStatus,
} from './party.ts';

type Database = Pool | Connection;

export interface PartyNote {
  id: number;
  adminId: number;
  body: string;
  createdAt: Date;
  updatedAt: Date;
}

const MAX_TITLE_LENGTH = 200;
const COPY_SUFFIX = ' (copy)';

/** Column for each field an admin fills in, in one place so reads and writes agree. */
const DETAIL_COLUMNS = {
  title: 'title',
  descriptionMd: 'description_md',
  startsAt: 'starts_at',
  endsAt: 'ends_at',
  timezone: 'timezone',
  venueName: 'venue_name',
  address: 'address',
  mapUrlOverride: 'map_url_override',
  addressAfterYes: 'address_after_yes',
  rsvpDeadlineAt: 'rsvp_deadline_at',
  rsvpLocked: 'rsvp_locked',
  allowRsvpEdits: 'allow_rsvp_edits',
  offerMaybe: 'offer_maybe',
  yesLabel: 'yes_label',
  maybeLabel: 'maybe_label',
  noLabel: 'no_label',
  maxHeadcount: 'max_headcount',
  defaultPlusOnes: 'default_plus_ones',
  plusOneNames: 'plus_one_names',
  guestListVisibility: 'guest_list_visibility',
} as const satisfies Record<keyof PartyDetails, string>;

const DETAIL_FIELDS = Object.keys(DETAIL_COLUMNS) as (keyof PartyDetails)[];

/** A change to any of these must reach calendars that already hold the event. */
const CALENDAR_FIELDS = [
  'title',
  'descriptionMd',
  'startsAt',
  'endsAt',
  'timezone',
  'venueName',
  'address',
  'addressAfterYes',
] as const satisfies (keyof PartyDetails)[];

const SELECT_PARTY = `
  SELECT id, slug, status, COALESCE(ics_uid, CONCAT(slug, '@partyplanning')) AS icsUid,
         ics_sequence AS icsSequence, updated_at AS updatedAt,
         archived_at AS archivedAt, date_vote_open AS dateVoteOpen,
         serving_style AS servingStyle, show_potluck AS showPotluck,
         theme_template AS themeTemplate, theme_settings AS themeSettings,
         ask_mailing_address AS askMailingAddress,
         ${DETAIL_FIELDS.map((field) => `${DETAIL_COLUMNS[field]} AS ${field}`).join(', ')}
    FROM parties`;

/** Later than the stored time even within one millisecond, because edits compare it. */
const NEXT_UPDATED_AT = 'GREATEST(UTC_TIMESTAMP(3), updated_at + INTERVAL 1000 MICROSECOND)';

function toParty({ themeTemplate, themeSettings, ...row }: RowDataPacket): Party {
  return {
    ...(row as Party),
    theme: readTheme(themeTemplate, themeSettings),
    rsvpLocked: Boolean(row['rsvpLocked']),
    allowRsvpEdits: Boolean(row['allowRsvpEdits']),
    addressAfterYes: Boolean(row['addressAfterYes']),
    offerMaybe: Boolean(row['offerMaybe']),
    dateVoteOpen: Boolean(row['dateVoteOpen']),
    showPotluck: Boolean(row['showPotluck']),
    askMailingAddress: Boolean(row['askMailingAddress']),
  };
}

function detailValues(details: PartyDetails) {
  return DETAIL_FIELDS.map((field) => details[field]);
}

/** Newest event first. */
export async function listParties(
  database: Database,
  { archived }: { archived: boolean },
): Promise<Party[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `${SELECT_PARTY} WHERE (archived_at IS NOT NULL) = ? ORDER BY starts_at DESC, id DESC`,
    [archived],
  );
  return rows.map(toParty);
}

/** Parties that are not over, the next one first, with how many people said yes. */
export async function listUpcomingParties(
  database: Database,
  now = new Date(),
): Promise<{ party: Party; coming: number }[]> {
  // A party without an end counts as over a day after it starts. While guests vote, the date is
  // only a guess.
  const [rows] = await database.execute<RowDataPacket[]>(
    `${SELECT_PARTY} WHERE archived_at IS NULL AND status <> 'ended'
       AND (date_vote_open OR COALESCE(ends_at, starts_at + INTERVAL 1 DAY) > ?)
     ORDER BY starts_at, id`,
    [now],
  );
  const [counts] = await database.execute<RowDataPacket[]>(
    `SELECT i.party_id AS partyId, SUM(r.attendee_count) AS coming
       FROM rsvps r JOIN invites i ON i.id = r.invite_id
      WHERE r.response = 'yes' AND i.revoked_at IS NULL GROUP BY i.party_id`,
  );
  const coming = new Map(counts.map((row) => [row['partyId'] as number, Number(row['coming'])]));
  return rows.map(toParty).map((party) => ({ party, coming: coming.get(party.id) ?? 0 }));
}

export async function findParty(database: Database, slug: string): Promise<Party | null> {
  const [rows] = await database.execute<RowDataPacket[]>(`${SELECT_PARTY} WHERE slug = ?`, [slug]);
  return rows[0] ? toParty(rows[0]) : null;
}

/** For guests, whose invite says which party it is for. */
export async function findPartyById(database: Database, id: number): Promise<Party | null> {
  const [rows] = await database.execute<RowDataPacket[]>(`${SELECT_PARTY} WHERE id = ?`, [id]);
  return rows[0] ? toParty(rows[0]) : null;
}

/**
 * Saves a draft with the usual RSVP questions and returns its slug. `finish` can add to it
 * before it is returned.
 */
export async function createParty(
  database: Database,
  details: PartyDetails,
  adminId: number,
  finish?: (partyId: number) => Promise<void>,
): Promise<string> {
  const { id, slug } = await insertParty(database, details, adminId, DEFAULT_THEME);
  await addBuiltinFields(database, id);
  await finish?.(id);
  return slug;
}

async function insertParty(
  database: Database,
  details: PartyDetails,
  adminId: number,
  { template, settings }: Theme,
): Promise<{ id: number; slug: string }> {
  const base = slugify(details.title);
  for (let number = 1; ; number += 1) {
    const slug = number === 1 ? base : `${base}-${number}`;
    try {
      const [result] = await database.execute<ResultSetHeader>(
        `INSERT INTO parties
           (slug, ics_uid, created_by, theme_template, theme_settings, created_at, updated_at,
            ${DETAIL_FIELDS.map((field) => DETAIL_COLUMNS[field]).join(', ')})
         VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ${DETAIL_FIELDS.map(() => '?').join(', ')})`,
        [slug, randomUUID(), adminId, template, JSON.stringify(settings), ...detailValues(details)],
      );
      return { id: result.insertId, slug };
    } catch (error) {
      // Only the slug can be taken: the id is generated and ics_uid has no unique key.
      if ((error as { code?: unknown }).code !== 'ER_DUP_ENTRY') throw error;
    }
  }
}

/** Returns false, changing nothing, if the party was changed since `party` was read. */
export async function updateParty(
  database: Database,
  party: Party,
  details: PartyDetails,
): Promise<boolean> {
  const calendarChanged = CALENDAR_FIELDS.some(
    (field) => details[field]?.valueOf() !== party[field]?.valueOf(),
  );
  const [result] = await database.execute<ResultSetHeader>(
    `UPDATE parties
        SET ${DETAIL_FIELDS.map((field) => `${DETAIL_COLUMNS[field]} = ?`).join(', ')},
            ics_sequence = ics_sequence + ?, updated_at = ${NEXT_UPDATED_AT}
      WHERE id = ? AND updated_at = ? AND archived_at IS NULL`,
    [...detailValues(details), calendarChanged ? 1 : 0, party.id, party.updatedAt],
  );
  return result.affectedRows === 1;
}

/**
 * Marks a party as changed, for settings kept in other tables. Returns false, changing nothing,
 * if the party was changed since `party` was read. Also makes other changes wait.
 */
export async function touchParty(connection: Connection, party: Party): Promise<boolean> {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE parties SET updated_at = ${NEXT_UPDATED_AT}
      WHERE id = ? AND updated_at = ? AND archived_at IS NULL`,
    [party.id, party.updatedAt],
  );
  return result.affectedRows === 1;
}

/** Returns false, changing nothing, if the party was changed since `party` was read. */
export async function updateTheme(
  database: Database,
  party: Party,
  { template, settings }: Theme,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    `UPDATE parties
        SET theme_template = ?, theme_settings = ?, updated_at = ${NEXT_UPDATED_AT}
      WHERE id = ? AND updated_at = ? AND archived_at IS NULL`,
    [template, JSON.stringify(settings), party.id, party.updatedAt],
  );
  return result.affectedRows === 1;
}

export async function saveFoodSettings(
  database: Database,
  partyId: number,
  { servingStyle, showPotluck }: FoodSettings,
): Promise<void> {
  await database.execute('UPDATE parties SET serving_style = ?, show_potluck = ? WHERE id = ?', [
    servingStyle,
    showPotluck,
    partyId,
  ]);
}

export async function setAskMailingAddress(
  database: Database,
  partyId: number,
  ask: boolean,
): Promise<void> {
  await database.execute('UPDATE parties SET ask_mailing_address = ? WHERE id = ?', [ask, partyId]);
}

/** Opens the vote on the party's date, or stops it and leaves the date as it was. */
export async function setDateVoteOpen(
  database: Database,
  id: number,
  open: boolean,
): Promise<void> {
  await database.execute(
    `UPDATE parties SET date_vote_open = ?, updated_at = ${NEXT_UPDATED_AT} WHERE id = ?`,
    [open, id],
  );
}

/** Gives the party the date that was picked and ends the vote. */
export async function pickPartyDate(
  database: Database,
  id: number,
  { startsAt, endsAt }: Pick<Party, 'startsAt' | 'endsAt'>,
): Promise<void> {
  await database.execute(
    `UPDATE parties SET starts_at = ?, ends_at = ?, date_vote_open = FALSE,
            ics_sequence = ics_sequence + 1, updated_at = ${NEXT_UPDATED_AT}
      WHERE id = ?`,
    [startsAt, endsAt, id],
  );
}

/** Returns false for an archived party. */
export async function setPartyStatus(
  database: Database,
  id: number,
  status: PartyStatus,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    `UPDATE parties SET status = ?, updated_at = ${NEXT_UPDATED_AT}
      WHERE id = ? AND archived_at IS NULL`,
    [status, id],
  );
  return result.affectedRows === 1;
}

/** Returns false if nothing changed. An active party cannot be archived: guests can see it. */
export async function setPartyArchived(
  database: Database,
  id: number,
  archived: boolean,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    archived
      ? `UPDATE parties SET archived_at = UTC_TIMESTAMP(3), updated_at = ${NEXT_UPDATED_AT}
          WHERE id = ? AND archived_at IS NULL AND status <> 'active'`
      : `UPDATE parties SET archived_at = NULL, updated_at = ${NEXT_UPDATED_AT}
          WHERE id = ? AND archived_at IS NOT NULL`,
    [id],
  );
  return result.affectedRows === 1;
}

function copyTitle(title: string): string {
  // Cutting can leave half of an emoji behind, which MySQL would refuse or garble.
  const start = title.slice(0, MAX_TITLE_LENGTH - COPY_SUFFIX.length);
  return `${start.replace(/[\uD800-\uDBFF]$/, '')}${COPY_SUFFIX}`;
}

/**
 * Copies a party's settings, theme, extra details, menu, RSVP questions, email wording and
 * automatic reminders into a new draft and returns its slug. RSVPs start open.
 */
export async function duplicateParty(
  database: Database,
  party: Party,
  adminId: number,
): Promise<string> {
  const copy = await insertParty(
    database,
    {
      ...party,
      title: copyTitle(party.title),
      rsvpDeadlineAt: null,
      rsvpLocked: false,
    },
    adminId,
    party.theme,
  );
  await copyFields(database, party.id, copy.id);
  await copyExtraDetails(database, party.id, copy.id);
  await saveFoodSettings(database, copy.id, party);
  await copyTemplates(database, party.id, copy.id);
  await setAskMailingAddress(database, copy.id, party.askMailingAddress);
  await saveReminders(database, copy.id, await findReminders(database, party.id));
  return copy.slug;
}

/** Newest first. */
export async function listNotes(database: Database, partyId: number): Promise<PartyNote[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT id, admin_id AS adminId, body, created_at AS createdAt, updated_at AS updatedAt
       FROM party_admin_notes WHERE party_id = ? ORDER BY id DESC`,
    [partyId],
  );
  return rows as unknown as PartyNote[];
}

export interface FoundNote {
  id: number;
  body: string;
  createdAt: Date;
  /** Null when the account is gone. */
  author: string | null;
  slug: string;
  partyTitle: string;
  timezone: string;
}

/** Notes of all parties with this text in them or in the party's title, newest first. */
export async function searchNotes(
  database: Database,
  search: string,
  beforeId: number | null,
  limit: number,
): Promise<FoundNote[]> {
  const pattern = containsPattern(search);
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT n.id, n.body, n.created_at AS createdAt, a.display_name AS author,
            p.slug, p.title AS partyTitle, p.timezone
       FROM party_admin_notes n
       JOIN parties p ON p.id = n.party_id
       LEFT JOIN admins a ON a.id = n.admin_id
      WHERE (n.body LIKE ? OR p.title LIKE ?) AND (? IS NULL OR n.id < ?)
      ORDER BY n.id DESC LIMIT ?`,
    [pattern, pattern, beforeId, beforeId, String(limit)],
  );
  return rows as FoundNote[];
}

export async function addNote(
  database: Database,
  partyId: number,
  adminId: number,
  body: string,
): Promise<void> {
  await database.execute(
    `INSERT INTO party_admin_notes (party_id, admin_id, body, created_at, updated_at)
     VALUES (?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [partyId, adminId, body],
  );
}

export async function updateNote(
  database: Database,
  partyId: number,
  noteId: number,
  body: string,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    `UPDATE party_admin_notes SET body = ?, updated_at = UTC_TIMESTAMP(3)
      WHERE id = ? AND party_id = ?`,
    [body, noteId, partyId],
  );
  return result.affectedRows === 1;
}

export async function deleteNote(
  database: Database,
  partyId: number,
  noteId: number,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    'DELETE FROM party_admin_notes WHERE id = ? AND party_id = ?',
    [noteId, partyId],
  );
  return result.affectedRows === 1;
}
