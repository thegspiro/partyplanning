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
import { AFTER_THE_PARTY, NEEDS_A_DATE, type GuestEmailKind } from './templates.ts';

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

/** Whether a party's guests can be sent this now. */
export function canSend(
  kind: GuestEmailKind,
  { status, dateVoteOpen }: Pick<Party, 'status' | 'dateVoteOpen'>,
): boolean {
  if (dateVoteOpen ? NEEDS_A_DATE.has(kind) : kind === 'date_poll') return false;
  return status === 'active' || (status === 'ended' && AFTER_THE_PARTY.has(kind));
}

/** Whether an email about a party that is still to come can be planned for later. */
export function canSchedule(
  kind: GuestEmailKind,
  { status, dateVoteOpen }: Pick<Party, 'status' | 'dateVoteOpen'>,
): boolean {
  if (status === 'ended' || AFTER_THE_PARTY.has(kind)) return false;
  return canSend(kind, { status: 'active', dateVoteOpen });
}

/** Why a planned email cannot go out now, or null when it can. */
export function whyNotSendable(kind: GuestEmailKind, party: Party): string | null {
  if (party.archivedAt !== null) return 'The party was archived.';
  if (canSend(kind, party)) return null;
  if (party.status !== 'active') return 'The party was not on at that time.';
  return party.dateVoteOpen
    ? 'Guests were still voting on the date.'
    : 'The vote on the date was over.';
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
      if (!party || !canSend(message.kind, party) || party.archivedAt !== null) {
        throw new RequestError(
          409,
          party?.status !== 'active'
            ? 'Turn the party on before emailing its guests.'
            : party.dateVoteOpen
              ? 'Pick the date before sending this. Guests are still voting on it.'
              : 'Guests are not voting on the date, so this cannot be sent.',
        );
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
