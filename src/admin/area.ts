import formbody from '@fastify/formbody';
import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import { securityHeaders } from '../http/security-headers.ts';
import { renderView } from '../http/views.ts';
import type { AdminAuth } from './auth.ts';

export interface AdminPages {
  /** Relative to /admin, for example /contacts. Every route in register sits below it. */
  path: string;
  /** Text of the navigation link, or null for none. */
  navLabel: string | null;
  register: (app: FastifyInstance, auth: AdminAuth) => void | Promise<void>;
}

export interface AdminOptions {
  auth: AdminAuth;
  pages: readonly AdminPages[];
}

declare module 'fastify' {
  interface FastifyReply {
    /** Renders a view that uses the admin layout, adding admin, csrfToken, nav and currentPath. */
    adminView: (name: string, data: { title: string } & Record<string, unknown>) => FastifyReply;
  }
}

/** Registers every page module under /admin, behind the admin session and CSRF checks. */
export async function adminArea(
  app: FastifyInstance,
  { auth, pages }: AdminOptions,
): Promise<void> {
  const nav = pages.flatMap(({ path, navLabel }) =>
    navLabel === null ? [] : [{ label: navLabel, path: `/admin${path}` }],
  );

  app.decorateRequest('admin', null);
  app.decorateReply('adminView', function (this: FastifyReply, name, data) {
    const { request } = this;
    const html = renderView(name, {
      ...data,
      admin: request.admin,
      csrfToken: request.admin === null ? '' : auth.csrfToken(request),
      nav,
      currentPath: request.url.split('?', 1)[0],
    });
    return this.type('text/html; charset=utf-8').send(html);
  });

  app.addHook('onRequest', securityHeaders);
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
  });
  app.addHook('onRequest', auth.requireAdmin);
  app.addHook('preHandler', auth.verifyCsrf);

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).adminView('admin/error', {
      title: 'Page not found',
      message: 'This page does not exist, or what it showed has been removed.',
    }),
  );
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error({ err: error }, 'admin request failed');
    else request.log.info({ err: error }, 'admin request rejected');
    return reply.code(status).adminView('admin/error', {
      title: status >= 500 ? 'Something went wrong' : 'That did not work',
      message:
        status >= 500 ? 'The server could not finish this. Please try again.' : error.message,
    });
  });

  await app.register(formbody);
  for (const { path, register } of pages) {
    await app.register(async (scope) => register(scope, auth), { prefix: path });
  }
}
