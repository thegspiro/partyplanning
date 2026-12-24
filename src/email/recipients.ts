import type { Connection, Pool } from 'mysql2/promise';
import { votedInviteIds } from '../dates/repository.ts';
import { isHeld, listInvites, type Invite, type InviteMember } from '../invites/repository.ts';
import { listRsvps, type Rsvp } from '../rsvp/repository.ts';
import { alreadyEmailed } from './messages.ts';

/** Who an email goes to. Revoked invites and ones waiting to be released are never included. */
export const AUDIENCES = {
  new: 'Guests who have not been sent an invitation yet',
  not_voted: 'Guests who have not voted on every date yet',
  waiting: 'Guests who have not replied yet',
  yes: 'Guests who said yes',
  maybe: 'Guests who said maybe',
  attending: 'Guests who are coming',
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
  rsvp: Rsvp | null;
}

export interface Recipients {
  people: Recipient[];
  /** People who would be included if their contact had an email address. */
  withoutAddress: Recipient[];
}

/** Whether this person is coming. Someone can say yes for a household and leave a member out. */
export function isAttending(rsvp: Rsvp | null, contactId: number): boolean {
  return (
    rsvp?.response === 'yes' &&
    !rsvp.attendees.some((attendee) => attendee.contactId === contactId && !attendee.attending)
  );
}

export async function findRecipients(
  database: Pool | Connection,
  partyId: number,
  { who, inviteId }: Audience,
): Promise<Recipients> {
  const invites = (await listInvites(database, partyId)).filter(
    (invite) => invite.revokedAt === null && !isHeld(invite),
  );
  const rsvps = new Map((await listRsvps(database, partyId)).map((rsvp) => [rsvp.inviteId, rsvp]));
  const invited = await alreadyEmailed(database, partyId, 'invite');
  const voted = await votedInviteIds(database, partyId);
  const included = (invite: Invite, member: InviteMember): boolean => {
    const reply = rsvps.get(invite.id)?.response;
    switch (who) {
      case 'all':
        return true;
      case 'one':
        return invite.id === inviteId;
      case 'new':
        return !invited.has(member.contactId) && invite.linkSentAt === null;
      case 'not_voted':
        return !voted.has(invite.id);
      case 'waiting':
        return reply === undefined;
      case 'yes':
      case 'maybe':
        return reply === who;
      case 'attending':
        return isAttending(rsvps.get(invite.id) ?? null, member.contactId);
    }
  };
  const everyone = invites.flatMap((invite) =>
    invite.members
      .filter((member) => included(invite, member))
      .map((member) => {
        const rsvp = rsvps.get(invite.id) ?? null;
        return { invite, member, rsvp, saidYes: rsvp?.response === 'yes' };
      }),
  );
  return {
    people: everyone.filter(({ member }) => member.email !== null),
    withoutAddress: everyone.filter(({ member }) => member.email === null),
  };
}
