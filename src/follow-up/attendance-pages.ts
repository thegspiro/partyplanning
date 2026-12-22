import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { inviteName, lockGuestList } from '../invites/repository.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { replyText } from '../rsvp/service.ts';
import { expected, listGuests, setAttendance } from './attendance.ts';

const MAX_CAME = 99;

const countText = z
  .string()
  .trim()
  .regex(/^\d{0,2}$/)
  .transform((text) => (text === '' ? null : Number(text)));
const submittedForm = z.record(z.string(), z.string()).catch({});

interface PartyRoute {
  Params: { slug: string };
}

/** Where admins mark who really came to a party. */
export function attendancePages(pool: Pool): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool);
    },
  };
}

function registerRoutes(app: FastifyInstance, auth: AdminAuth, pool: Pool): void {
  async function page(
    reply: FastifyReply,
    party: Party,
    {
      saved = false,
      values = {},
      errors = new Set(),
    }: { saved?: boolean; values?: Record<string, string>; errors?: ReadonlySet<number> } = {},
  ) {
    const guests = await listGuests(pool, party.id);
    return reply.adminView('admin/follow-up/attendance', {
      title: 'Attendance',
      party,
      saved,
      maxCame: MAX_CAME,
      hasErrors: errors.size > 0,
      totals: {
        expected: guests.reduce((total, guest) => total + expected(guest), 0),
        came: guests.reduce((total, { came }) => total + (came ?? 0), 0),
        unmarked: guests.filter(({ came }) => came === null).length,
      },
      unmarkedYes: guests.filter((guest) => guest.came === null && expected(guest) > 0).length,
      guests: guests.map(({ invite, rsvp, came }) => ({
        id: invite.id,
        name: inviteName(invite),
        reply: rsvp ? replyText(rsvp) : 'No reply',
        // What the page started from, so saving changes only what this admin changed.
        was: values[`was_${invite.id}`] ?? came ?? '',
        value: values[`came_${invite.id}`] ?? came ?? '',
        error: errors.has(invite.id),
      })),
    });
  }

  app.get<PartyRoute & { Querystring: { done?: string } }>(
    '/:slug/attendance',
    async (request, reply) =>
      page(reply, await requireParty(pool, request.params.slug), {
        saved: request.query.done === 'saved',
      }),
  );

  app.post<PartyRoute>('/:slug/attendance', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const adminId = currentAdmin(request).id;
    const values = submittedForm.parse(request.body);
    const errors = await inTransaction(pool, async (connection) => {
      await lockGuestList(connection, party.id);
      const invalid = new Set<number>();
      const changes = new Map<number, number | null>();
      for (const guest of await listGuests(connection, party.id)) {
        const { id } = guest.invite;
        const text = values[`came_${id}`];
        const parsed = countText.safeParse(text ?? '');
        if (!parsed.success) invalid.add(id);
        else if (text !== undefined && text.trim() !== values[`was_${id}`]) {
          changes.set(id, parsed.data);
        } else if (values['fill'] === 'yes' && guest.came === null && expected(guest) > 0) {
          changes.set(id, expected(guest));
        }
      }
      if (invalid.size > 0 || changes.size === 0) return invalid;
      for (const [inviteId, came] of changes) {
        await setAttendance(connection, adminId, inviteId, came);
      }
      await auth.recordAudit(connection, {
        adminId,
        action: 'attendance.save',
        entityType: 'party',
        entityId: party.id,
        details: { slug: party.slug, invites: changes.size },
      });
      return invalid;
    });
    if (errors.size > 0) return page(reply.code(422), party, { values, errors });
    return reply.redirect(`/admin/parties/${party.slug}/attendance?done=saved`, 303);
  });
}
