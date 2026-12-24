import type { FastifyReply } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin } from '../admin/auth.ts';
import { idText, parseForm, parseQuery, routeId, type FieldErrors } from '../http/forms.ts';
import { pickAddress } from './address.ts';
import { exportCsv } from './csv.ts';
import { contactForm } from './fields.ts';
import { importRoutes } from './import-pages.ts';
import {
  contactName,
  countContacts,
  getContact,
  listContacts,
  listTags,
  type Contact,
  type ContactFilter,
} from './repository.ts';
import { AddressChangedError, contactService, EmailInUseError } from './service.ts';

const PAGE_SIZE = 100;

const addressVersion = (contact: Contact) => contact.address_updated_at?.toISOString() ?? '';

const filterFields = {
  q: z.string().trim().max(200).default(''),
  tag: z.union([z.literal('').transform(() => null), idText]).default(null),
  archived: z
    .literal('1')
    .optional()
    .transform((value) => value === '1'),
};
const listQuery = z.strictObject({ ...filterFields, page: idText.default(1) });
const exportQuery = z.strictObject(filterFields);

const NOTICES = {
  created: 'Contact added.',
  saved: 'Changes saved.',
  archived: 'Contact archived. You can restore it at any time.',
  restored: 'Contact restored.',
} as const;
type Notice = keyof typeof NOTICES;
const contactQuery = z.strictObject({
  done: z.enum(Object.keys(NOTICES) as [Notice, ...Notice[]]).optional(),
});

function toFilter(query: z.output<typeof exportQuery>): ContactFilter {
  return { search: query.q, tagId: query.tag, archived: query.archived };
}

function filterParameters({ search, tagId, archived }: ContactFilter): URLSearchParams {
  const parameters = new URLSearchParams();
  if (search !== '') parameters.set('q', search);
  if (tagId !== null) parameters.set('tag', String(tagId));
  if (archived) parameters.set('archived', '1');
  return parameters;
}

function withParameters(path: string, parameters: URLSearchParams): string {
  return parameters.size === 0 ? path : `${path}?${parameters.toString()}`;
}

export function contactPages(pool: Pool): AdminPages {
  return {
    path: '/contacts',
    navLabel: 'Contacts',
    register: async (app, auth) => {
      const service = contactService(pool, auth.recordAudit);
      await app.register(importRoutes, { prefix: '/import', pool, service });

      /** Shows the form again with what was typed, or with the saved contact. */
      async function showForm(
        reply: FastifyReply,
        contact: Contact | null,
        {
          submitted,
          errors = {},
          conflict,
          addressChanged = false,
          notice,
        }: {
          submitted?: Record<string, unknown>;
          errors?: FieldErrors;
          conflict?: EmailInUseError['contact'];
          addressChanged?: boolean;
          notice?: string | undefined;
        } = {},
      ) {
        const checkedTags = submitted
          ? [submitted['tag_ids'] ?? []].flat().map(Number)
          : (contact?.tags.map((tag) => tag.id) ?? []);
        return reply.adminView('admin/contacts/form', {
          title: contact ? contactName(contact) : 'Add a contact',
          contact,
          values:
            submitted ?? (contact ? { ...contact, address_version: addressVersion(contact) } : {}),
          checkedTags,
          tags: await listTags(pool),
          errors,
          conflict,
          addressChanged,
          notice,
        });
      }

      async function findContact(params: unknown): Promise<Contact | null> {
        const id = routeId(params);
        return id === null ? null : getContact(pool, id);
      }

      app.get('/', async (request, reply) => {
        const { page, ...query } = parseQuery(listQuery, request.query);
        const filter = toFilter(query);
        const total = await countContacts(pool, filter);
        const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        const current = Math.min(page, pages);
        const pageLink = (number: number) => {
          const parameters = filterParameters(filter);
          parameters.set('page', String(number));
          return withParameters('/admin/contacts', parameters);
        };
        return reply.adminView('admin/contacts/list', {
          title: filter.archived ? 'Archived contacts' : 'Contacts',
          filter,
          total,
          page: current,
          pages,
          contacts: await listContacts(pool, filter, {
            limit: PAGE_SIZE,
            offset: (current - 1) * PAGE_SIZE,
          }),
          tags: await listTags(pool),
          contactName,
          previousLink: current > 1 ? pageLink(current - 1) : null,
          nextLink: current < pages ? pageLink(current + 1) : null,
          exportLink: withParameters('/admin/contacts/export.csv', filterParameters(filter)),
        });
      });

      app.get('/export.csv', async (request, reply) => {
        const filter = toFilter(parseQuery(exportQuery, request.query));
        const contacts = await listContacts(pool, filter, {
          limit: await countContacts(pool, filter),
          offset: 0,
        });
        return reply
          .type('text/csv; charset=utf-8')
          .header('content-disposition', 'attachment; filename="contacts.csv"')
          .send(exportCsv(contacts));
      });

      app.get('/new', (_request, reply) => showForm(reply, null));

      app.post('/', async (request, reply) => {
        const submitted = request.body as Record<string, unknown>;
        const form = parseForm(contactForm, submitted);
        if (!form.success) {
          return showForm(reply.code(422), null, { submitted, errors: form.errors });
        }
        try {
          const id = await service.createContact(currentAdmin(request).id, form.data);
          return await reply.redirect(`/admin/contacts/${id}?done=created`, 303);
        } catch (error) {
          if (!(error instanceof EmailInUseError)) throw error;
          return showForm(reply.code(409), null, { submitted, conflict: error.contact });
        }
      });

      app.get('/:id', async (request, reply) => {
        const contact = await findContact(request.params);
        if (!contact) {
          reply.callNotFound();
          return reply;
        }
        const { done } = parseQuery(contactQuery, request.query);
        return showForm(reply, contact, { notice: done && NOTICES[done] });
      });

      app.post('/:id', async (request, reply) => {
        const contact = await findContact(request.params);
        if (!contact) {
          reply.callNotFound();
          return reply;
        }
        const submitted = request.body as Record<string, unknown>;
        const form = parseForm(contactForm, submitted);
        if (!form.success) {
          return showForm(reply.code(422), contact, { submitted, errors: form.errors });
        }
        try {
          await service.updateContact(currentAdmin(request).id, contact, form.data);
          return await reply.redirect(`/admin/contacts/${contact.id}?done=saved`, 303);
        } catch (error) {
          if (error instanceof AddressChangedError) {
            const latest = (await getContact(pool, contact.id)) ?? contact;
            return showForm(reply.code(409), latest, {
              submitted: {
                ...submitted,
                ...pickAddress(latest),
                address_version: addressVersion(latest),
              },
              addressChanged: true,
            });
          }
          if (!(error instanceof EmailInUseError)) throw error;
          return showForm(reply.code(409), contact, { submitted, conflict: error.contact });
        }
      });

      for (const [action, archived] of [
        ['archive', true],
        ['restore', false],
      ] as const) {
        app.post(`/:id/${action}`, async (request, reply) => {
          const contact = await findContact(request.params);
          if (!contact) {
            reply.callNotFound();
            return reply;
          }
          await service.setArchived(currentAdmin(request).id, contact.id, archived);
          return reply.redirect(`/admin/contacts/${contact.id}?done=${action}d`, 303);
        });
      }
    },
  };
}
