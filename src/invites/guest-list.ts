import type { Party } from '../parties/party.ts';
import type { Dish } from '../rsvp/courses.ts';
import type { RsvpField } from '../rsvp/fields.ts';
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
    .filter((rsvp) => mayBeNamed(visibility, rsvp))
    .flatMap((rsvp) => namesComing(byId.get(rsvp.inviteId), rsvp));
  // With names people agreed to share, a total would reveal that others are coming.
  const total = visibility === 'all_attending_names' ? count : null;
  return { count: total, names: names.sort((a, b) => a.localeCompare(b)) };
}

function mayBeNamed(visibility: Party['guestListVisibility'], rsvp: Rsvp): boolean {
  return visibility === 'all_attending_names' || (visibility === 'opted_in_names' && rsvp.announce);
}

function namesComing(invite: Invite | undefined, rsvp: Rsvp): string[] {
  if (!invite) return [];
  return rsvp.attendees
    .filter((attendee) => attendee.attending)
    .map(({ contactId, name }) => {
      const member = invite.members.find((candidate) => candidate.contactId === contactId);
      return member?.name ?? name ?? `Guest of ${inviteName(invite)}`;
    });
}

/** What guests who said yes are bringing, named only where the guest list would name them. */
export function potluckDishes(
  party: Pick<Party, 'showPotluck' | 'guestListVisibility'>,
  fields: readonly RsvpField[],
  invites: readonly Invite[],
  rsvps: readonly Rsvp[],
): Dish[] {
  const field = fields.find(({ purpose, isHidden }) => purpose === 'potluck' && !isHidden);
  if (!field || !party.showPotluck) return [];
  const byId = new Map(invites.map((invite) => [invite.id, invite]));
  return rsvps.flatMap((rsvp) => {
    const text = rsvp.answers[field.id];
    if (rsvp.response !== 'yes' || typeof text !== 'string') return [];
    const names = mayBeNamed(party.guestListVisibility, rsvp)
      ? namesComing(byId.get(rsvp.inviteId), rsvp)
      : [];
    return [{ text, by: names.join(', ') || null }];
  });
}
