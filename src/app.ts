import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { ReadinessCheck } from './readiness.ts';

export interface AppOptions {
  logger: NonNullable<FastifyServerOptions['logger']>;
  checkReadiness: ReadinessCheck;
}

export function buildApp({ logger, checkReadiness }: AppOptions): FastifyInstance {
  const app = Fastify({ logger });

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

  return app;
}
