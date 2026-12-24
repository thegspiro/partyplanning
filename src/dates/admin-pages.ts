import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import type { AdminAuth } from '../admin/auth.ts';
import { RequestError } from '../http/errors.ts';
import { idText, type FieldErrors } from '../http/forms.ts';
import { inviteName, isHeld, listInvites } from '../invites/repository.ts';
import { partyChanges } from '../parties/change.ts';
import { ARCHIVED, requireOpenParty, requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { findPartyById, pickPartyDate, setDateVoteOpen } from '../parties/repository.ts';
import { momentText, utcToLocal, whenText } from '../party-time.ts';
import { listRsvps } from '../rsvp/repository.ts';
import {
  DATE_ANSWERS,
  dateResults,
  MAX_DATES,
  MIN_DATES,
  parseDate,
  type DateOption,
} from './poll.ts';
import {
  deleteDateOption,
  insertDateOption,
  listDateOptions,
  listDateVotes,
  votedInviteIds,
} from './repository.ts';

const NOTICES = {
  started: 'Voting is open. Ask your guests to vote with the links below.',
  stopped: 'Voting is stopped. The votes are kept.',
  picked: 'The date is set. Now tell your guests with the links below.',
} as const;
const noticeQuery = z.object({
  done: z
    .enum(Object.keys(NOTICES) as [keyof typeof NOTICES, ...(keyof typeof NOTICES)[]])
    .optional()
    .catch(undefined),
});

interface PartyRoute {
  Params: { slug: string };
}
interface DateRoute {
  Params: { slug: string; id: string };
}

/** The Date poll page of a party: suggesting dates, seeing the votes and picking the date. */
export function datePages(pool: Pool): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool);
    },
  };
}

function registerRoutes(app: FastifyInstance, auth: AdminAuth, pool: Pool): void {
  const pagePath = (party: Party) => `/admin/parties/${party.slug}/dates`;
  const change = partyChanges(pool, auth);

  /** The party and its dates as they are once nothing else can change them. */
  async function current(connection: PoolConnection, { id }: Party) {
    const party = await findPartyById(connection, id);
    if (!party || party.archivedAt !== null) throw new RequestError(409, ARCHIVED);
    return { party, options: await listDateOptions(connection, id) };
  }

  function requireDate(options: readonly DateOption[], params: DateRoute['Params']): DateOption {
    const id = idText.safeParse(params.id).data;
    const option = options.find((candidate) => candidate.id === id);
    if (!option) throw new RequestError(404, 'This date is no longer on the list.');
    return option;
  }

  async function page(
    reply: FastifyReply,
    party: Party,
    {
      done,
      values,
      errors = {},
    }: {
      done?: keyof typeof NOTICES | undefined;
      values?: Record<string, unknown>;
      errors?: FieldErrors;
    } = {},
  ): Promise<FastifyReply> {
    const now = new Date();
    const options = await listDateOptions(pool, party.id);
    const invites = (await listInvites(pool, party.id))
      .filter((invite) => invite.revokedAt === null && !isHeld(invite))
      .map((invite) => ({ id: invite.id, name: inviteName(invite) }));
    const voted = await votedInviteIds(pool, party.id);
    const { startsAt, endsAt, timezone, rsvpDeadlineAt } = party;
    const picked = options.find(
      (option) =>
        !party.dateVoteOpen &&
        option.startsAt.getTime() === startsAt.getTime() &&
        option.endsAt?.getTime() === endsAt?.getTime(),
    );
    const partyDate = (at: Date | null) => (at === null ? '' : utcToLocal(at, timezone));
    return reply.adminView('admin/dates/show', {
      title: 'Date poll',
      party,
      notice: done && NOTICES[done],
      answers: DATE_ANSWERS,
      results: dateResults(options, await listDateVotes(pool, party.id), invites, timezone, now),
      pickedId: picked?.id ?? null,
      partyWhen: whenText(startsAt, endsAt, timezone),
      waiting: invites.filter(({ id }) => !voted.has(id)),
      inviteCount: invites.length,
      replyCount: (await listRsvps(pool, party.id)).length,
      deadlineProblem:
        rsvpDeadlineAt &&
        !party.dateVoteOpen &&
        (rsvpDeadlineAt <= now || rsvpDeadlineAt > startsAt)
          ? momentText(rsvpDeadlineAt, timezone)
          : null,
      minDates: MIN_DATES,
      maxDates: MAX_DATES,
      // The date the party was created with is usually the first idea.
      values:
        values ??
        (options.length === 0 ? { startsAt: partyDate(startsAt), endsAt: partyDate(endsAt) } : {}),
      errors,
    });
  }

  app.get<PartyRoute>('/:slug/dates', async (request, reply) => {
    const { done } = noticeQuery.parse(request.query);
    return page(reply, await requireParty(pool, request.params.slug), { done });
  });

  app.post<PartyRoute>('/:slug/dates', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const values = (request.body ?? {}) as Record<string, unknown>;
    let errors: FieldErrors = {};
    try {
      await change(request, party, 'party.date_add', async (connection) => {
        const { party: latest, options } = await current(connection, party);
        if (options.length >= MAX_DATES) {
          throw new RequestError(409, `A poll can have at most ${MAX_DATES} dates.`);
        }
        const parsed = parseDate(values, latest.timezone, options, new Date());
        if (!parsed.ok) {
          errors = parsed.errors;
          throw new InvalidDate();
        }
        return { dateId: await insertDateOption(connection, party.id, parsed.date) };
      });
    } catch (error) {
      if (!(error instanceof InvalidDate)) throw error;
      return page(reply.code(422), party, { values, errors });
    }
    return reply.redirect(pagePath(party), 303);
  });

  app.post<DateRoute>('/:slug/dates/:id/remove', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    await change(request, party, 'party.date_remove', async (connection) => {
      const { party: latest, options } = await current(connection, party);
      const { id, startsAt } = requireDate(options, request.params);
      if (latest.dateVoteOpen && options.length <= MIN_DATES) {
        throw new RequestError(
          409,
          `A vote needs at least ${MIN_DATES} dates. Add another date first, or stop the vote.`,
        );
      }
      await deleteDateOption(connection, id);
      return { dateId: id, startsAt };
    });
    return reply.redirect(pagePath(party), 303);
  });

  app.post<PartyRoute>('/:slug/dates/start', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    await change(request, party, 'party.date_vote_start', async (connection) => {
      const { options } = await current(connection, party);
      const now = new Date();
      if (options.filter(({ startsAt }) => startsAt > now).length < MIN_DATES) {
        throw new RequestError(
          409,
          `Add at least ${MIN_DATES} dates that are still to come before you start the vote.`,
        );
      }
      await setDateVoteOpen(connection, party.id, true);
      return { dates: options.length };
    });
    return reply.redirect(`${pagePath(party)}?done=started`, 303);
  });

  app.post<PartyRoute>('/:slug/dates/stop', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    await change(request, party, 'party.date_vote_stop', async (connection) => {
      await current(connection, party);
      await setDateVoteOpen(connection, party.id, false);
      return {};
    });
    return reply.redirect(`${pagePath(party)}?done=stopped`, 303);
  });

  app.post<DateRoute>('/:slug/dates/:id/pick', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    await change(request, party, 'party.date_pick', async (connection) => {
      const { options } = await current(connection, party);
      const option = requireDate(options, request.params);
      if (option.startsAt <= new Date()) throw new RequestError(409, 'This date has passed.');
      await pickPartyDate(connection, party.id, option);
      return { dateId: option.id, startsAt: option.startsAt };
    });
    return reply.redirect(`${pagePath(party)}?done=picked`, 303);
  });
}

/** Rolls the change back. */
class InvalidDate extends Error {}
