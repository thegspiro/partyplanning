import type { Party } from '../parties/party.ts';
import type { Rsvp } from '../rsvp/repository.ts';
import { isHeld, type Invite } from './repository.ts';

type CountedRsvp = Pick<Rsvp, 'inviteId' | 'response' | 'attendeeCount'>;

/** Everyone on a yes, plus-ones included. Maybe does not hold a place. */
export function peopleComing(rsvps: readonly CountedRsvp[]): number {
  return rsvps
    .filter(({ response }) => response === 'yes')
    .reduce((total, { attendeeCount }) => total + attendeeCount, 0);
}

/**
 * The most people one invite may say yes for, or null without a maximum. Those who already said
 * yes keep their places, even if the maximum was lowered since.
 */
export function placesFor(
  { maxHeadcount }: Pick<Party, 'maxHeadcount'>,
  rsvps: readonly CountedRsvp[],
  inviteId: number,
): number | null {
  if (maxHeadcount === null) return null;
  const own = rsvps.filter((rsvp) => rsvp.inviteId === inviteId);
  const others = rsvps.filter((rsvp) => rsvp.inviteId !== inviteId);
  return Math.max(maxHeadcount - peopleComing(others), peopleComing(own), 0);
}

export function placesText(places: number): string {
  if (places === 0) return 'The party is full right now, so you cannot say yes.';
  return places === 1 ? 'Only 1 place is left for you.' : `Only ${places} places are left for you.`;
}

export interface Headcount {
  coming: number;
  /** Null without a maximum. */
  placesLeft: number | null;
  overBy: number;
  /** Released invites without a reply, and the most people they could bring. */
  waitingInvites: number;
  waitingPeople: number;
  heldInvites: number;
}

/** Where a party stands, for deciding whether to release second-tier invites. */
export function headcount(
  party: Pick<Party, 'maxHeadcount' | 'defaultPlusOnes'>,
  invites: readonly Invite[],
  rsvps: readonly CountedRsvp[],
): Headcount {
  const replied = new Set(rsvps.map(({ inviteId }) => inviteId));
  const current = invites.filter(({ revokedAt }) => revokedAt === null);
  const waiting = current.filter((invite) => !isHeld(invite) && !replied.has(invite.id));
  const coming = peopleComing(rsvps);
  const max = party.maxHeadcount;
  return {
    coming,
    placesLeft: max === null ? null : Math.max(max - coming, 0),
    overBy: max === null ? 0 : Math.max(coming - max, 0),
    waitingInvites: waiting.length,
    waitingPeople: waiting.reduce(
      (total, { members, plusOnesOverride }) =>
        total + members.length + (plusOnesOverride ?? party.defaultPlusOnes),
      0,
    ),
    heldInvites: current.filter(isHeld).length,
  };
}
