import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Audience } from './recipients.ts';
import type { EmailTemplate } from './render.ts';
import type { GuestEmailKind } from './templates.ts';

type Database = Pool | Connection;

export interface ScheduledEmail {
  id: number;
  partyId: number;
  kind: GuestEmailKind;
  /** Looked up when it is sent, so guests added or replying before then count. */
  audience: Audience;
  template: EmailTemplate;
  sendAt: Date;
  sendKey: string;
  status: 'waiting' | 'sent' | 'failed' | 'cancelled';
  /** How many people it went to, once sent. */
  people: number | null;
  problem: string | null;
  createdBy: number;
}

export type NewScheduledEmail = Pick<
  ScheduledEmail,
  'partyId' | 'kind' | 'audience' | 'template' | 'sendAt' | 'sendKey' | 'createdBy'
>;

async function loadScheduled(
  database: Database,
  where: string,
  values: (number | string)[],
): Promise<ScheduledEmail[]> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT id, party_id AS partyId, kind, audience, subject, body_md AS bodyMd, send_at AS sendAt,
            send_key AS sendKey, status, people, problem, created_by AS createdBy
       FROM scheduled_emails WHERE ${where}`,
    values,
  );
  return rows.map(({ subject, bodyMd, ...row }) => ({
    ...(row as Omit<ScheduledEmail, 'template'>),
    template: { subject: subject as string, bodyMd: bodyMd as string },
  }));
}

/** A party's emails that still have to go out, and those that went to nobody, soonest first. */
export function listScheduled(database: Database, partyId: number): Promise<ScheduledEmail[]> {
  return loadScheduled(
    database,
    `party_id = ? AND (status IN ('waiting', 'failed') OR (status = 'sent' AND people = 0))
     ORDER BY send_at, id`,
    [partyId],
  );
}

/** Finds an email of this party that is still waiting. */
export async function findScheduled(
  database: Database,
  partyId: number,
  id: number,
): Promise<ScheduledEmail | null> {
  const where = "party_id = ? AND id = ? AND status = 'waiting'";
  return (await loadScheduled(database, where, [partyId, id]))[0] ?? null;
}

/** The same, but nobody else can change it until the end of the transaction. */
export async function lockScheduled(
  connection: Connection,
  partyId: number,
  id: number,
): Promise<ScheduledEmail | null> {
  const where = "party_id = ? AND id = ? AND status = 'waiting' FOR UPDATE";
  return (await loadScheduled(connection, where, [partyId, id]))[0] ?? null;
}

export async function addScheduled(database: Database, email: NewScheduledEmail): Promise<void> {
  await database.execute(
    `INSERT INTO scheduled_emails
       (party_id, kind, audience, subject, body_md, send_at, send_key, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
    [
      email.partyId,
      email.kind,
      JSON.stringify(email.audience),
      email.template.subject,
      email.template.bodyMd,
      email.sendAt,
      email.sendKey,
      email.createdBy,
    ],
  );
}

/** Returns false, changing nothing, if it is no longer waiting. */
export async function changeScheduled(
  database: Database,
  partyId: number,
  id: number,
  { audience, template, sendAt }: Pick<ScheduledEmail, 'audience' | 'template' | 'sendAt'>,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    `UPDATE scheduled_emails SET audience = ?, subject = ?, body_md = ?, send_at = ?
      WHERE party_id = ? AND id = ? AND status = 'waiting'`,
    [JSON.stringify(audience), template.subject, template.bodyMd, sendAt, partyId, id],
  );
  return result.affectedRows === 1;
}

/** Returns false if it was no longer waiting. */
export async function cancelScheduled(
  database: Database,
  partyId: number,
  id: number,
): Promise<boolean> {
  const [result] = await database.execute<ResultSetHeader>(
    `UPDATE scheduled_emails SET status = 'cancelled', finished_at = UTC_TIMESTAMP(3)
      WHERE party_id = ? AND id = ? AND status = 'waiting'`,
    [partyId, id],
  );
  return result.affectedRows === 1;
}

export async function finishScheduled(
  database: Database,
  id: number,
  result: { status: 'sent'; people: number } | { status: 'failed'; problem: string },
): Promise<void> {
  await database.execute(
    `UPDATE scheduled_emails SET status = ?, people = ?, problem = ?,
            finished_at = UTC_TIMESTAMP(3)
      WHERE id = ?`,
    [
      result.status,
      result.status === 'sent' ? result.people : null,
      result.status === 'failed' ? result.problem : null,
      id,
    ],
  );
}
