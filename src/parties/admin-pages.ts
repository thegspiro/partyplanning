import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Connection, Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { renderPartyPage } from '../guest/pages.ts';
import { RequestError } from '../http/errors.ts';
import type { PhotoGalleries } from '../photos/galleries.ts';
import { formatPartyTime, utcToLocal } from '../party-time.ts';
import { MAX_PLUS_ONES, parsePartyForm, partyFormValues, type FormErrors } from './party-form.ts';
import { PARTY_STATUSES, partyCalendar, type Party } from './party.ts';
import {
  addNote,
  createParty,
  deleteNote,
  duplicateParty,
  findParty,
  listNotes,
  listParties,
  setPartyArchived,
  setPartyStatus,
  updateNote,
  updateParty,
} from './repository.ts';

const PARTIES = '/admin/parties';
const ARCHIVED = 'This party is archived. Restore it before changing it.';

const statusForm = z.strictObject({ _csrf: z.unknown(), status: z.enum(PARTY_STATUSES) });
const noteForm = z.strictObject({
  _csrf: z.unknown(),
  body: z
    .string({ error: 'Write a note first' })
    .trim()
    .min(1, 'Write a note first')
    .max(5000, 'Use at most 5,000 characters'),
});
const noteId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

interface PartyRoute {
  Params: { slug: string };
}
interface NoteRoute {
  Params: { slug: string; noteId: string };
}

/** The Parties section of the admin area. */
export function partyPages(
  pool: Pool,
  defaultTimezone: string,
  photos?: PhotoGalleries,
): AdminPages {
  return {
    path: '/parties',
    navLabel: 'Parties',
    register: (app, auth) => {
      registerRoutes(app, auth, pool, defaultTimezone, photos);
    },
  };
}

function registerRoutes(
  app: FastifyInstance,
  auth: AdminAuth,
  pool: Pool,
  defaultTimezone: string,
  photos: PhotoGalleries | undefined,
): void {
  function audit(
    connection: Connection,
    request: FastifyRequest,
    action: string,
    party: Pick<Party, 'id' | 'slug'>,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    return auth.recordAudit(connection, {
      adminId: currentAdmin(request).id,
      action,
      entityType: 'party',
      entityId: party.id,
      details: { slug: party.slug, ...details },
    });
  }

  /** Runs a change and its audit entry together, so neither is saved without the other. */
  function change(
    request: FastifyRequest,
    action: string,
    party: Party,
    work: (connection: Connection) => Promise<void>,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    return inTransaction(pool, async (connection) => {
      await work(connection);
      await audit(connection, request, action, party, details);
    });
  }

  /** Runs work that makes a new party and returns its slug, with the audit entry. */
  function create(
    request: FastifyRequest,
    action: string,
    work: (connection: Connection) => Promise<string>,
    details: Record<string, unknown> = {},
  ): Promise<string> {
    return inTransaction(pool, async (connection) => {
      const slug = await work(connection);
      const party = await findParty(connection, slug);
      if (party === null) throw new Error(`Party ${slug} is missing right after it was saved`);
      await photos?.request(connection, party.id);
      await audit(connection, request, action, party, details);
      return slug;
    });
  }

  async function requireParty(request: FastifyRequest<PartyRoute>): Promise<Party> {
    const party = await findParty(pool, request.params.slug);
    if (party === null) throw new RequestError(404, 'This party does not exist.');
    return party;
  }

  async function requireOpenParty(request: FastifyRequest<PartyRoute>): Promise<Party> {
    const party = await requireParty(request);
    if (party.archivedAt !== null) throw new RequestError(409, ARCHIVED);
    return party;
  }

  app.get<{ Querystring: { archived?: string } }>('/', async (request, reply) => {
    const archived = request.query.archived === '1';
    const parties = await listParties(pool, { archived });
    return reply.adminView('admin/parties/list', {
      title: archived ? 'Archived parties' : 'Parties',
      archived,
      parties: parties.map((party) => ({ ...party, when: whenText(party) })),
    });
  });

  app.get('/new', (_request, reply) =>
    formPage(reply, {
      party: null,
      values: {
        timezone: defaultTimezone,
        allowRsvpEdits: 'on',
        defaultPlusOnes: '0',
        plusOneNames: 'optional',
        guestListVisibility: 'hidden',
      },
    }),
  );

  app.post('/', async (request, reply) => {
    const { fields } = submittedForm(request);
    const parsed = parsePartyForm(fields);
    if (!parsed.ok) {
      return formPage(reply.code(422), { party: null, values: fields, errors: parsed.errors });
    }
    const slug = await create(request, 'party.create', (connection) =>
      createParty(connection, parsed.details, currentAdmin(request).id),
    );
    return reply.redirect(`${PARTIES}/${slug}`, 303);
  });

  async function partyPage(
    reply: FastifyReply,
    party: Party,
    note: { error?: string; body?: string } = {},
  ): Promise<FastifyReply> {
    const notes = await listNotes(pool, party.id);
    return reply.adminView('admin/parties/show', {
      title: party.title,
      party,
      when: whenText(party),
      deadline:
        party.rsvpDeadlineAt &&
        whenText({ ...party, startsAt: party.rsvpDeadlineAt, endsAt: null }),
      notes: notes.map((entry) => ({
        ...entry,
        written: utcToLocal(entry.createdAt, party.timezone).slice(0, 10),
      })),
      photos: await photos?.state(pool, party.id),
      noteError: note.error,
      noteBody: note.body,
    });
  }

  app.get<PartyRoute>('/:slug', async (request, reply) =>
    partyPage(reply, await requireParty(request)),
  );

  app.get<PartyRoute>('/:slug/edit', async (request, reply) => {
    const party = await requireOpenParty(request);
    return formPage(reply, { party, values: partyFormValues(party) });
  });

  app.post<PartyRoute>('/:slug', async (request, reply) => {
    const party = await requireOpenParty(request);
    const { fields, updatedAt } = submittedForm(request);
    const parsed = parsePartyForm(fields);
    if (!parsed.ok) {
      // Keep the version the admin started from, so a conflict is still noticed later.
      const version = updatedAt ?? party.updatedAt;
      return formPage(reply.code(422), {
        party: { ...party, updatedAt: version },
        values: fields,
        errors: parsed.errors,
      });
    }
    const saved =
      updatedAt?.getTime() === party.updatedAt.getTime() &&
      (await inTransaction(pool, async (connection) => {
        if (!(await updateParty(connection, party, parsed.details))) return false;
        await audit(connection, request, 'party.update', party);
        return true;
      }));
    if (!saved) {
      return formPage(reply.code(409), {
        party: await requireOpenParty(request),
        values: fields,
        errors: {
          form: 'This party was changed after you opened this page. Your version is below and is not saved. Save again to replace the other change.',
        },
      });
    }
    return reply.redirect(`${PARTIES}/${party.slug}`, 303);
  });

  app.post<PartyRoute>('/:slug/status', async (request, reply) => {
    const party = await requireOpenParty(request);
    const form = statusForm.safeParse(request.body);
    if (!form.success) throw new RequestError(400, 'Choose draft, active or ended.');
    const { status } = form.data;
    await change(
      request,
      'party.status',
      party,
      async (connection) => {
        if (!(await setPartyStatus(connection, party.id, status))) {
          throw new RequestError(409, ARCHIVED);
        }
      },
      { from: party.status, to: status },
    );
    return reply.redirect(`${PARTIES}/${party.slug}`, 303);
  });

  for (const [action, archived, refusal] of [
    ['archive', true, 'End this party or make it a draft before archiving it.'],
    ['restore', false, 'This party is not archived.'],
  ] as const) {
    app.post<PartyRoute>(`/:slug/${action}`, async (request, reply) => {
      const party = await requireParty(request);
      await change(request, `party.${action}`, party, async (connection) => {
        if (!(await setPartyArchived(connection, party.id, archived))) {
          throw new RequestError(409, refusal);
        }
      });
      return reply.redirect(archived ? PARTIES : `${PARTIES}/${party.slug}`, 303);
    });
  }

  app.post<PartyRoute>('/:slug/duplicate', async (request, reply) => {
    const party = await requireParty(request);
    const slug = await create(
      request,
      'party.duplicate',
      (connection) => duplicateParty(connection, party, currentAdmin(request).id),
      { from: party.slug },
    );
    return reply.redirect(`${PARTIES}/${slug}/edit`, 303);
  });

  app.get<PartyRoute>('/:slug/preview', async (request, reply) => {
    const party = await requireParty(request);
    return reply
      .type('text/html; charset=utf-8')
      .send(renderPartyPage(party, { calendarUrl: `${PARTIES}/${party.slug}/calendar.ics` }));
  });

  app.get<PartyRoute>('/:slug/calendar.ics', async (request, reply) => {
    const party = await requireParty(request);
    return reply
      .type('text/calendar; charset=utf-8')
      .header('content-disposition', `attachment; filename="${party.slug}.ics"`)
      .send(partyCalendar(party));
  });

  app.post<PartyRoute>('/:slug/notes', async (request, reply) => {
    const party = await requireParty(request);
    const form = noteForm.safeParse(request.body);
    if (!form.success) {
      const { body } = (request.body ?? {}) as { body?: unknown };
      return partyPage(reply.code(422), party, {
        error: form.error.issues[0]?.message ?? 'Write a note first',
        body: typeof body === 'string' ? body : '',
      });
    }
    await change(request, 'party.note_add', party, (connection) =>
      addNote(connection, party.id, currentAdmin(request).id, form.data.body),
    );
    return reply.redirect(`${PARTIES}/${party.slug}#notes`, 303);
  });

  async function changeNote(
    request: FastifyRequest<NoteRoute>,
    reply: FastifyReply,
    action: string,
    work: (connection: Connection, partyId: number, id: number) => Promise<boolean>,
  ): Promise<FastifyReply> {
    const party = await requireParty(request);
    const id = noteId.safeParse(request.params.noteId);
    await change(
      request,
      action,
      party,
      async (connection) => {
        if (!id.success || !(await work(connection, party.id, id.data))) {
          throw new RequestError(404, 'This note does not exist.');
        }
      },
      { noteId: id.data },
    );
    return reply.redirect(`${PARTIES}/${party.slug}#notes`, 303);
  }

  app.post<NoteRoute>('/:slug/notes/:noteId', async (request, reply) => {
    const form = noteForm.safeParse(request.body);
    if (!form.success) {
      throw new RequestError(422, form.error.issues[0]?.message ?? 'Write a note first');
    }
    return changeNote(request, reply, 'party.note_update', (connection, partyId, id) =>
      updateNote(connection, partyId, id, form.data.body),
    );
  });

  app.post<NoteRoute>('/:slug/notes/:noteId/delete', (request, reply) =>
    changeNote(request, reply, 'party.note_delete', deleteNote),
  );
}

function formPage(
  reply: FastifyReply,
  page: { party: Party | null; values: Record<string, unknown>; errors?: FormErrors },
): FastifyReply {
  const { party, errors = {} } = page;
  // A repeated field arrives as an array, which no input can show.
  const values = Object.fromEntries(
    Object.entries(page.values).filter(([, value]) => typeof value === 'string'),
  ) as Record<string, string>;
  const zones = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);
  if (values['timezone']) zones.add(values['timezone']);
  return reply.adminView('admin/parties/form', {
    title: party ? `Edit ${party.title}` : 'New party',
    party,
    values,
    errors,
    timezones: [...zones].sort(),
    maxPlusOnes: MAX_PLUS_ONES,
  });
}

/** Separates the party's own fields from the ones that protect the form. */
function submittedForm(request: FastifyRequest): {
  fields: Record<string, unknown>;
  updatedAt: Date | null;
} {
  const { updatedAt, ...fields } = (request.body ?? {}) as Record<string, unknown>;
  delete fields['_csrf'];
  const version = typeof updatedAt === 'string' ? new Date(updatedAt) : null;
  return { fields, updatedAt: version && !Number.isNaN(version.getTime()) ? version : null };
}

function whenText({ startsAt, endsAt, timezone }: Party): string {
  const { date, time } = formatPartyTime(startsAt, endsAt, timezone);
  return `${date}, ${time}`;
}
