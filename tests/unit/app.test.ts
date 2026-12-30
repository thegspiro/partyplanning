import { afterEach, describe, expect, test } from 'vitest';
import { buildApp } from '../../src/app.ts';
import type { Readiness } from '../../src/readiness.ts';

let app: ReturnType<typeof buildApp> | undefined;

function appWith(readiness: Readiness) {
  app = buildApp({ logger: false, checkReadiness: () => Promise.resolve(readiness) });
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('health endpoints', () => {
  test('/healthz is 200 even when the app is not ready', async () => {
    const response = await appWith({ ready: false, reason: 'database_unavailable' }).inject(
      '/healthz',
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  test('/readyz is 200 when ready', async () => {
    const response = await appWith({ ready: true }).inject('/readyz');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  test('/readyz is 503 with the reason when not ready', async () => {
    const response = await appWith({ ready: false, reason: 'migrations_pending' }).inject(
      '/readyz',
    );
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'not_ready', reason: 'migrations_pending' });
  });

  test('an unknown address gives people a page and programs a short answer', async () => {
    const app = appWith({ ready: true });
    const page = await app.inject({ url: '/nope<b>', headers: { accept: 'text/html,*/*' } });
    expect(page.statusCode).toBe(404);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    expect(page.body).toContain('Page not found');
    expect(page.body).not.toContain('nope');
    const answer = await app.inject('/nope');
    expect(answer.statusCode).toBe(404);
    expect(answer.json()).toEqual({ status: 'not_found' });
  });

  test.each(['/healthz', '/readyz'])('%s is hidden from Cloudflare tunnel traffic', async (url) => {
    const response = await appWith({ ready: true }).inject({
      url,
      headers: { 'cf-connecting-ip': '203.0.113.7' },
    });
    expect(response.statusCode).toBe(404);
  });
});

test('serves the QR code reader to browsers, and nothing else of its package', async () => {
  const app = appWith({ ready: true });
  for (const file of ['decode.js', 'index.js']) {
    const script = await app.inject(`/assets/qr/${file}`);
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toContain('javascript');
  }
  expect((await app.inject('/assets/qr/package.json')).statusCode).toBe(404);
  expect((await app.inject('/assets/admin.css')).statusCode).toBe(200);
});
