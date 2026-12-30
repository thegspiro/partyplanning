import { describe, expect, test } from 'vitest';
import type { Invite } from '../../src/invites/repository.ts';
import { nextStep, type PartyProgress } from '../../src/parties/next-step.ts';
import type { Party } from '../../src/parties/party.ts';

const LATER = new Date('2099-07-15T23:00:00Z');
const PAST = new Date('2020-07-15T23:00:00Z');
const party: Party = {
  id: 1,
  slug: 'garden-party',
  status: 'active',
  title: 'Garden party',
  descriptionMd: null,
  startsAt: LATER,
  endsAt: null,
  timezone: 'America/New_York',
  venueName: null,
  address: null,
  mapUrlOverride: null,
  rsvpDeadlineAt: null,
  rsvpLocked: false,
  addressAfterYes: false,
  offerMaybe: true,
  yesLabel: null,
  maybeLabel: null,
  noLabel: null,
  allowRsvpEdits: true,
  maxHeadcount: null,
  defaultPlusOnes: 0,
  plusOneNames: 'optional',
  guestListVisibility: 'hidden',
  servingStyle: null,
  showPotluck: false,
  askMailingAddress: false,
  dateVoteOpen: false,
  icsUid: 'uid',
  icsSequence: 0,
  theme: { template: null, settings: {} },
  updatedAt: PAST,
  archivedAt: null,
};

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
    createdAt: PAST,
    revokedAt: null,
    tier: 1,
    releasedAt: null,
    linkSentAt: null,
    members: [
      {
        contactId: id * 10,
        name: 'Ana',
        firstName: 'Ana',
        email: null,
        dietary: null,
        accessibility: null,
        guess: null,
      },
    ],
    ...changes,
  };
}

const sent = (id: number) => invite(id, { linkSentAt: PAST });
const yes = (inviteId: number) => ({ inviteId, response: 'yes' as const, attendeeCount: 1 });

function step(changes: Partial<Party>, progress: Partial<PartyProgress> = {}) {
  const none = { invites: [], rsvps: [], voted: new Set<number>(), emailed: new Set<number>() };
  return nextStep({ ...party, ...changes }, { ...none, ...progress });
}

describe('nextStep', () => {
  test('goes from inviting to turning on, sending and reminding', () => {
    expect(step({ status: 'draft' })?.links[0]?.path).toBe('/guests/add');
    expect(step({}, { invites: [invite(1, { revokedAt: PAST })] })?.links[0]?.path).toBe(
      '/guests/add',
    );
    const draft = step({ status: 'draft' }, { invites: [invite(1), invite(2)] });
    expect(draft).toMatchObject({ turnOn: true, links: [] });
    expect(draft?.text).toContain('2 invites are ready');

    const unsent = step({}, { invites: [invite(1), sent(2), invite(3)], emailed: new Set([30]) });
    expect(unsent).toMatchObject({ title: 'Send the invitations' });
    expect(unsent?.text).toContain('1 invite has not');
    expect(unsent?.links.map(({ path }) => path)).toEqual(['/email/new?kind=invite', '/links']);

    const waiting = step({}, { invites: [sent(1), sent(2), sent(3)], rsvps: [yes(1)] });
    expect(waiting?.text).toBe('2 invites have no reply yet.');
    expect(waiting?.links[0]?.path).toBe('/email/new?kind=reminder');
  });

  test('says nothing when nothing can be done', () => {
    expect(step({}, { invites: [sent(1)], rsvps: [yes(1)] })).toBeNull();
    expect(step({ archivedAt: PAST })).toBeNull();
    expect(step({ status: 'ended' })).toBeNull();
    // A second-tier invite waits for the host, not for the guest.
    expect(step({}, { invites: [invite(1, { tier: 2 })] })).toBeNull();
    expect(step({ rsvpLocked: true }, { invites: [sent(1)] })).toBeNull();
    expect(step({ rsvpDeadlineAt: PAST }, { invites: [sent(1)] })).toBeNull();
  });

  test('asks for votes, not replies, while guests vote on the date', () => {
    const vote = { dateVoteOpen: true, startsAt: PAST };
    expect(step(vote, { invites: [invite(1)] })?.links[0]?.path).toBe('/email/new?kind=date_poll');
    expect(step(vote, { invites: [sent(1), sent(2)], voted: new Set([1]) })?.text).toBe(
      '1 invite has no vote yet.',
    );
    expect(step(vote, { invites: [sent(1)], voted: new Set([1]) })?.links[0]?.path).toBe('/dates');
  });

  test('thanks guests once the party has started or ended', () => {
    const came = { invites: [sent(1)], rsvps: [yes(1)] };
    for (const over of [{ startsAt: PAST }, { status: 'ended' as const }]) {
      expect(step(over, came)?.links.map(({ path }) => path)).toEqual([
        '/attendance',
        '/thank-you',
      ]);
    }
  });
});
