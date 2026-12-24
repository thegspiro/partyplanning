import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';

type Database = Pool | Connection;

/** Messages written for single invites, by invite id. */
export async function listNotes(database: Database, partyId: number): Promise<Map<number, string>> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT n.invite_id AS inviteId, n.body_md AS body
       FROM thank_you_notes n JOIN invites i ON i.id = n.invite_id
      WHERE i.party_id = ?`,
    [partyId],
  );
  return new Map(rows.map((row) => [row['inviteId'] as number, row['body'] as string]));
}

export async function saveNote(
  database: Database,
  adminId: number,
  inviteId: number,
  body: string,
): Promise<void> {
  await database.execute(
    `INSERT INTO thank_you_notes (invite_id, body_md, updated_at, updated_by)
     VALUES (?, ?, UTC_TIMESTAMP(3), ?) AS new
     ON DUPLICATE KEY UPDATE body_md = new.body_md, updated_at = new.updated_at,
       updated_by = new.updated_by`,
    [inviteId, body, adminId],
  );
}

/** Goes back to the party's message. */
export async function deleteNote(database: Database, inviteId: number): Promise<void> {
  await database.execute('DELETE FROM thank_you_notes WHERE invite_id = ?', [inviteId]);
}

/** Whether an invite's attendance is marked or it has its own thank-you message. */
export async function hasFollowUp(database: Database, inviteId: number): Promise<boolean> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT EXISTS (SELECT 1 FROM attendance WHERE invite_id = ?)
         OR EXISTS (SELECT 1 FROM thank_you_notes WHERE invite_id = ?) AS found`,
    [inviteId, inviteId],
  );
  return Boolean(rows[0]?.['found']);
}
