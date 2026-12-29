import { describe, expect, test } from 'vitest';
import { guestList } from '../../src/invites/guest-list.ts';
import type { Invite } from '../../src/invites/repository.ts';
import type { RsvpField } from '../../src/rsvp/fields.ts';
import type { Attendee, RsvpResponse } from '../../src/rsvp/form.ts';
import type { Rsvp } from '../../src/rsvp/repository.ts';
import { needsSummary, responsesCsv } from '../../src/rsvp/response-pages.ts';

function invite(id: number, names: string[], dietary: string | null = null): Invite {
  return {
    id,
    partyId: 1,
    kind: names.length > 1 ? 'household' : 'individual',
    householdName: null,
    sealedToken: Buffer.alloc(0),
    plusOnesOverride: null,
    personalMessage: null,
    status: 'responded',
    createdAt: new Date(),
    revokedAt: null,
    tier: 1,
    releasedAt: null,
    linkSentAt: null,
    members: names.map((name, index) => ({
      contactId: id * 10 + index,
      name,
      firstName: name,
      email: null,
      dietary,
      accessibility: null,
      guess: null,
    })),
  };
}

function rsvp(
  inviteId: number,
  response: RsvpResponse,
  attendees: Attendee[],
  announce = false,
): Rsvp {
  return {
    id: inviteId,
    inviteId,
    response,
    announce,
    attendees,
    attendeeCount: attendees.filter(({ attending }) => attending).length,
    message: null,
    answers: {},
    firstSubmittedAt: new Date(),
    updatedAt: new Date(),
    version: 1,
  };
}

function person(contactId: number | null, attending: boolean, changes: Partial<Attendee> = {}) {
  return { contactId, name: null, attending, answers: {}, ...changes };
}

const invites = [invite(1, ['Ana', 'Ben'], 'Vegan'), invite(2, ['Cy']), invite(3, ['Di'])];
const rsvps = [
  rsvp(1, 'yes', [person(10, true), person(11, false), person(null, true)], true),
  rsvp(2, 'yes', [person(20, true), person(null, true, { name: 'Eve' })]),
  rsvp(3, 'maybe', [person(30, true)], true),
];

describe('guestList', () => {
  test('shows nothing, a number, or names', () => {
    expect(guestList('hidden', invites, rsvps)).toBeNull();
    expect(guestList('count_only', invites, rsvps)).toEqual({ count: 4, names: [] });
    expect(guestList('all_attending_names', invites, rsvps)).toEqual({
      count: 4,
      names: ['Ana', 'Cy', 'Eve', 'Guest of Ana and Ben'],
    });
  });

  test('names only those who agreed, without a total', () => {
    expect(guestList('opted_in_names', invites, rsvps)).toEqual({
      count: null,
      names: ['Ana', 'Guest of Ana and Ben'],
    });
  });
});

const dietary: RsvpField = {
  id: 5,
  key: 'dietary',
  label: 'Food',
  helpText: null,
  type: 'textarea',
  options: {},
  required: false,
  scope: 'each_attendee',
  purpose: 'question',
  isBuiltin: true,
  isHidden: false,
};

test('needsSummary puts answers next to the admin’s notes, for people who may come', () => {
  const first = invites[0];
  if (!first) throw new Error('no invite');
  const replies = [
    {
      invite: first,
      rsvp: rsvp(1, 'maybe', [person(10, true, { answers: { 5: 'Nuts' } }), person(11, false)]),
    },
  ];
  expect(needsSummary([dietary], replies)).toEqual([
    { title: 'Food', people: [{ name: 'Ana', maybe: true, answer: 'Nuts', noted: 'Vegan' }] },
  ]);
});

test('the CSV has a row per person and disarms formulas', () => {
  const only = invite(2, ['Cy']);
  const reply = rsvp(2, 'yes', [person(20, true, { answers: { 5: '=1+1' } }), person(null, true)]);
  expect(responsesCsv([dietary], [{ invite: only, rsvp: reply }])).toBe(
    '\ufeffInvite,Name,Reply,Coming,Plus-one,Food,Message\n' +
      "Cy,Cy,Yes,Yes,No,'=1+1,\n" +
      'Cy,Guest 2,Yes,Yes,Yes,,\n',
  );
});
