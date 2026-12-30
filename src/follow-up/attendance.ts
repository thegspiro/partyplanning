import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import { isHeld, listInvites, type Invite } from '../invites/repository.ts';
import { listRsvps, type Rsvp } from '../rsvp/repository.ts';

type Database = Pool | Connection;

/** How many people really came, by invite id. No entry means nobody marked it yet. */
export async function listAttendance(
  database: Database,
  partyId: number,
): Promise<Map<number, number>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT a.invite_id AS inviteId, a.attended_count AS came
       FROM attendance a JOIN invites i ON i.id = a.invite_id
      WHERE i.party_id = ?`,
    [partyId],
  );
  return new Map(rows.map((row) => [row['inviteId'] as number, row['came'] as number]));
}

export interface AttendanceMark {
  came: number;
  at: Date;
  /** The name of the admin who marked it last. */
  by: string;
}

/** Who marked one invite last, and when. Null means nobody marked it yet. */
export async function findAttendance(
  database: Database,
  inviteId: number,
): Promise<AttendanceMark | null> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT a.attended_count AS came, a.checked_in_at AS at, d.display_name AS \`by\`
       FROM attendance a JOIN admins d ON d.id = a.checked_in_by
      WHERE a.invite_id = ?`,
    [inviteId],
  );
  return (rows[0] as AttendanceMark | undefined) ?? null;
}

/** Null takes the mark away. */
export async function setAttendance(
  database: Database,
  adminId: number,
  inviteId: number,
  came: number | null,
): Promise<void> {
  if (came === null) {
    await database.execute('DELETE FROM attendance WHERE invite_id = ?', [inviteId]);
    return;
  }
  await database.execute(
    `INSERT INTO attendance (invite_id, attended_count, checked_in_at, checked_in_by)
     VALUES (?, ?, UTC_TIMESTAMP(3), ?) AS new
     ON DUPLICATE KEY UPDATE attended_count = new.attended_count,
       checked_in_at = new.checked_in_at, checked_in_by = new.checked_in_by`,
    [inviteId, came, adminId],
  );
}

export interface Guest {
  invite: Invite;
  rsvp: Rsvp | null;
  /** Null when nobody marked it yet. */
  came: number | null;
}

/** Whether the link of an invite works. Only those guests can be marked. */
export function isGuest(invite: Pick<Invite, 'revokedAt' | 'tier' | 'releasedAt'>): boolean {
  return invite.revokedAt === null && !isHeld(invite);
}

/** Every invite whose link works, with what its guests said and did. */
export async function listGuests(database: Database, partyId: number): Promise<Guest[]> {
  const invites = await listInvites(database, partyId);
  const rsvps = new Map((await listRsvps(database, partyId)).map((rsvp) => [rsvp.inviteId, rsvp]));
  const attendance = await listAttendance(database, partyId);
  return invites.filter(isGuest).map((invite) => ({
    invite,
    rsvp: rsvps.get(invite.id) ?? null,
    came: attendance.get(invite.id) ?? null,
  }));
}

/** How many people of an invite said they would come. */
export function expected({ rsvp }: Pick<Guest, 'rsvp'>): number {
  return rsvp?.response === 'yes' ? rsvp.attendeeCount : 0;
}
