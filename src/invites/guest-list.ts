import type { Party } from '../parties/party.ts';
import type { Rsvp } from '../rsvp/repository.ts';
import { inviteName, type Invite } from './repository.ts';

export interface GuestList {
  /** How many people are coming, when the party shows it. */
  count: number | null;
  names: string[];
}

/** What other guests may see of who is coming. Null means the party shows nothing. */
export function guestList(
  visibility: Party['guestListVisibility'],
  invites: readonly Invite[],
  rsvps: readonly Rsvp[],
): GuestList | null {
  if (visibility === 'hidden') return null;
  const coming = rsvps.filter((rsvp) => rsvp.response === 'yes');
  const count = coming.reduce((total, rsvp) => total + rsvp.attendeeCount, 0);
  if (visibility === 'count_only') return { count, names: [] };

  const byId = new Map(invites.map((invite) => [invite.id, invite]));
  const names = coming
    .filter((rsvp) => visibility === 'all_attending_names' || rsvp.announce)
    .flatMap((rsvp) => {
      const invite = byId.get(rsvp.inviteId);
      if (!invite) return [];
      return rsvp.attendees
        .filter((attendee) => attendee.attending)
        .map(({ contactId, name }) => {
          const member = invite.members.find((candidate) => candidate.contactId === contactId);
          return member?.name ?? name ?? `Guest of ${inviteName(invite)}`;
        });
    });
  // With names people agreed to share, a total would reveal that others are coming.
  const total = visibility === 'all_attending_names' ? count : null;
  return { count: total, names: names.sort((a, b) => a.localeCompare(b)) };
}
