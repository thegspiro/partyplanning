import type { Connection, Pool } from 'mysql2/promise';
import { isHeld, listInvites, type Invite, type InviteMember } from '../invites/repository.ts';
import { listRsvps } from '../rsvp/repository.ts';
import { alreadyEmailed } from './messages.ts';

/** Who an email goes to. Revoked invites and ones waiting to be released are never included. */
export const AUDIENCES = {
  new: 'Guests who have not been sent an invitation yet',
  waiting: 'Guests who have not replied yet',
  yes: 'Guests who said yes',
  maybe: 'Guests who said maybe',
  all: 'Every guest',
  one: 'Only this invite',
} as const;
export type AudienceName = keyof typeof AUDIENCES;

export interface Audience {
  who: AudienceName;
  /** For "one". */
  inviteId: number | null;
}

export interface Recipient {
  invite: Invite;
  member: InviteMember;
  saidYes: boolean;
}

export interface Recipients {
  people: Recipient[];
  /** People who would be included if their contact had an email address. */
  withoutAddress: Recipient[];
}

export async function findRecipients(
  database: Pool | Connection,
  partyId: number,
  { who, inviteId }: Audience,
): Promise<Recipients> {
  const invites = (await listInvites(database, partyId)).filter(
    (invite) => invite.revokedAt === null && !isHeld(invite),
  );
  const replies = new Map(
    (await listRsvps(database, partyId)).map((rsvp) => [rsvp.inviteId, rsvp.response]),
  );
  const invited = await alreadyEmailed(database, partyId, 'invite');
  const included = (invite: Invite, member: InviteMember): boolean => {
    const reply = replies.get(invite.id);
    switch (who) {
      case 'all':
        return true;
      case 'one':
        return invite.id === inviteId;
      case 'new':
        return !invited.has(member.contactId) && invite.linkSentAt === null;
      case 'waiting':
        return reply === undefined;
      case 'yes':
      case 'maybe':
        return reply === who;
    }
  };
  const everyone = invites.flatMap((invite) =>
    invite.members
      .filter((member) => included(invite, member))
      .map((member) => ({ invite, member, saidYes: replies.get(invite.id) === 'yes' })),
  );
  return {
    people: everyone.filter(({ member }) => member.email !== null),
    withoutAddress: everyone.filter(({ member }) => member.email === null),
  };
}
