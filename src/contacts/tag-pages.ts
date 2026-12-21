import type { FastifyReply } from 'fastify';
import type { Pool } from 'mysql2/promise';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin } from '../admin/auth.ts';
import { parseForm, routeId, type FieldErrors } from '../http/forms.ts';
import { DEFAULT_TAG_COLOR, tagForm } from './fields.ts';
import { listTags } from './repository.ts';
import { contactService, TagNameInUseError } from './service.ts';

const NAME_IN_USE = { name: 'There is already a tag with this name.' };

export function tagPages(pool: Pool): AdminPages {
  return {
    path: '/tags',
    navLabel: 'Tags',
    register: (app, auth) => {
      const service = contactService(pool, auth.recordAudit);

      async function findTag(params: unknown) {
        const id = routeId(params);
        return (await listTags(pool)).find((tag) => tag.id === id);
      }

      async function showList(reply: FastifyReply, values: object, errors: FieldErrors = {}) {
        return reply.adminView('admin/tags/list', {
          title: 'Tags',
          tags: await listTags(pool),
          values: { color: DEFAULT_TAG_COLOR, ...values },
          errors,
        });
      }

      app.get('/', (_request, reply) => showList(reply, {}));

      app.post('/', async (request, reply) => {
        const submitted = request.body as object;
        const form = parseForm(tagForm, submitted);
        if (!form.success) return showList(reply.code(422), submitted, form.errors);
        try {
          await service.createTag(currentAdmin(request).id, form.data);
        } catch (error) {
          if (!(error instanceof TagNameInUseError)) throw error;
          return showList(reply.code(409), submitted, NAME_IN_USE);
        }
        return reply.redirect('/admin/tags', 303);
      });

      app.get('/:id', async (request, reply) => {
        const tag = await findTag(request.params);
        if (!tag) {
          reply.callNotFound();
          return reply;
        }
        return reply.adminView('admin/tags/edit', {
          title: 'Edit tag',
          tag,
          values: tag,
          errors: {},
        });
      });

      app.post('/:id', async (request, reply) => {
        const tag = await findTag(request.params);
        if (!tag) {
          reply.callNotFound();
          return reply;
        }
        const values = request.body as object;
        const form = parseForm(tagForm, values);
        const title = 'Edit tag';
        if (!form.success) {
          const { errors } = form;
          return reply.code(422).adminView('admin/tags/edit', { title, tag, values, errors });
        }
        try {
          await service.updateTag(currentAdmin(request).id, tag.id, form.data);
        } catch (error) {
          if (!(error instanceof TagNameInUseError)) throw error;
          return reply
            .code(409)
            .adminView('admin/tags/edit', { title, tag, values, errors: NAME_IN_USE });
        }
        return reply.redirect('/admin/tags', 303);
      });

      app.post('/:id/delete', async (request, reply) => {
        const tag = await findTag(request.params);
        if (!tag) {
          reply.callNotFound();
          return reply;
        }
        await service.deleteTag(currentAdmin(request).id, tag);
        return reply.redirect('/admin/tags', 303);
      });
    },
  };
}
