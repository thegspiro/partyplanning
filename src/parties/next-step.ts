import { headcount, uninvited } from '../invites/headcount.ts';
import { isHeld, type Invite } from '../invites/repository.ts';
import { rsvpClosed } from '../rsvp/form.ts';
import type { Rsvp } from '../rsvp/repository.ts';
import { hasStarted, type Party } from './party.ts';

export interface NextStep {
  title: string;
  text: string;
  /** Pages of the party, the likeliest first. */
  links: { label: string; path: string }[];
  /** Whether turning the party on is what comes next. */
  turnOn?: true;
}

export interface PartyProgress {
  invites: readonly Invite[];
  rsvps: readonly Pick<Rsvp, 'inviteId' | 'response' | 'attendeeCount'>[];
  /** Invites whose guests voted on the date. */
  voted: ReadonlySet<number>;
  /** Contacts who were emailed an invitation, or the date poll while guests vote. */
  emailed: ReadonlySet<number>;
}

const invitesText = (count: number) => (count === 1 ? '1 invite' : `${count} invites`);

/** What an admin should do next for a party, or null when nothing is waiting for them. */
export function nextStep(party: Party, progress: PartyProgress): NextStep | null {
  const { invites, rsvps, voted, emailed } = progress;
  if (party.archivedAt !== null) return null;
  if (party.status === 'ended' || hasStarted(party)) {
    if (!rsvps.some(({ response }) => response === 'yes')) return null;
    return {
      title: 'Thank your guests',
      text: 'Mark who came, then send each of them a thank-you note.',
      links: [
        { label: 'Mark who came', path: '/attendance' },
        { label: 'Thank-you notes', path: '/thank-you' },
      ],
    };
  }

  const current = invites.filter(({ revokedAt }) => revokedAt === null);
  if (current.length === 0) {
    return {
      title: 'Invite your first guests',
      text: 'Pick them from your contacts. Nothing is sent until you say so.',
      links: [{ label: 'Invite people', path: '/guests/add' }],
    };
  }
  if (party.status === 'draft') {
    return {
      title: 'Turn the party on',
      text: `${invitesText(current.length)} ${current.length === 1 ? 'is' : 'are'} ready. The links work once the party is on. Nothing is sent by turning it on.`,
      links: [],
      turnOn: true,
    };
  }

  // While guests vote on the date, their vote is the answer that is waited for.
  const { dateVoteOpen } = party;
  const unsent = uninvited(current, rsvps, emailed).filter(({ id }) => !voted.has(id));
  if (unsent.length > 0) {
    return {
      title: dateVoteOpen ? 'Ask guests about the date' : 'Send the invitations',
      text: `${invitesText(unsent.length)} ${unsent.length === 1 ? 'has' : 'have'} not gone out yet.`,
      links: [
        {
          label: dateVoteOpen ? 'Email the date poll' : 'Email invitations',
          path: `/email/new?kind=${dateVoteOpen ? 'date_poll' : 'invite'}`,
        },
        { label: 'Send links yourself', path: '/links' },
      ],
    };
  }
  const waiting = dateVoteOpen
    ? current.filter((invite) => !isHeld(invite) && !voted.has(invite.id)).length
    : headcount(party, current, rsvps).waitingInvites;
  if (waiting === 0 || (!dateVoteOpen && rsvpClosed(party, false, new Date()) !== null)) {
    return dateVoteOpen
      ? {
          title: 'Pick the date',
          text: 'Everyone you asked has voted.',
          links: [{ label: 'See the votes', path: '/dates' }],
        }
      : null;
  }
  return {
    title: dateVoteOpen ? 'Wait for votes, or remind guests' : 'Remind guests to reply',
    text: `${invitesText(waiting)} ${waiting === 1 ? 'has' : 'have'} no ${dateVoteOpen ? 'vote' : 'reply'} yet.`,
    links: [
      {
        label: 'Write a reminder',
        path: `/email/new?kind=${dateVoteOpen ? 'date_poll' : 'reminder'}`,
      },
      { label: 'Send links yourself', path: '/links?show=waiting' },
    ],
  };
}
