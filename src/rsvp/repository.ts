import { randomBytes } from 'node:crypto';
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  BUILTIN_FIELDS,
  type AnswerValue,
  type FieldSettings,
  type NewField,
  type RsvpField,
} from './fields.ts';
import type { Answers, Attendee, RsvpContent } from './form.ts';

type Database = Pool | Connection;

/** Every question of a party, hidden ones included, in form order. */
export async function listFields(database: Database, partyId: number): Promise<RsvpField[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT id, field_key AS \`key\`, label, help_text AS helpText, type, options, required, scope,
            is_builtin AS isBuiltin, is_hidden AS isHidden
       FROM rsvp_fields WHERE party_id = ? ORDER BY sort_order, id`,
    [partyId],
  );
  return rows.map((row) => ({
    ...(row as unknown as RsvpField),
    required: Boolean(row['required']),
    isBuiltin: Boolean(row['isBuiltin']),
    isHidden: Boolean(row['isHidden']),
  }));
}

const NEXT_SORT_ORDER = `
  (SELECT COALESCE(MAX(f.sort_order), 0) + 1 FROM rsvp_fields f WHERE f.party_id = ?)`;

/** Gives a new party the questions every party starts with. */
export async function addBuiltinFields(database: Database, partyId: number): Promise<void> {
  for (const [index, { key, label }] of BUILTIN_FIELDS.entries()) {
    await database.execute(
      `INSERT INTO rsvp_fields
         (party_id, field_key, label, type, options, scope, sort_order, is_builtin, created_at)
       VALUES (?, ?, ?, 'textarea', JSON_OBJECT(), 'each_attendee', ?, TRUE, UTC_TIMESTAMP(3))`,
      [partyId, key, label, index + 1],
    );
  }
}

/** Gives a new party the questions of another one, instead of the usual ones. */
export async function copyFields(
  database: Database,
  fromPartyId: number,
  toPartyId: number,
): Promise<void> {
  await database.execute(
    `INSERT INTO rsvp_fields
       (party_id, field_key, label, help_text, type, options, required, scope, sort_order,
        is_builtin, is_hidden, created_at)
     SELECT ?, field_key, label, help_text, type, options, required, scope, sort_order,
            is_builtin, is_hidden, UTC_TIMESTAMP(3)
       FROM rsvp_fields WHERE party_id = ?`,
    [toPartyId, fromPartyId],
  );
}

export async function insertField(
  database: Database,
  partyId: number,
  field: NewField,
): Promise<number> {
  const [result] = await database.execute<ResultSetHeader>(
    `INSERT INTO rsvp_fields
       (party_id, field_key, label, help_text, type, options, required, scope, sort_order, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_SORT_ORDER}, UTC_TIMESTAMP(3))`,
    [
      partyId,
      `f${randomBytes(6).toString('hex')}`,
      field.label,
      field.helpText,
      field.type,
      JSON.stringify(field.options),
      field.required,
      field.scope,
      partyId,
    ],
  );
  return result.insertId;
}

export async function updateField(
  database: Database,
  fieldId: number,
  { label, helpText, required, options }: FieldSettings,
): Promise<void> {
  await database.execute(
    'UPDATE rsvp_fields SET label = ?, help_text = ?, required = ?, options = ? WHERE id = ?',
    [label, helpText, required, JSON.stringify(options), fieldId],
  );
}

export async function setFieldHidden(
  database: Database,
  fieldId: number,
  hidden: boolean,
): Promise<void> {
  await database.execute('UPDATE rsvp_fields SET is_hidden = ? WHERE id = ?', [hidden, fieldId]);
}

/** Saves the order of a party's questions. */
export async function orderFields(database: Database, fieldIds: readonly number[]): Promise<void> {
  for (const [index, id] of fieldIds.entries()) {
    await database.execute('UPDATE rsvp_fields SET sort_order = ? WHERE id = ?', [index + 1, id]);
  }
}

export interface Rsvp extends RsvpContent {
  id: number;
  inviteId: number;
  attendeeCount: number;
  firstSubmittedAt: Date;
  updatedAt: Date;
  version: number;
}

/** The RSVPs of a whole party, or of one invite. */
async function loadRsvps(database: Database, where: string, id: number): Promise<Rsvp[]> {
  const from = 'FROM rsvps r JOIN invites i ON i.id = r.invite_id';
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT r.id, r.invite_id AS inviteId, r.response, r.attendee_count AS attendeeCount,
            r.announce_attendance AS announce, r.message_to_host AS message,
            r.first_submitted_at AS firstSubmittedAt, r.updated_at AS updatedAt, r.version
       ${from} WHERE ${where} ORDER BY r.id`,
    [id],
  );
  if (rows.length === 0) return [];
  const [people] = await database.execute<RowDataPacket[]>(
    `SELECT a.id, a.rsvp_id AS rsvpId, a.contact_id AS contactId, a.name, a.attending
       ${from} JOIN rsvp_attendees a ON a.rsvp_id = r.id
      WHERE ${where} ORDER BY a.rsvp_id, a.sort_order`,
    [id],
  );
  const [answers] = await database.execute<RowDataPacket[]>(
    `SELECT n.rsvp_id AS rsvpId, n.attendee_id AS attendeeId, n.field_id AS fieldId, n.value
       ${from} JOIN rsvp_answers n ON n.rsvp_id = r.id
      WHERE ${where}`,
    [id],
  );

  const rsvps = new Map<number, Rsvp>();
  for (const row of rows) {
    const rsvp = row as unknown as Rsvp;
    rsvps.set(rsvp.id, {
      ...rsvp,
      announce: Boolean(row['announce']),
      attendees: [],
      answers: {},
    });
  }
  const attendees = new Map<number, Attendee>();
  for (const row of people) {
    const attendee: Attendee = {
      contactId: row['contactId'] as number | null,
      name: row['name'] as string | null,
      attending: Boolean(row['attending']),
      answers: {},
    };
    attendees.set(row['id'] as number, attendee);
    rsvps.get(row['rsvpId'] as number)?.attendees.push(attendee);
  }
  for (const row of answers) {
    const attendeeId = row['attendeeId'] as number | null;
    const owner =
      attendeeId === null ? rsvps.get(row['rsvpId'] as number) : attendees.get(attendeeId);
    if (owner) owner.answers[String(row['fieldId'])] = row['value'] as AnswerValue;
  }
  return [...rsvps.values()];
}

export async function findRsvp(database: Database, inviteId: number): Promise<Rsvp | null> {
  return (await loadRsvps(database, 'i.id = ?', inviteId))[0] ?? null;
}

/** RSVPs of a party's invites that are not revoked. */
export function listRsvps(database: Database, partyId: number): Promise<Rsvp[]> {
  return loadRsvps(database, 'i.party_id = ? AND i.revoked_at IS NULL', partyId);
}

/**
 * Saves a first RSVP or replaces the previous one, and returns its id. The caller holds the
 * lock on the invite.
 */
export async function saveRsvp(
  connection: Connection,
  inviteId: number,
  previous: Rsvp | null,
  content: RsvpContent,
): Promise<number> {
  const count = content.attendees.filter((attendee) => attendee.attending).length;
  const values = [content.response, count, content.announce, content.message];
  let id: number;
  if (previous === null) {
    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO rsvps
         (response, attendee_count, announce_attendance, message_to_host, invite_id,
          first_submitted_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 1)`,
      [...values, inviteId],
    );
    id = result.insertId;
  } else {
    id = previous.id;
    await connection.execute(
      `UPDATE rsvps
          SET response = ?, attendee_count = ?, announce_attendance = ?, message_to_host = ?,
              updated_at = UTC_TIMESTAMP(3), version = version + 1
        WHERE id = ?`,
      [...values, id],
    );
    await connection.execute('DELETE FROM rsvp_answers WHERE rsvp_id = ?', [id]);
    await connection.execute('DELETE FROM rsvp_attendees WHERE rsvp_id = ?', [id]);
  }
  for (const [index, attendee] of content.attendees.entries()) {
    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO rsvp_attendees (rsvp_id, contact_id, is_plus_one, name, attending, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        id,
        attendee.contactId,
        attendee.contactId === null,
        attendee.name,
        attendee.attending,
        index + 1,
      ],
    );
    await insertAnswers(connection, id, result.insertId, attendee.answers);
  }
  await insertAnswers(connection, id, null, content.answers);
  return id;
}

async function insertAnswers(
  connection: Connection,
  rsvpId: number,
  attendeeId: number | null,
  answers: Answers,
): Promise<void> {
  for (const [fieldId, value] of Object.entries(answers)) {
    await connection.execute(
      'INSERT INTO rsvp_answers (rsvp_id, attendee_id, field_id, value) VALUES (?, ?, ?, ?)',
      [rsvpId, attendeeId, fieldId, JSON.stringify(value)],
    );
  }
}

/** One saved version of an RSVP, readable even after questions or contacts change. */
export interface RsvpSnapshot {
  response: RsvpContent['response'];
  announce: boolean;
  message: string | null;
  answers: SnapshotAnswer[];
  attendees: { name: string; attending: boolean; answers: SnapshotAnswer[] }[];
}

export interface SnapshotAnswer {
  question: string;
  /** As text, for example Yes or a list of choices. */
  answer: string;
}

export interface RsvpChange {
  id: number;
  snapshot: RsvpSnapshot;
  changedAt: Date;
  changedBy: 'guest' | 'admin';
  /** Null for a guest's own change. */
  adminName: string | null;
}

export async function addHistory(
  connection: Connection,
  rsvpId: number,
  snapshot: RsvpSnapshot,
  adminId: number | null,
): Promise<void> {
  await connection.execute(
    `INSERT INTO rsvp_history (rsvp_id, snapshot, changed_at, changed_by, admin_id)
     VALUES (?, ?, UTC_TIMESTAMP(3), ?, ?)`,
    [rsvpId, JSON.stringify(snapshot), adminId === null ? 'guest' : 'admin', adminId],
  );
}

/** Newest first. */
export async function listHistory(database: Database, inviteId: number): Promise<RsvpChange[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT h.id, h.snapshot, h.changed_at AS changedAt, h.changed_by AS changedBy,
            a.display_name AS adminName
       FROM rsvp_history h
       JOIN rsvps r ON r.id = h.rsvp_id
       LEFT JOIN admins a ON a.id = h.admin_id
      WHERE r.invite_id = ? ORDER BY h.id DESC`,
    [inviteId],
  );
  return rows as unknown as RsvpChange[];
}
