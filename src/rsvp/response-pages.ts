import { stringify } from 'csv-stringify/sync';
import type { Pool } from 'mysql2/promise';
import type { AdminPages } from '../admin/area.ts';
import { escapeFormula } from '../contacts/csv.ts';
import { inviteName, isHeld, listInvites, type Invite } from '../invites/repository.ts';
import { requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { courseTotals } from './courses.ts';
import { BUILTIN_FIELDS, formatAnswer, type RsvpField } from './fields.ts';
import type { RsvpResponse } from './form.ts';
import { listFields, listRsvps, type Rsvp } from './repository.ts';
import { attendeeNames, readableRsvp, replyText } from './service.ts';

interface PartyRoute {
  Params: { slug: string };
}

/** One invite that has replied. */
export interface Reply {
  invite: Invite;
  rsvp: Rsvp;
}

const REPLY_NAMES: Record<RsvpResponse, string> = { yes: 'Yes', no: 'No', maybe: 'Maybe' };

/** The answers of a party's guests, on a page and as a CSV file. */
export function responsePages(pool: Pool): AdminPages {
  async function load(party: Party) {
    const invites = (await listInvites(pool, party.id)).filter(
      (invite) => !invite.revokedAt && !isHeld(invite),
    );
    const rsvps = new Map((await listRsvps(pool, party.id)).map((rsvp) => [rsvp.inviteId, rsvp]));
    const replies = invites.flatMap((invite): Reply[] => {
      const rsvp = rsvps.get(invite.id);
      return rsvp ? [{ invite, rsvp }] : [];
    });
    return {
      fields: await listFields(pool, party.id),
      replies,
      waiting: invites.filter(({ id }) => !rsvps.has(id)),
    };
  }

  return {
    path: '/parties',
    navLabel: null,
    register: (app) => {
      app.get<PartyRoute>('/:slug/responses', async (request, reply) => {
        const party = await requireParty(pool, request.params.slug);
        const { fields, replies, waiting } = await load(party);
        const people = (response: RsvpResponse) =>
          replies
            .filter(({ rsvp }) => rsvp.response === response)
            .reduce((total, { rsvp }) => total + rsvp.attendeeCount, 0);
        return reply.adminView('admin/invites/responses', {
          title: 'Responses',
          party,
          totals: {
            yes: people('yes'),
            maybe: people('maybe'),
            no: replies.filter(({ rsvp }) => rsvp.response === 'no').length,
            waiting: waiting.length,
          },
          courses: courseTotals(
            fields,
            replies.map(({ rsvp }) => rsvp),
          ),
          needs: needsSummary(fields, replies),
          replies: replies.map(({ invite, rsvp }) => ({
            id: invite.id,
            name: inviteName(invite),
            reply: replyText(rsvp),
            rsvp: readableRsvp(invite, fields, rsvp),
          })),
          waiting: waiting.map((invite) => ({ id: invite.id, name: inviteName(invite) })),
        });
      });

      app.get<PartyRoute>('/:slug/responses.csv', async (request, reply) => {
        const party = await requireParty(pool, request.params.slug);
        const { fields, replies } = await load(party);
        return reply
          .type('text/csv; charset=utf-8')
          .header('content-disposition', `attachment; filename="${party.slug}-responses.csv"`)
          .send(responsesCsv(fields, replies));
      });
    },
  };
}

export interface Need {
  title: string;
  people: {
    name: string;
    maybe: boolean;
    answer: string | null;
    /** What an admin noted on the contact, which the guest never sees. */
    noted: string | null;
  }[];
}

/** Dietary and accessibility needs of everyone who is or may be coming. */
export function needsSummary(fields: readonly RsvpField[], replies: readonly Reply[]): Need[] {
  return BUILTIN_FIELDS.flatMap(({ key }) => {
    const field = fields.find((candidate) => candidate.key === key);
    if (!field) return [];
    const people = replies.flatMap(({ invite, rsvp }) => {
      const names = attendeeNames(invite, rsvp.attendees);
      return rsvp.attendees.flatMap((attendee, index) => {
        const contact = invite.members.find(({ contactId }) => contactId === attendee.contactId);
        const value = attendee.answers[field.id];
        const answer = value === undefined ? null : formatAnswer(value);
        const noted = contact?.[key] ?? null;
        if (!attendee.attending || (answer === null && noted === null)) return [];
        return [{ name: names[index] ?? '', maybe: rsvp.response === 'maybe', answer, noted }];
      });
    });
    return [{ title: field.label, people }];
  });
}

/** One row for each person. Answers given once per invite repeat on every row of that invite. */
export function responsesCsv(allFields: readonly RsvpField[], replies: readonly Reply[]): string {
  // A course nobody chooses from has nothing to say about any guest.
  const fields = allFields.filter(
    ({ id, purpose, isHidden }) =>
      purpose !== 'course' ||
      !isHidden ||
      replies.some(({ rsvp }) => rsvp.attendees.some(({ answers }) => id in answers)),
  );
  const header = ['Invite', 'Name', 'Reply', 'Coming', 'Plus-one'];
  const rows = replies.flatMap(({ invite, rsvp }) => {
    const names = attendeeNames(invite, rsvp.attendees);
    return rsvp.attendees.map((attendee, index) => [
      inviteName(invite),
      names[index] ?? '',
      REPLY_NAMES[rsvp.response],
      !attendee.attending ? 'No' : rsvp.response === 'maybe' ? 'Maybe' : 'Yes',
      attendee.contactId === null ? 'Yes' : 'No',
      ...fields.map(({ id }) => {
        const value = attendee.answers[id] ?? rsvp.answers[id];
        return value === undefined ? '' : formatAnswer(value);
      }),
      rsvp.message ?? '',
    ]);
  });
  return stringify([[...header, ...fields.map(({ label }) => label), 'Message'], ...rows], {
    // Excel needs the byte order mark to read UTF-8.
    bom: true,
    cast: { string: escapeFormula },
  });
}
