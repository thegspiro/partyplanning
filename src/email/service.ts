import type { Connection, Pool, ResultSetHeader } from 'mysql2/promise';
import type { AdminAuth } from '../admin/auth.ts';
import { isDuplicateKey } from '../db/duplicate-key.ts';
import { inTransaction } from '../db/transaction.ts';
import { RequestError } from '../http/errors.ts';
import { lockGuestList } from '../invites/repository.ts';
import type { Party } from '../parties/party.ts';
import { findPartyById } from '../parties/repository.ts';
import type { EmailOutbox } from './outbox.ts';
import { findRecipients, type Audience, type Recipient } from './recipients.ts';
import type { EmailTemplate } from './render.ts';
import { cancelScheduled } from './scheduled.ts';
import type { GuestEmailKind } from './templates.ts';

export interface Message {
  kind: GuestEmailKind;
  audience: Audience;
  template: EmailTemplate;
  /** Made when the preview was shown, so that sending it twice sends it once. */
  sendKey: string;
}

export interface Batch extends Message {
  /** How many people the preview listed. */
  expected: number;
  /** The scheduled email this was made from, which is then no longer sent by itself. */
  scheduledId: number | null;
}

export type SendResult = 'queued' | 'already_queued' | 'list_changed';

/** Why a party's guests cannot be emailed now, or null when they can. */
export function whyNotSendable(party: Party): string | null {
  if (party.archivedAt !== null) return 'The party was archived.';
  if (party.status !== 'active') return 'The party was not on at that time.';
  return null;
}

/**
 * Queues one email to everyone in an audience, with its audit entry, on the caller's
 * transaction. That must hold the guest list's lock. Returns who gets it.
 */
export async function queueBatch(
  connection: Connection,
  outbox: EmailOutbox,
  recordAudit: AdminAuth['recordAudit'],
  adminId: number,
  { id: partyId, slug }: Party,
  { kind, audience, template, sendKey }: Message,
): Promise<Recipient[]> {
  // Before looking at the audience, which the first press of Send has already changed.
  const [batch] = await connection.execute<ResultSetHeader>(
    `INSERT INTO email_batches (party_id, kind, audience, send_key, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
    [partyId, kind, JSON.stringify(audience), sendKey, adminId],
  );
  const { people } = await findRecipients(connection, partyId, audience);
  for (const { invite, member } of people) {
    await outbox.queueToGuest(connection, {
      partyId,
      inviteId: invite.id,
      contactId: member.contactId,
      kind,
      batchId: batch.insertId,
      ...template,
    });
  }
  await recordAudit(connection, {
    adminId,
    action: 'email.send',
    entityType: 'party',
    entityId: partyId,
    details: { slug, kind, audience: audience.who, people: people.length },
  });
  return people;
}

/** Sends an email an admin has just previewed. */
export async function sendBatch(
  pool: Pool,
  outbox: EmailOutbox,
  recordAudit: AdminAuth['recordAudit'],
  adminId: number,
  { id: partyId }: Party,
  { expected, scheduledId, ...message }: Batch,
): Promise<SendResult> {
  try {
    return await inTransaction<SendResult>(pool, async (connection) => {
      await lockGuestList(connection, partyId);
      const party = await findPartyById(connection, partyId);
      if (party === null || whyNotSendable(party) !== null) {
        throw new RequestError(409, 'Turn the party on before emailing its guests.');
      }
      const people = await queueBatch(connection, outbox, recordAudit, adminId, party, message);
      if (people.length !== expected || people.length === 0) throw new ListChanged();
      if (scheduledId !== null && !(await cancelScheduled(connection, partyId, scheduledId))) {
        throw new RequestError(409, NOT_WAITING);
      }
      return 'queued';
    });
  } catch (error) {
    if (error instanceof ListChanged) return 'list_changed';
    if (isDuplicateKey(error)) return 'already_queued';
    throw error;
  }
}

/** For an admin who still had a scheduled email open. */
export const NOT_WAITING = 'This scheduled email was already sent or stopped.';

/** Rolls the batch back. */
class ListChanged extends Error {}
