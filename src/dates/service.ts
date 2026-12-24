import type { Pool } from 'mysql2/promise';
import { inTransaction } from '../db/transaction.ts';
import { isHeld, lockGuestList, lockInvite, type Invite } from '../invites/repository.ts';
import { findPartyById } from '../parties/repository.ts';
import { parseVotes } from './poll.ts';
import { listDateOptions, saveDateVotes } from './repository.ts';

export type VoteResult =
  | { outcome: 'saved' }
  /** The date was picked, or the vote stopped, while the page was open. */
  | { outcome: 'closed' }
  /** The invite or party was taken away while the page was open. */
  | { outcome: 'gone' }
  | { outcome: 'invalid'; errors: Record<string, string> };

/** Checks and saves a guest's votes, replacing earlier ones. */
export function submitVotes(
  pool: Pool,
  { id, partyId }: Pick<Invite, 'id' | 'partyId'>,
  body: Record<string, unknown>,
): Promise<VoteResult> {
  return inTransaction(pool, async (connection): Promise<VoteResult> => {
    // First, as in every change to a party's guests, so none of them can block each other.
    await lockGuestList(connection, partyId);
    const invite = await lockInvite(connection, partyId, id);
    const party = await findPartyById(connection, partyId);
    if (!invite || !party || invite.revokedAt !== null || isHeld(invite)) {
      return { outcome: 'gone' };
    }
    if (party.status !== 'active') return { outcome: 'gone' };
    if (!party.dateVoteOpen) return { outcome: 'closed' };
    const parsed = parseVotes(await listDateOptions(connection, partyId), body);
    if (!parsed.ok) return { outcome: 'invalid', errors: parsed.errors };
    await saveDateVotes(connection, id, parsed.votes);
    return { outcome: 'saved' };
  });
}
