import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { adminArea, type AdminOptions } from './admin/area.ts';
import { guestPages } from './guest/pages.ts';
import { securityHeaders } from './http/security-headers.ts';
import { renderView } from './http/views.ts';
import { ASSETS_DIR, QR_READER_DIR } from './paths.ts';
import type { ReadinessCheck } from './readiness.ts';

export interface AppOptions {
  logger: NonNullable<FastifyServerOptions['logger']>;
  checkReadiness: ReadinessCheck;
  /** Without this there are no /admin routes at all. */
  admin?: AdminOptions;
  /** The signed-out pages under /admin, such as the login form. */
  loginPages?: (app: FastifyInstance) => Promise<void>;
  /** The pages behind guests' personal links, /i/:token. */
  inviteGuestPages?: (app: FastifyInstance) => Promise<void>;
  /** The picture in emails that shows they were opened. */
  emailTracking?: (app: FastifyInstance) => Promise<void>;
}

export function buildApp({
  logger,
  checkReadiness,
  admin,
  loginPages,
  inviteGuestPages,
  emailTracking,
}: AppOptions): FastifyInstance {
  const app = Fastify({ logger });

  void app.register(cookie);

  // The admin area has a page of its own for this.
  app.setNotFoundHandler(async (request, reply) => {
    reply.code(404).header('cache-control', 'no-store');
    if (request.headers.accept?.includes('text/html') !== true) return { status: 'not_found' };
    await securityHeaders.call(app, request, reply);
    return reply.type('text/html; charset=utf-8').send(
      renderView('guest/error', {
        title: 'Page not found',
        message: 'Nothing is at this address. If you have an invitation, open its link again.',
      }),
    );
  });

  void app.register((health, _options, done) => {
    health.addHook('onRequest', async (request, reply) => {
      // Cloudflare sets this header on everything it forwards, so its presence means the
      // request came through the tunnel, where health details are not exposed.
      if (request.headers['cf-connecting-ip'] !== undefined) {
        await reply.code(404).send({ status: 'not_found' });
        return;
      }
      reply.header('cache-control', 'no-store');
    });

    // Probes run every few seconds; log them only when something is wrong.
    const options = { logLevel: 'warn' } as const;

    health.get('/healthz', options, () => ({ status: 'ok' }));

    health.get('/readyz', options, async (_request, reply) => {
      const readiness = await checkReadiness();
      if (readiness.ready) return { status: 'ready' };
      return reply.code(503).send({ status: 'not_ready', reason: readiness.reason });
    });

    done();
  });

  void app.register(fastifyStatic, { root: ASSETS_DIR, prefix: '/assets/', index: false });
  void app.register(fastifyStatic, {
    root: QR_READER_DIR,
    prefix: '/assets/qr/',
    index: false,
    decorateReply: false,
    // decode.js needs index.js. The rest of the package is not for browsers.
    allowedPath: (path) => path === '/decode.js' || path === '/index.js',
  });
  void app.register(guestPages);
  if (inviteGuestPages) void app.register(inviteGuestPages);
  if (emailTracking) void app.register(emailTracking);
  if (admin) void app.register(adminArea, { ...admin, prefix: '/admin' });
  if (loginPages) void app.register(loginPages, { prefix: '/admin' });

  return app;
}
