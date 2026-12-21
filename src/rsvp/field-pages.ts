import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { RequestError } from '../http/errors.ts';
import type { FieldErrors } from '../http/forms.ts';
import { lockGuestList } from '../invites/repository.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { parseFieldSettings, parseNewField, type RsvpField } from './fields.ts';
import { insertField, listFields, orderFields, setFieldHidden, updateField } from './repository.ts';

const TYPE_NAMES: Record<RsvpField['type'], string> = {
  text: 'Short text',
  textarea: 'Longer text',
  select: 'Choose one from a list',
  multiselect: 'Choose any from a list',
  checkbox: 'A box to tick',
  number: 'Number',
  yes_no: 'Yes or no',
};
const SCOPE_NAMES: Record<RsvpField['scope'], string> = {
  each_attendee: 'Everyone who is coming',
  invite: 'Once per invite',
};

interface PartyRoute {
  Params: { slug: string };
}
interface FieldRoute {
  Params: { slug: string; key: string };
}

/** The pages where admins choose what a party's RSVP form asks. */
export function fieldPages(pool: Pool): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool);
    },
  };
}

function registerRoutes(app: FastifyInstance, auth: AdminAuth, pool: Pool): void {
  const fieldsPath = (party: Party) => `/admin/parties/${party.slug}/fields`;

  /** Runs one change with its audit entry while no other admin can change the questions. */
  function change(
    request: FastifyRequest,
    party: Party,
    action: string,
    work: (connection: PoolConnection) => Promise<Record<string, unknown>>,
  ): Promise<void> {
    return inTransaction(pool, async (connection) => {
      await lockGuestList(connection, party.id);
      const details = await work(connection);
      await auth.recordAudit(connection, {
        adminId: currentAdmin(request).id,
        action,
        entityType: 'party',
        entityId: party.id,
        details: { slug: party.slug, ...details },
      });
    });
  }

  async function requireField(party: Party, key: string): Promise<RsvpField> {
    const field = (await listFields(pool, party.id)).find((candidate) => candidate.key === key);
    if (!field) throw new RequestError(404, 'This question does not exist.');
    return field;
  }

  async function listPage(
    reply: FastifyReply,
    party: Party,
    values: Record<string, unknown> = {},
    errors: FieldErrors = {},
  ) {
    return reply.adminView('admin/fields/list', {
      title: 'RSVP questions',
      party,
      fields: await listFields(pool, party.id),
      typeNames: TYPE_NAMES,
      scopeNames: SCOPE_NAMES,
      values: { type: 'text', scope: 'each_attendee', ...values },
      errors,
    });
  }

  function editPage(
    reply: FastifyReply,
    party: Party,
    field: RsvpField,
    values: Record<string, unknown>,
    errors: FieldErrors = {},
  ) {
    return reply.adminView('admin/fields/edit', {
      title: 'Edit question',
      party,
      field,
      typeNames: TYPE_NAMES,
      scopeNames: SCOPE_NAMES,
      values,
      errors,
    });
  }

  app.get<PartyRoute>('/:slug/fields', async (request, reply) =>
    listPage(reply, await requireParty(pool, request.params.slug)),
  );

  app.post<PartyRoute>('/:slug/fields', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const values = submittedValues(request);
    const parsed = parseNewField(values);
    if (!parsed.ok) return listPage(reply.code(422), party, values, parsed.errors);
    await change(request, party, 'party.field_add', async (connection) => ({
      fieldId: await insertField(connection, party.id, parsed.field),
    }));
    return reply.redirect(fieldsPath(party), 303);
  });

  app.get<FieldRoute>('/:slug/fields/:key', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const field = await requireField(party, request.params.key);
    return editPage(reply, party, field, {
      label: field.label,
      helpText: field.helpText,
      required: field.required ? 'on' : undefined,
      choices: field.options.choices?.join('\n'),
      min: field.options.min,
      max: field.options.max,
    });
  });

  app.post<FieldRoute>('/:slug/fields/:key', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const field = await requireField(party, request.params.key);
    const values = submittedValues(request);
    const parsed = parseFieldSettings(field.type, values);
    if (!parsed.ok) return editPage(reply.code(422), party, field, values, parsed.errors);
    await change(request, party, 'party.field_update', async (connection) => {
      await updateField(connection, field.id, parsed.field);
      return { fieldId: field.id };
    });
    return reply.redirect(fieldsPath(party), 303);
  });

  for (const [path, hidden] of [
    ['hide', true],
    ['show', false],
  ] as const) {
    app.post<FieldRoute>(`/:slug/fields/:key/${path}`, async (request, reply) => {
      const party = await requireOpenParty(pool, request.params.slug);
      const field = await requireField(party, request.params.key);
      await change(request, party, `party.field_${path}`, async (connection) => {
        await setFieldHidden(connection, field.id, hidden);
        return { fieldId: field.id };
      });
      return reply.redirect(fieldsPath(party), 303);
    });
  }

  for (const [path, step] of [
    ['up', -1],
    ['down', 1],
  ] as const) {
    app.post<FieldRoute>(`/:slug/fields/:key/${path}`, async (request, reply) => {
      const party = await requireOpenParty(pool, request.params.slug);
      const field = await requireField(party, request.params.key);
      await change(request, party, 'party.field_move', async (connection) => {
        const ids = (await listFields(connection, party.id)).map(({ id }) => id);
        const from = ids.indexOf(field.id);
        const to = Math.min(Math.max(from + step, 0), ids.length - 1);
        ids.splice(to, 0, ...ids.splice(from, 1));
        await orderFields(connection, ids);
        return { fieldId: field.id, to: to + 1 };
      });
      return reply.redirect(fieldsPath(party), 303);
    });
  }
}

function submittedValues(request: FastifyRequest): Record<string, unknown> {
  const values = { ...(request.body as Record<string, unknown> | undefined) };
  delete values['_csrf'];
  return values;
}
