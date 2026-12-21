import type { AdminAuth, AuditEntry } from '../../src/admin/auth.ts';

export const TEST_ADMIN = { id: 1, email: 'admin@example.com', displayName: 'Test Admin' };
export const SIGNED_IN = { 'x-test-admin': '1' };
export const CSRF = 'test-csrf-token';

function submittedToken(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || !('_csrf' in body)) return undefined;
  const field = body._csrf;
  return typeof field === 'object' && field !== null && 'value' in field ? field.value : field;
}

/** Stands in for real sign-in: the x-test-admin header is the session. */
export function fakeAdminAuth(): AdminAuth & { audit: AuditEntry[] } {
  const audit: AuditEntry[] = [];
  return {
    audit,
    requireAdmin: async (request, reply) => {
      if (request.headers['x-test-admin'] === undefined) return reply.redirect('/admin/login');
      request.admin = TEST_ADMIN;
    },
    verifyCsrf: async (request, reply) => {
      if (request.method === 'GET' || request.method === 'HEAD') return;
      if (submittedToken(request.body) !== CSRF) return reply.code(403).send('bad csrf token');
    },
    csrfToken: () => CSRF,
    recordAudit: (_connection, entry) => {
      audit.push(entry);
      return Promise.resolve();
    },
  };
}
