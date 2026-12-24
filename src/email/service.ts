import type { Pool, ResultSetHeader } from 'mysql2/promise';
import type { AdminAuth } from '../admin/auth.ts';
import { isDuplicateKey } from '../db/duplicate-key.ts';
import { inTransaction } from '../db/transaction.ts';
import { RequestError } from '../http/errors.ts';
import { lockGuestList } from '../invites/repository.ts';
import type { Party } from '../parties/party.ts';
import { findPartyById } from '../parties/repository.ts';
import type { EmailOutbox } from './outbox.ts';
import { findRecipients, type Audience } from './recipients.ts';
import type { EmailTemplate } from './render.ts';
import { AFTER_THE_PARTY, NEEDS_A_DATE, type GuestEmailKind } from './templates.ts';

export interface Batch {
  kind: GuestEmailKind;
  audience: Audience;
  template: EmailTemplate;
  /** Made when the preview was shown, so that sending it twice sends it once. */
  sendKey: string;
  /** How many people the preview listed. */
  expected: number;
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

/** Queues one email to everyone in an audience, with its audit entry. */
export async function sendBatch(
  pool: Pool,
  outbox: EmailOutbox,
  recordAudit: AdminAuth['recordAudit'],
  adminId: number,
  { id: partyId, slug }: Party,
  { kind, audience, template, sendKey, expected }: Batch,
): Promise<SendResult> {
  try {
    return await inTransaction<SendResult>(pool, async (connection) => {
      await lockGuestList(connection, partyId);
      const party = await findPartyById(connection, partyId);
      if (!party || !canSend(kind, party) || party.archivedAt !== null) {
        throw new RequestError(
          409,
          party?.status !== 'active'
            ? 'Turn the party on before emailing its guests.'
            : party.dateVoteOpen
              ? 'Pick the date before sending this. Guests are still voting on it.'
              : 'Guests are not voting on the date, so this cannot be sent.',
        );
      }
      // Before looking at the audience, which the first press of Send has already changed.
      const [batch] = await connection.execute<ResultSetHeader>(
        `INSERT INTO email_batches (party_id, kind, audience, send_key, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
        [partyId, kind, JSON.stringify(audience), sendKey, adminId],
      );
      const { people } = await findRecipients(connection, partyId, audience);
      if (people.length !== expected || people.length === 0) throw new ListChanged();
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
      return 'queued';
    });
  } catch (error) {
    if (error instanceof ListChanged) return 'list_changed';
    if (isDuplicateKey(error)) return 'already_queued';
    throw error;
  }
}

/** Rolls the batch back. */
class ListChanged extends Error {}
