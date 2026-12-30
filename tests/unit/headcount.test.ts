import { expect, test } from 'vitest';
import { estimate, headcount, placesFor, placesText } from '../../src/invites/headcount.ts';
import type { Guess, Invite } from '../../src/invites/repository.ts';
import type { RsvpResponse } from '../../src/rsvp/form.ts';

const rsvp = (inviteId: number, response: RsvpResponse, attendeeCount: number) => ({
  inviteId,
  response,
  attendeeCount,
});
const rsvps = [rsvp(1, 'yes', 3), rsvp(2, 'yes', 2), rsvp(3, 'maybe', 4)];

test.each([
  ['no maximum', null, 9, null],
  ['others’ yeses take places, maybes do not', 8, 9, 3],
  ['full', 5, 9, 0],
  ['someone who said yes keeps their places when it is full', 5, 1, 3],
  ['and when the maximum was lowered', 2, 1, 3],
  ['and can add people while there is room', 10, 1, 8],
])('placesFor: %s', (_name, maxHeadcount, inviteId, places) => {
  expect(placesFor({ maxHeadcount }, rsvps, inviteId)).toBe(places);
});

test('placesText', () => {
  expect([0, 1, 2].map(placesText)).toEqual([
    'The party is full right now, so you cannot say yes.',
    'Only 1 place is left for you.',
    'Only 2 places are left for you.',
  ]);
});

function member(contactId: number, guess: Guess | null): Invite['members'][number] {
  const unknown = { email: null, dietary: null, accessibility: null };
  return { contactId, name: 'x', firstName: 'x', ...unknown, guess };
}

function invite(id: number, changes: Partial<Invite> = {}): Invite {
  return {
    id,
    partyId: 1,
    kind: 'individual',
    householdName: null,
    sealedToken: Buffer.alloc(0),
    plusOnesOverride: null,
    personalMessage: null,
    status: 'not_sent',
    createdAt: new Date(),
    revokedAt: null,
    tier: 1,
    releasedAt: null,
    linkSentAt: null,
    members: [member(id, null)],
    ...changes,
  };
}

test('headcount counts who may still come, without held and revoked invites', () => {
  const invites = [
    ...[1, 2, 3].map((id) => invite(id)),
    invite(4, { plusOnesOverride: 0 }),
    invite(5, { tier: 2, releasedAt: new Date() }),
    invite(6, { tier: 2 }),
    invite(7, { tier: 2, revokedAt: new Date() }),
    invite(8, { revokedAt: new Date() }),
  ];
  expect(headcount({ maxHeadcount: 4, defaultPlusOnes: 2 }, invites, rsvps)).toEqual({
    coming: 5,
    placesLeft: 0,
    overBy: 1,
    waitingInvites: 2,
    waitingPeople: 4,
    heldInvites: 1,
  });
});

test('estimate counts guesses only for people who can still reply', () => {
  const guessed = (id: number, ...guesses: (Guess | null)[]) =>
    invite(id, { members: guesses.map((guess, index) => member(id * 10 + index, guess)) });
  const invites = [
    // Replied yes for 3, yes for 2 and maybe for 4, whatever was guessed before.
    guessed(1, 'unlikely'),
    guessed(2, null),
    guessed(3, 'likely'),
    guessed(4, 'likely', 'maybe', 'unlikely', null),
    { ...guessed(5, 'maybe'), plusOnesOverride: 3 },
    guessed(6, 'unlikely'),
    guessed(7, null),
    { ...guessed(8, 'likely'), tier: 2 },
    { ...guessed(9, 'likely'), revokedAt: new Date() },
  ];
  expect(estimate({ defaultPlusOnes: 1 }, invites, rsvps)).toEqual({
    likely: 6,
    maybe: 6,
    unlikely: 2,
    unguessed: 2,
    plusOnes: 4,
  });
});

test('a no replaces a guess with nobody', () => {
  const invites = [invite(1, { members: [member(1, 'likely')] })];
  expect(estimate({ defaultPlusOnes: 1 }, invites, [rsvp(1, 'no', 0)])).toEqual({
    likely: 0,
    maybe: 0,
    unlikely: 0,
    unguessed: 0,
    plusOnes: 0,
  });
});
