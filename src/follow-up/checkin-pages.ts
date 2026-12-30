import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { cleanLine, idText, parseForm, parseQuery, routeId } from '../http/forms.ts';
import { RequestError } from '../http/errors.ts';
import {
  findInvite,
  findInviteByToken,
  inviteName,
  isHeld,
  lockGuestList,
  type Invite,
} from '../invites/repository.ts';
import { hashToken, tokenInCode } from '../invites/token.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { momentText } from '../party-time.ts';
import { findRsvp } from '../rsvp/repository.ts';
import { attendeeNames, replyText } from '../rsvp/service.ts';
import {
  expected,
  findAttendance,
  isGuest,
  listGuests,
  setAttendance,
  type Guest,
} from './attendance.ts';

const MAX_HERE = 99;
const MAX_SEARCH = 200;

const listQuery = z.object({
  q: z.string().max(MAX_SEARCH).default('').transform(cleanLine),
  done: idText.optional(),
});
const scanForm = z.object({ code: z.string().max(2000) });
/** `was` is the count the page showed, so that two people at the door do not undo each other. */
const was = z.string().regex(/^\d{0,2}$/);
const checkInForm = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('here'),
    was,
    here: z
      .string()
      .trim()
      .regex(/^0?[1-9]$|^[1-9]\d$/, `Enter a whole number from 1 to ${MAX_HERE}.`)
      .transform(Number),
  }),
  z.object({ action: z.literal('clear'), was, here: z.string() }),
]);

interface PartyRoute {
  Params: { slug: string };
}

/** Where admins let guests in at the door, by the QR code of their invite or by name. */
export function checkInPages(pool: Pool): AdminPages {
  return {
    path: '/parties/:slug/checkin',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool);
    },
  };
}

function peopleText(count: number): string {
  return `${count} ${count === 1 ? 'person' : 'people'}`;
}

function matches({ invite, rsvp }: Guest, search: string): boolean {
  const names = [
    inviteName(invite),
    ...invite.members.map(({ name }) => name),
    ...(rsvp ? attendeeNames(invite, rsvp.attendees) : []),
  ];
  return names.some((name) => name.toLowerCase().includes(search.toLowerCase()));
}

function registerRoutes(app: FastifyInstance, auth: AdminAuth, pool: Pool): void {
  // These are the only pages that may use the camera.
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('permissions-policy', 'camera=(self), microphone=(), geolocation=()');
  });

  async function listPage(
    reply: FastifyReply,
    party: Party,
    { search = '', done, problem }: { search?: string; done?: number; problem?: string } = {},
  ) {
    const guests = await listGuests(pool, party.id);
    const saved = guests.find(({ invite }) => invite.id === done);
    return reply.adminView('admin/follow-up/checkin', {
      title: 'Check-in',
      party,
      search,
      maxSearch: MAX_SEARCH,
      problem,
      saved: saved && {
        name: inviteName(saved.invite),
        here: saved.came === null ? null : peopleText(saved.came),
      },
      totals: {
        here: guests.reduce((total, { came }) => total + (came ?? 0), 0),
        expected: guests.reduce((total, guest) => total + expected(guest), 0),
      },
      anyGuests: guests.length > 0,
      guests: guests
        .filter((guest) => search === '' || matches(guest, search))
        .map(({ invite, rsvp, came }) => ({
          id: invite.id,
          name: inviteName(invite),
          reply: rsvp ? replyText(rsvp) : 'No reply',
          here: came === null ? null : `${came} here`,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }

  async function guestPage(
    reply: FastifyReply,
    party: Party,
    invite: Invite,
    { value, error, problem }: { value?: string; error?: string; problem?: string } = {},
  ) {
    const rsvp = await findRsvp(pool, invite.id);
    const mark = await findAttendance(pool, invite.id);
    const coming = rsvp?.attendees.filter(({ attending }) => attending).length ?? 0;
    return reply.adminView('admin/follow-up/checkin-guest', {
      title: 'Check-in',
      party,
      problem,
      error,
      maxHere: MAX_HERE,
      guest: {
        id: invite.id,
        name: inviteName(invite),
        reply: rsvp ? replyText(rsvp) : 'No reply',
        coming:
          rsvp?.response === 'yes'
            ? attendeeNames(invite, rsvp.attendees).filter(
                (_name, index) => rsvp.attendees[index]?.attending,
              )
            : [],
      },
      was: mark?.came ?? '',
      mark: mark && {
        here: peopleText(mark.came),
        when: momentText(mark.at, party.timezone),
        by: mark.by,
      },
      value: value ?? (mark?.came || (rsvp?.response === 'yes' && coming) || invite.members.length),
    });
  }

  async function requireGuest(party: Party, params: unknown): Promise<Invite> {
    const id = routeId(params);
    const invite = id === null ? null : await findInvite(pool, party.id, id);
    if (!invite || !isGuest(invite)) throw new RequestError(404, 'This invite does not exist.');
    return invite;
  }

  /** The invite a code belongs to, or what to tell the person at the door. */
  async function readCode(party: Party, code: string): Promise<Invite | string> {
    const token = tokenInCode(code);
    if (token === null) return 'That is not an invitation code.';
    const invite = await findInviteByToken(pool, hashToken(token));
    if (!invite) return 'That invitation does not work any more. Find the guest by name instead.';
    if (invite.partyId !== party.id) return 'That invitation is for another party.';
    if (isHeld(invite)) {
      return `The invite of ${inviteName(invite)} is still held back in the second tier. Release it first.`;
    }
    return invite;
  }

  app.get<PartyRoute>('/', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const { q, done } = parseQuery(listQuery, request.query);
    return listPage(reply, party, { search: q, ...(done !== undefined && { done }) });
  });

  // The code works like a password, so it comes in the form and not in the address.
  app.post<PartyRoute>('/scan', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(scanForm, request.body);
    const found = await readCode(party, form.success ? form.data.code : '');
    if (typeof found === 'string') return listPage(reply.code(422), party, { problem: found });
    return reply.redirect(`/admin/parties/${party.slug}/checkin/${found.id}`, 303);
  });

  app.get<PartyRoute>('/:id', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    return guestPage(reply, party, await requireGuest(party, request.params));
  });

  app.post<PartyRoute>('/:id', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const invite = await requireGuest(party, request.params);
    const adminId = currentAdmin(request).id;
    const form = parseForm(checkInForm, request.body);
    if (!form.success) {
      const { here } = request.body as { here?: unknown };
      if (form.errors['here'] === undefined || typeof here !== 'string') {
        throw new RequestError(422, 'Nothing was saved. Open the page again and retry.');
      }
      return guestPage(reply.code(422), party, invite, { value: here, error: form.errors['here'] });
    }
    const { data } = form;
    const here = data.action === 'here' ? data.here : null;
    const isSaved = await inTransaction(pool, async (connection) => {
      await lockGuestList(connection, party.id);
      const current = (await findAttendance(connection, invite.id))?.came ?? null;
      // Two people at the door who say the same thing agree.
      if (current === here) return true;
      if (String(current ?? '') !== data.was) return false;
      await setAttendance(connection, adminId, invite.id, here);
      await auth.recordAudit(connection, {
        adminId,
        action: here === null ? 'attendance.undo' : 'attendance.check_in',
        entityType: 'invite',
        entityId: invite.id,
        details: { party: party.slug, ...(here !== null && { people: here }) },
      });
      return true;
    });
    if (!isSaved) {
      return guestPage(reply.code(409), party, invite, {
        problem: 'Somebody else marked this invite a moment ago. Check the number and save again.',
      });
    }
    return reply.redirect(`/admin/parties/${party.slug}/checkin?done=${invite.id}`, 303);
  });
}
