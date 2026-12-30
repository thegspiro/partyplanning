import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Connection, Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { moveDateOptions, votedInviteIds } from '../dates/repository.ts';
import { inTransaction } from '../db/transaction.ts';
import { alreadyEmailed } from '../email/messages.ts';
import { renderPartyPage } from '../guest/pages.ts';
import { RequestError } from '../http/errors.ts';
import { peopleComing } from '../invites/headcount.ts';
import { listInvites } from '../invites/repository.ts';
import type { PhotoGalleries } from '../photos/galleries.ts';
import { momentText, utcToLocal, whenText } from '../party-time.ts';
import type { FieldErrors } from '../http/forms.ts';
import { foodView } from '../rsvp/courses.ts';
import { listFields, listRsvps } from '../rsvp/repository.ts';
import { offeredReplies } from '../rsvp/form.ts';
import {
  afterYesName,
  EXTRA_DETAILS,
  extraDetailValues,
  listExtraDetails,
  MAX_EXTRA_DETAIL_LENGTH,
  parseExtraDetails,
  saveExtraDetails,
} from './extra-details.ts';
import { ARCHIVED, requireOpenParty, requireParty } from './lookup.ts';
import { nextStep } from './next-step.ts';
import {
  MAX_HEADCOUNT,
  MAX_PLUS_ONES,
  parsePartyForm,
  partyFormValues,
  type FormErrors,
} from './party-form.ts';
import { PARTY_STATUSES, partyCalendar, type Party } from './party.ts';
import {
  applyStartingPoint,
  findStartingPoint,
  STARTING_POINTS,
  type StartingPoint,
} from './starting-points.ts';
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
  touchParty,
  updateNote,
  updateParty,
} from './repository.ts';

const PARTIES = '/admin/parties';

const CHANGED =
  'This party was changed after you opened this page. Your version is below and is not saved. Save again to replace the other change.';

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
/** With ?reply=yes, what a guest who said yes gets. With ?opening=1, the invitation's opening. */
interface PreviewRoute extends PartyRoute {
  Querystring: { reply?: string; opening?: string };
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

  app.get<{ Querystring: { archived?: string } }>('/', async (request, reply) => {
    const archived = request.query.archived === '1';
    const parties = await listParties(pool, { archived });
    return reply.adminView('admin/parties/list', {
      title: archived ? 'Archived parties' : 'Parties',
      archived,
      parties: parties.map((party) => ({ ...party, when: partyWhen(party) })),
    });
  });

  app.get<{ Querystring: { from?: string } }>('/new', (request, reply) => {
    const startingPoint = findStartingPoint(request.query.from);
    return formPage(reply, {
      party: null,
      startingPoint,
      values: {
        timezone: defaultTimezone,
        allowRsvpEdits: 'on',
        offerMaybe: 'on',
        defaultPlusOnes: '0',
        plusOneNames: 'optional',
        guestListVisibility: 'hidden',
        ...startingPoint?.form,
      },
    });
  });

  app.post('/', async (request, reply) => {
    const { startFrom, ...fields } = submittedForm(request).fields;
    const startingPoint = findStartingPoint(startFrom);
    if (startFrom !== undefined && !startingPoint) {
      throw new RequestError(400, 'Choose one of the starting points.');
    }
    const parsed = parsePartyForm(fields);
    if (!parsed.ok) {
      return formPage(reply.code(422), {
        party: null,
        startingPoint,
        values: fields,
        errors: parsed.errors,
      });
    }
    const slug = await create(
      request,
      'party.create',
      (connection) =>
        createParty(connection, parsed.details, currentAdmin(request).id, async (id) => {
          if (startingPoint) await applyStartingPoint(connection, id, startingPoint);
        }),
      startingPoint ? { startFrom: startingPoint.key } : {},
    );
    return reply.redirect(`${PARTIES}/${slug}${startingPoint?.next ?? ''}`, 303);
  });

  async function partyPage(
    reply: FastifyReply,
    party: Party,
    note: { error?: string; body?: string } = {},
  ): Promise<FastifyReply> {
    const [notes, invites, rsvps, voted, emailed] = await Promise.all([
      listNotes(pool, party.id),
      listInvites(pool, party.id),
      listRsvps(pool, party.id),
      votedInviteIds(pool, party.id),
      alreadyEmailed(pool, party.id, party.dateVoteOpen ? 'date_poll' : 'invite'),
    ]);
    return reply.adminView('admin/parties/show', {
      title: party.title,
      party,
      next: nextStep(party, { invites, rsvps, voted, emailed }),
      ...(invites.length > 0 && { figure: { value: peopleComing(rsvps), label: 'coming' } }),
      when: partyWhen(party),
      deadline: party.rsvpDeadlineAt && momentText(party.rsvpDeadlineAt, party.timezone),
      notes: notes.map((entry) => ({
        ...entry,
        written: utcToLocal(entry.createdAt, party.timezone).slice(0, 10),
      })),
      replies: offeredReplies(party).map(({ label }) => label),
      photos: await photos?.state(pool, party.id),
      noteError: note.error,
      noteBody: note.body,
    });
  }

  app.get<PartyRoute>('/:slug', async (request, reply) =>
    partyPage(reply, await requireParty(pool, request.params.slug)),
  );

  app.get<PartyRoute>('/:slug/edit', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    return formPage(reply, { party, values: partyFormValues(party) });
  });

  app.post<PartyRoute>('/:slug', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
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
        if (parsed.details.timezone !== party.timezone) {
          await moveDateOptions(connection, party.id, party.timezone, parsed.details.timezone);
        }
        await audit(connection, request, 'party.update', party);
        return true;
      }));
    if (!saved) {
      return formPage(reply.code(409), {
        party: await requireOpenParty(pool, request.params.slug),
        values: fields,
        errors: {
          form: CHANGED,
        },
      });
    }
    return reply.redirect(`${PARTIES}/${party.slug}`, 303);
  });

  app.post<PartyRoute>('/:slug/status', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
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
      const party = await requireParty(pool, request.params.slug);
      await change(request, `party.${action}`, party, async (connection) => {
        if (!(await setPartyArchived(connection, party.id, archived))) {
          throw new RequestError(409, refusal);
        }
      });
      return reply.redirect(archived ? PARTIES : `${PARTIES}/${party.slug}`, 303);
    });
  }

  app.post<PartyRoute>('/:slug/duplicate', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const slug = await create(
      request,
      'party.duplicate',
      (connection) => duplicateParty(connection, party, currentAdmin(request).id),
      { from: party.slug },
    );
    return reply.redirect(`${PARTIES}/${slug}/edit`, 303);
  });

  async function extrasPage(
    reply: FastifyReply,
    party: Party,
    updatedAt: Date,
    page: { values: Record<string, unknown>; errors?: FieldErrors; suggested?: boolean },
  ): Promise<FastifyReply> {
    return reply.adminView('admin/parties/details', {
      title: 'Extra details',
      party,
      updatedAt: updatedAt.toISOString(),
      values: page.values,
      errors: page.errors ?? {},
      kinds: EXTRA_DETAILS.map((detail) => ({ ...detail, box: afterYesName(detail.kind) })),
      suggested: page.suggested ? 'Kids, Gifts and Parking' : null,
      maxLength: MAX_EXTRA_DETAIL_LENGTH,
    });
  }

  app.get<PartyRoute & { Querystring: { suggest?: string } }>(
    '/:slug/details',
    async (request, reply) => {
      const party = await requireParty(pool, request.params.slug);
      const values = extraDetailValues(await listExtraDetails(pool, party.id));
      return extrasPage(reply, party, party.updatedAt, {
        values,
        suggested: request.query.suggest === 'birthday',
      });
    },
  );

  app.post<PartyRoute>('/:slug/details', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const { fields, updatedAt } = submittedForm(request);
    const parsed = parseExtraDetails(fields);
    if (!parsed.ok) {
      return extrasPage(reply.code(422), party, updatedAt ?? party.updatedAt, {
        values: fields,
        errors: parsed.errors,
      });
    }
    const saved =
      updatedAt?.getTime() === party.updatedAt.getTime() &&
      (await inTransaction(pool, async (connection) => {
        if (!(await touchParty(connection, party))) return false;
        await saveExtraDetails(connection, party.id, parsed.details);
        await audit(connection, request, 'party.update_details', party);
        return true;
      }));
    if (!saved) {
      const latest = await requireOpenParty(pool, request.params.slug);
      return extrasPage(reply.code(409), latest, latest.updatedAt, {
        values: fields,
        errors: { form: CHANGED },
      });
    }
    return reply.redirect(`${PARTIES}/${party.slug}`, 303);
  });

  app.get<PreviewRoute>('/:slug/preview', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const saidYes = request.query.reply === 'yes';
    return reply.type('text/html; charset=utf-8').send(
      renderPartyPage(party, {
        calendarUrl: `${PARTIES}/${party.slug}/calendar.ics${saidYes ? '?reply=yes' : ''}`,
        extraDetails: await listExtraDetails(pool, party.id),
        saidYes,
        food: foodView(party, await listFields(pool, party.id)),
        themePath: `${PARTIES}/${party.slug}/theme`,
        opening: request.query.opening === '1' ? { guestName: 'Alex & Sam', partyUrl: null } : null,
      }),
    );
  });

  app.get<PreviewRoute>('/:slug/calendar.ics', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    if (party.dateVoteOpen) throw new RequestError(404, 'This party has no date yet.');
    return reply
      .type('text/calendar; charset=utf-8')
      .header('content-disposition', `attachment; filename="${party.slug}.ics"`)
      .send(partyCalendar(party, request.query.reply === 'yes'));
  });

  app.post<PartyRoute>('/:slug/notes', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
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
    const party = await requireParty(pool, request.params.slug);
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
  page: {
    party: Party | null;
    startingPoint?: StartingPoint | undefined;
    values: Record<string, unknown>;
    errors?: FormErrors;
  },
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
    startingPoints: STARTING_POINTS,
    startingPoint: page.startingPoint,
    maxHeadcount: MAX_HEADCOUNT,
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

function partyWhen({ dateVoteOpen, startsAt, endsAt, timezone }: Party): string {
  return dateVoteOpen ? 'To be decided, guests are voting' : whenText(startsAt, endsAt, timezone);
}
