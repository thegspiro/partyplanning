import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Connection, Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { RequestError } from '../http/errors.ts';
import { parseForm, type FieldErrors } from '../http/forms.ts';
import type { Party } from '../parties/party.ts';
import { findParty } from '../parties/repository.ts';
import type { PhotoGalleries } from './galleries.ts';

const MAX_KEY_LENGTH = 200;

const manualForm = z.strictObject({
  identifier: z
    .string({ error: 'Enter the gallery’s identifier.' })
    .trim()
    .toLowerCase()
    .regex(
      /^[a-z0-9]{32}$/,
      'The identifier is 32 letters and digits, without the rest of the link.',
    ),
  key: z
    .string({ error: 'Enter the gallery’s key.' })
    .trim()
    .min(1, 'Enter the gallery’s key.')
    .max(MAX_KEY_LENGTH, `Use at most ${MAX_KEY_LENGTH} characters.`),
});

interface PartyRoute {
  Params: { slug: string };
}

/** A party's photo gallery: its status, retrying, and entering one by hand. */
export function photoPages(pool: Pool, photos: PhotoGalleries): AdminPages {
  return {
    path: '/parties/:slug/photos',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool, photos);
    },
  };
}

function registerRoutes(
  app: FastifyInstance,
  auth: AdminAuth,
  pool: Pool,
  photos: PhotoGalleries,
): void {
  async function requireParty(request: FastifyRequest<PartyRoute>): Promise<Party> {
    const party = await findParty(pool, request.params.slug);
    if (party === null) throw new RequestError(404, 'This party does not exist.');
    return party;
  }

  async function requireOpenParty(request: FastifyRequest<PartyRoute>): Promise<Party> {
    const party = await requireParty(request);
    if (party.archivedAt !== null) {
      throw new RequestError(409, 'This party is archived. Restore it before changing it.');
    }
    return party;
  }

  /** Saves a change together with its audit entry, then shows the page again. */
  async function change(
    request: FastifyRequest,
    reply: FastifyReply,
    party: Party,
    action: string,
    work: (connection: Connection) => Promise<void>,
  ): Promise<FastifyReply> {
    await inTransaction(pool, async (connection) => {
      await work(connection);
      await auth.recordAudit(connection, {
        adminId: currentAdmin(request).id,
        action,
        entityType: 'party',
        entityId: party.id,
        details: { slug: party.slug },
      });
    });
    return reply.redirect(`/admin/parties/${party.slug}/photos`, 303);
  }

  async function page(
    reply: FastifyReply,
    party: Party,
    form: { values?: unknown; errors?: FieldErrors } = {},
  ): Promise<FastifyReply> {
    return reply.adminView('admin/parties/photos', {
      title: `Photos for ${party.title}`,
      party,
      gallery: await photos.state(pool, party.id),
      guestUrl: await photos.guestUrl(pool, party.id),
      automatic: photos.automatic,
      maxKeyLength: MAX_KEY_LENGTH,
      values: form.values ?? {},
      errors: form.errors ?? {},
    });
  }

  app.get<PartyRoute>('/', async (request, reply) => page(reply, await requireParty(request)));

  app.post<PartyRoute>('/', async (request, reply) => {
    const party = await requireOpenParty(request);
    const form = parseForm(manualForm, request.body);
    if (!form.success) {
      return page(reply.code(422), party, { values: request.body, errors: form.errors });
    }
    return change(request, reply, party, 'party.photos_manual', (connection) =>
      photos.enter(connection, party.id, form.data),
    );
  });

  app.post<PartyRoute>('/retry', async (request, reply) => {
    const party = await requireOpenParty(request);
    if (!photos.automatic) {
      throw new RequestError(409, 'Automatic galleries are not set up. Enter one by hand.');
    }
    return change(request, reply, party, 'party.photos_retry', async (connection) => {
      if (!(await photos.request(connection, party.id))) {
        throw new RequestError(409, 'This party already has a gallery.');
      }
    });
  });
}
