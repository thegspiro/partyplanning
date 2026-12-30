import { afterEach, describe, expect, test } from 'vitest';
import type { AdminPages } from '../../src/admin/area.ts';
import { currentAdmin } from '../../src/admin/auth.ts';
import { buildApp } from '../../src/app.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN } from '../support/fake-admin-auth.ts';

let app: ReturnType<typeof buildApp> | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const pages: AdminPages = {
  path: '/things',
  navLabel: 'Things',
  register: (scope) => {
    scope.get('/', (_request, reply) =>
      reply.adminView('admin/error', { title: '<b>Things</b>', message: 'hello' }),
    );
    scope.post('/', (request) => ({ by: currentAdmin(request).id }));
    scope.get('/broken', () => {
      throw new Error('secret detail');
    });
  },
};

function appWith(withAdmin: boolean) {
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    ...(withAdmin ? { admin: { auth: fakeAdminAuth(), pages: [pages] } } : {}),
  });
  return app;
}

const form = { 'content-type': 'application/x-www-form-urlencoded' };

describe('admin area', () => {
  test('does not exist without authentication configured', async () => {
    expect((await appWith(false).inject('/admin/things')).statusCode).toBe(404);
  });

  test.each(['/admin/things', '/admin/unknown'])('%s needs a session', async (url) => {
    const response = await appWith(true).inject(url);
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/admin/login');
  });

  test('renders pages in the layout, escaped, with security headers', async () => {
    const response = await appWith(true).inject({ url: '/admin/things', headers: SIGNED_IN });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('&lt;b&gt;Things');
    expect(response.body).not.toContain('<b>Things');
    expect(response.body).toContain('<a href="/admin/things" aria-current="page">Things</a>');
    expect(response.body).toContain(CSRF);
    expect(response.headers['content-security-policy']).toContain("script-src 'self'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  test('serves the colors of a party as a stylesheet, to admins only', async () => {
    const instance = appWith(true);
    const get = (file: string, headers = {}) =>
      instance.inject({ url: `/admin/colors/${file}`, headers });
    const response = await get('b5533c.css', SIGNED_IN);
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'private, max-age=86400',
    });
    expect(response.body).toContain('--header: #');
    for (const bad of ['b5533.css', 'B5533C.css', 'b5533c', 'red;}.css', 'b5533c.css.css']) {
      expect((await get(encodeURIComponent(bad), SIGNED_IN)).statusCode).toBe(404);
    }
    expect((await get('b5533c.css')).statusCode).toBe(302);
  });

  test('checks the CSRF token on posts', async () => {
    const instance = appWith(true);
    const post = (payload: string) =>
      instance.inject({
        method: 'POST',
        url: '/admin/things',
        headers: { ...SIGNED_IN, ...form },
        payload,
      });
    expect((await post('_csrf=wrong')).statusCode).toBe(403);
    expect((await post(`_csrf=${CSRF}`)).json()).toEqual({ by: 1 });
  });

  test('hides error details and shows a page for unknown addresses', async () => {
    const instance = appWith(true);
    const broken = await instance.inject({ url: '/admin/things/broken', headers: SIGNED_IN });
    expect(broken.statusCode).toBe(500);
    expect(broken.body).toContain('Something went wrong');
    expect(broken.body).not.toContain('secret detail');
    const missing = await instance.inject({ url: '/admin/nope', headers: SIGNED_IN });
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toContain('Page not found');
  });

  test('serves the stylesheet without a session', async () => {
    const response = await appWith(true).inject('/assets/admin.css');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/css');
  });
});
