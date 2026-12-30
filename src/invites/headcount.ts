import type { Party } from '../parties/party.ts';
import type { RsvpResponse } from '../rsvp/form.ts';
import type { Rsvp } from '../rsvp/repository.ts';
import { isHeld, type Guess, type Invite } from './repository.ts';

type CountedRsvp = Pick<Rsvp, 'inviteId' | 'response' | 'attendeeCount'>;

function peopleOn(rsvps: readonly CountedRsvp[], wanted: RsvpResponse): number {
  return rsvps
    .filter(({ response }) => response === wanted)
    .reduce((total, { attendeeCount }) => total + attendeeCount, 0);
}

/** Everyone on a yes, plus-ones included. Maybe does not hold a place. */
export function peopleComing(rsvps: readonly CountedRsvp[]): number {
  return peopleOn(rsvps, 'yes');
}

/** Invites with a working link that nobody replied to. */
function waitingInvites(invites: readonly Invite[], rsvps: readonly CountedRsvp[]): Invite[] {
  const replied = new Set(rsvps.map(({ inviteId }) => inviteId));
  return invites.filter(
    (invite) => invite.revokedAt === null && !isHeld(invite) && !replied.has(invite.id),
  );
}

/** Those of them whose guests were sent nothing yet. `emailed` has the contacts who were. */
export function uninvited(
  invites: readonly Invite[],
  rsvps: readonly CountedRsvp[],
  emailed: ReadonlySet<number>,
): Invite[] {
  return waitingInvites(invites, rsvps).filter(
    ({ linkSentAt, members }) =>
      linkSentAt === null && !members.some(({ contactId }) => emailed.has(contactId)),
  );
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

export interface Estimate {
  /** Everyone on a yes, and those without a reply who will likely come. */
  likely: number;
  /** Everyone on a maybe, and those without a reply who might come. */
  maybe: number;
  unlikely: number;
  unguessed: number;
  /** Plus-ones that likely and maybe guests without a reply may still bring. */
  plusOnes: number;
}

/**
 * How many people to plan for. A reply counts instead of what admins guessed about the people on
 * that invite. Second-tier invites count once they are released.
 */
export function estimate(
  { defaultPlusOnes }: Pick<Party, 'defaultPlusOnes'>,
  invites: readonly Invite[],
  rsvps: readonly CountedRsvp[],
): Estimate {
  const waiting = waitingInvites(invites, rsvps);
  const guesses = waiting.flatMap(({ members }) => members.map(({ guess }) => guess));
  const count = (wanted: Guess | null) => guesses.filter((guess) => guess === wanted).length;
  return {
    likely: peopleOn(rsvps, 'yes') + count('likely'),
    maybe: peopleOn(rsvps, 'maybe') + count('maybe'),
    unlikely: count('unlikely'),
    unguessed: count(null),
    plusOnes: waiting
      .filter(({ members }) => members.some(({ guess }) => guess === 'likely' || guess === 'maybe'))
      .reduce((total, { plusOnesOverride }) => total + (plusOnesOverride ?? defaultPlusOnes), 0),
  };
}

/** Where a party stands, for deciding whether to release second-tier invites. */
export function headcount(
  party: Pick<Party, 'maxHeadcount' | 'defaultPlusOnes'>,
  invites: readonly Invite[],
  rsvps: readonly CountedRsvp[],
): Headcount {
  const current = invites.filter(({ revokedAt }) => revokedAt === null);
  const waiting = waitingInvites(invites, rsvps);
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
