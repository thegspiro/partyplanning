import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { localToUtc, utcToLocal } from '../party-time.ts';
import type { DateAnswer, DateOption, DateVote, NewDate } from './poll.ts';

type Database = Pool | Connection;

/** Earliest first. */
export async function listDateOptions(database: Database, partyId: number): Promise<DateOption[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT id, starts_at AS startsAt, ends_at AS endsAt FROM party_date_options
      WHERE party_id = ? ORDER BY starts_at, id`,
    [partyId],
  );
  return rows as unknown as DateOption[];
}

export async function insertDateOption(
  database: Database,
  partyId: number,
  { startsAt, endsAt }: NewDate,
): Promise<number> {
  const [result] = await database.execute<ResultSetHeader>(
    `INSERT INTO party_date_options (party_id, starts_at, ends_at, created_at)
     VALUES (?, ?, ?, UTC_TIMESTAMP(3))`,
    [partyId, startsAt, endsAt],
  );
  return result.insertId;
}

/** Also removes the votes for it. */
export async function deleteDateOption(database: Database, id: number): Promise<void> {
  await database.execute('DELETE FROM party_date_options WHERE id = ?', [id]);
}

/** Keeps the suggested dates at the same time of day when the party moves to another zone. */
export async function moveDateOptions(
  database: Database,
  partyId: number,
  from: string,
  to: string,
): Promise<void> {
  const move = (at: Date) => localToUtc(utcToLocal(at, from), to) ?? at;
  for (const { id, startsAt, endsAt } of await listDateOptions(database, partyId)) {
    await database.execute(
      'UPDATE party_date_options SET starts_at = ?, ends_at = ? WHERE id = ?',
      [move(startsAt), endsAt && move(endsAt), id],
    );
  }
}

/** Every vote for a party's dates, revoked invites included, in the order of the invites. */
export async function listDateVotes(database: Database, partyId: number): Promise<DateVote[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT v.invite_id AS inviteId, v.option_id AS optionId, v.answer
       FROM party_date_votes v JOIN party_date_options o ON o.id = v.option_id
      WHERE o.party_id = ? ORDER BY v.invite_id, v.option_id`,
    [partyId],
  );
  return rows as unknown as DateVote[];
}

/** Invites that have an answer for every date there is now. */
export async function votedInviteIds(database: Database, partyId: number): Promise<Set<number>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT v.invite_id AS id
       FROM party_date_votes v JOIN party_date_options o ON o.id = v.option_id
      WHERE o.party_id = ? GROUP BY v.invite_id
     HAVING COUNT(*) = (SELECT COUNT(*) FROM party_date_options WHERE party_id = ?)`,
    [partyId, partyId],
  );
  return new Set(rows.map((row) => row['id'] as number));
}

/** Votes of one invite, by date. */
export async function findDateVotes(
  database: Database,
  inviteId: number,
): Promise<Map<number, DateAnswer>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    'SELECT option_id AS optionId, answer FROM party_date_votes WHERE invite_id = ?',
    [inviteId],
  );
  return new Map(rows.map((row) => [row['optionId'] as number, row['answer'] as DateAnswer]));
}

export async function saveDateVotes(
  connection: Connection,
  inviteId: number,
  votes: ReadonlyMap<number, DateAnswer>,
): Promise<void> {
  for (const [optionId, answer] of votes) {
    await connection.execute(
      `INSERT INTO party_date_votes (invite_id, option_id, answer, updated_at)
       VALUES (?, ?, ?, UTC_TIMESTAMP(3)) AS new
       ON DUPLICATE KEY UPDATE answer = new.answer, updated_at = new.updated_at`,
      [inviteId, optionId, answer],
    );
  }
}
