import type { Connection, RowDataPacket } from 'mysql2/promise';
import type { Invite } from '../invites/repository.ts';
import type { Party } from '../parties/party.ts';
import type { EmailOutbox } from './outbox.ts';
import { findTemplate } from './templates.ts';

/** Per invite and day, so nobody can use a link to flood its guests or use up the daily limit. */
const MAX_PER_DAY = 5;

/**
 * Emails everyone on an invite what was just replied, on the caller's transaction. The reply is
 * filled in when the email is sent, so a confirmation that is still waiting is replaced.
 */
export async function queueConfirmation(
  connection: Connection,
  outbox: EmailOutbox,
  party: Pick<Party, 'id'>,
  invite: Pick<Invite, 'id' | 'members'>,
): Promise<void> {
  if (!outbox.enabled) return;
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS sent FROM email_messages
      WHERE invite_id = ? AND kind = 'confirmation' AND status IN ('sending', 'sent')
        AND queued_at > UTC_TIMESTAMP(3) - INTERVAL 1 DAY
      GROUP BY contact_id ORDER BY sent DESC LIMIT 1`,
    [invite.id],
  );
  if (((rows[0]?.['sent'] as number | undefined) ?? 0) >= MAX_PER_DAY) return;
  await connection.execute(
    `UPDATE email_messages SET status = 'cancelled', last_error = 'A newer reply replaced it.'
      WHERE invite_id = ? AND kind = 'confirmation' AND status = 'queued'`,
    [invite.id],
  );
  const template = await findTemplate(connection, party.id, 'confirmation');
  for (const { contactId } of invite.members) {
    await outbox.queueToGuest(connection, {
      partyId: party.id,
      inviteId: invite.id,
      contactId,
      kind: 'confirmation',
      ...template,
    });
  }
}
