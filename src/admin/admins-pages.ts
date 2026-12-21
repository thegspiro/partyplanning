import type { FastifyReply } from 'fastify';
import type { Connection, Pool } from 'mysql2/promise';
import { z } from 'zod';
import { inTransaction } from '../db/transaction.ts';
import { cleanLine, parseForm, routeId, type FieldErrors } from '../http/forms.ts';
import {
  createAdmin,
  EmailInUseError,
  issueSetupToken,
  listAdmins,
  lockEnabledAdmins,
  setDisabled,
  SETUP_LINK_HOURS,
} from './admins.ts';
import type { AdminPages } from './area.ts';
import { currentAdmin, type AdminAuth } from './auth.ts';
import { deleteSessionsOf } from './sessions.ts';

const inviteForm = z.strictObject({
  email: z.string().trim().pipe(z.email('Enter an email address.').max(254)),
  display_name: z
    .string()
    .transform(cleanLine)
    .pipe(z.string().min(1, 'Enter a name.').max(100, 'Use at most 100 characters.')),
});

/** Inviting and disabling the people who can use /admin. */
export function adminsPages(pool: Pool, baseUrl: URL): AdminPages {
  async function showList(
    reply: FastifyReply,
    data: { values?: object; errors?: FieldErrors; problem?: string } = {},
  ) {
    return reply.adminView('admin/admins/list', {
      title: 'Admins',
      admins: await listAdmins(pool),
      values: {},
      errors: {},
      problem: null,
      ...data,
    });
  }

  function showLink(reply: FastifyReply, token: string) {
    return reply.adminView('admin/admins/setup-link', {
      title: 'Send this setup link',
      link: new URL(`/admin/setup/${token}`, baseUrl).href,
      hours: SETUP_LINK_HOURS,
    });
  }

  function audit(
    auth: AdminAuth,
    connection: Connection,
    adminId: number,
    action: string,
    entityId: number,
  ) {
    return auth.recordAudit(connection, {
      adminId,
      action,
      entityType: 'admin',
      entityId,
      details: {},
    });
  }

  return {
    path: '/admins',
    navLabel: 'Admins',
    register: (app, auth) => {
      app.get('/', (_request, reply) => showList(reply));

      app.post('/', async (request, reply) => {
        const values = request.body as object;
        const form = parseForm(inviteForm, values);
        if (!form.success) return showList(reply.code(422), { values, errors: form.errors });
        try {
          const token = await inTransaction(pool, async (connection) => {
            const id = await createAdmin(connection, {
              email: form.data.email,
              displayName: form.data.display_name,
              passwordHash: null,
            });
            await audit(auth, connection, currentAdmin(request).id, 'admin.invite', id);
            const issued = await issueSetupToken(connection, id);
            if (issued === null) throw new Error('A new admin could not get a setup link');
            return issued;
          });
          return await showLink(reply, token);
        } catch (error) {
          if (!(error instanceof EmailInUseError)) throw error;
          return showList(reply.code(409), { values, errors: { email: error.message } });
        }
      });

      app.post('/:id/setup-link', async (request, reply) => {
        const id = routeId(request.params);
        const token = await inTransaction(pool, async (connection) => {
          if (id === null) return null;
          const issued = await issueSetupToken(connection, id);
          if (issued !== null) {
            await audit(auth, connection, currentAdmin(request).id, 'admin.setup_link', id);
          }
          return issued;
        });
        if (token !== null) return showLink(reply, token);
        return showList(reply.code(409), {
          problem: 'Only an admin who has not chosen a password yet can get a setup link.',
        });
      });

      app.post('/:id/disable', async (request, reply) => {
        const adminId = currentAdmin(request).id;
        const id = routeId(request.params);
        // Whoever is signed in stays enabled, so there is always at least one admin.
        if (id === adminId) {
          return showList(reply.code(409), { problem: 'You cannot disable your own account.' });
        }
        await inTransaction(pool, async (connection) => {
          if (id === null) return;
          // Two admins may be disabling each other. Whoever comes second is no longer an admin.
          const enabled = await lockEnabledAdmins(connection, [adminId, id]);
          if (!enabled.some((admin) => admin.id === adminId)) return;
          if (!(await setDisabled(connection, id, true))) return;
          await deleteSessionsOf(connection, id);
          await audit(auth, connection, adminId, 'admin.disable', id);
        });
        return reply.redirect('/admin/admins', 303);
      });

      app.post('/:id/enable', async (request, reply) => {
        const id = routeId(request.params);
        await inTransaction(pool, async (connection) => {
          if (id === null || !(await setDisabled(connection, id, false))) return;
          await audit(auth, connection, currentAdmin(request).id, 'admin.enable', id);
        });
        return reply.redirect('/admin/admins', 303);
      });
    },
  };
}
