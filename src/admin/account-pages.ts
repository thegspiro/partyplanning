import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import { inTransaction } from '../db/transaction.ts';
import { parseForm, routeId, type FieldErrors } from '../http/forms.ts';
import { findCredentials, lockEnabledAdmins, normalizeEmail, setPassword } from './admins.ts';
import type { AdminPages } from './area.ts';
import { currentAdmin } from './auth.ts';
import { enteredPassword, newPassword, passkeyForm, passkeyName } from './fields.ts';
import { limitAttempts } from './login-attempts.ts';
import { LOCKED_MESSAGE } from './login-pages.ts';
import { listPasskeys, removePasskey, renamePasskey, type passkeyService } from './passkeys.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import {
  countUnusedRecoveryCodes,
  generateRecoveryCodes,
  hashRecoveryCodes,
  replaceRecoveryCodes,
} from './recovery-codes.ts';
import type { SessionAuth } from './session-auth.ts';
import { deleteSessionsOf, type Session } from './sessions.ts';

const NOTICES: Partial<Record<string, string>> = {
  'recovery-used':
    'You signed in with a recovery code. If you no longer have your passkey, add a new one now and remove the old one.',
  'passkey-added': 'The passkey was added.',
  'passkey-renamed': 'The passkey was renamed.',
  'passkey-removed': 'The passkey was removed.',
  'password-changed': 'Your password was changed and your other devices were signed out.',
};

const renameForm = z.strictObject({ nickname: passkeyName });
const confirmForm = z.strictObject({ password: enteredPassword });
const passwordForm = z
  .strictObject({
    current_password: enteredPassword,
    new_password: newPassword,
    new_password_again: z.string(),
  })
  .refine((form) => form.new_password === form.new_password_again, {
    path: ['new_password_again'],
    error: 'The two passwords are different.',
  });

export interface AccountPagesOptions {
  pool: Pool;
  auth: SessionAuth;
  passkeys: ReturnType<typeof passkeyService>;
}

/** The signed-in admin's own passkeys, password and recovery codes. */
export function accountPages({ pool, auth, passkeys }: AccountPagesOptions): AdminPages {
  async function show(request: FastifyRequest, reply: FastifyReply, errors: FieldErrors = {}) {
    const admin = currentAdmin(request);
    const { notice } = request.query as { notice?: unknown };
    return reply.adminView('admin/account', {
      title: 'Your account',
      email: admin.email,
      notice: typeof notice === 'string' && Object.hasOwn(NOTICES, notice) ? NOTICES[notice] : null,
      passkeys: await listPasskeys(pool, admin.id),
      codesLeft: await countUnusedRecoveryCodes(pool, admin.id),
      errors,
    });
  }

  async function fullSession(request: FastifyRequest): Promise<Session> {
    const session = await auth.session(request);
    if (!session) throw new Error('No session on a page that requires one');
    return session;
  }

  /** Returns null if the password is right, or else what to tell the admin. */
  async function passwordError(request: FastifyRequest, password: string): Promise<string | null> {
    const email = normalizeEmail(currentAdmin(request).email);
    const credentials = await findCredentials(pool, email);
    const result = await limitAttempts(pool, { email, ipPrefix: auth.network(request) }, () =>
      verifyPassword(credentials?.passwordHash ?? null, password),
    );
    if (result === 'ok') return null;
    return result === 'locked' ? LOCKED_MESSAGE : 'That is not your current password.';
  }

  return {
    path: '/account',
    navLabel: 'Account',
    register: (app) => {
      app.get('/', (request, reply) => show(request, reply));

      app.post('/passkeys/options', async (request) =>
        passkeys.registrationOptions(await fullSession(request)),
      );

      app.post('/passkeys', async (request, reply) => {
        const form = parseForm(passkeyForm, request.body);
        const session = await fullSession(request);
        if (
          !form.success ||
          !(await passkeys.register(session, form.data.credential, form.data.nickname))
        ) {
          const passkey = 'That passkey was not accepted. Please try again.';
          return show(request, reply.code(422), { passkey });
        }
        return reply.redirect('/admin/account?notice=passkey-added', 303);
      });

      app.post('/passkeys/:id', async (request, reply) => {
        const form = parseForm(renameForm, request.body);
        if (!form.success) {
          return show(request, reply.code(422), { passkey: 'Use at most 100 characters.' });
        }
        const id = routeId(request.params);
        if (id !== null) {
          await inTransaction(pool, (connection) =>
            renamePasskey(connection, currentAdmin(request).id, id, form.data.nickname),
          );
        }
        return reply.redirect('/admin/account?notice=passkey-renamed', 303);
      });

      app.post('/passkeys/:id/delete', async (request, reply) => {
        const adminId = currentAdmin(request).id;
        const id = routeId(request.params);
        const result = await inTransaction(pool, async (connection) => {
          if (id === null) return 'not_found';
          const outcome = await removePasskey(connection, adminId, id);
          if (outcome === 'removed') {
            await auth.recordAudit(connection, {
              adminId,
              action: 'passkey.remove',
              entityType: 'passkey',
              entityId: id,
              details: {},
            });
          }
          return outcome;
        });
        if (result === 'last_one') {
          return show(request, reply.code(409), {
            passkey: 'This is your only passkey. Add another one before you remove it.',
          });
        }
        return reply.redirect('/admin/account?notice=passkey-removed', 303);
      });

      app.post('/password', async (request, reply) => {
        const form = parseForm(passwordForm, request.body);
        if (!form.success) return show(request, reply.code(422), form.errors);
        const wrong = await passwordError(request, form.data.current_password);
        if (wrong !== null) return show(request, reply.code(422), { current_password: wrong });

        const { id: adminId } = currentAdmin(request);
        const session = await fullSession(request);
        const passwordHash = await hashPassword(form.data.new_password);
        await inTransaction(pool, async (connection) => {
          await setPassword(connection, adminId, passwordHash);
          await deleteSessionsOf(connection, adminId, session.id);
          await auth.recordAudit(connection, {
            adminId,
            action: 'password.change',
            entityType: 'admin',
            entityId: adminId,
            details: {},
          });
        });
        return reply.redirect('/admin/account?notice=password-changed', 303);
      });

      app.post('/recovery-codes', async (request, reply) => {
        const form = parseForm(confirmForm, request.body);
        const wrong = form.success
          ? await passwordError(request, form.data.password)
          : 'Enter your password.';
        if (wrong !== null) return show(request, reply.code(422), { password: wrong });

        const { id: adminId } = currentAdmin(request);
        const codes = generateRecoveryCodes();
        const hashes = await hashRecoveryCodes(codes);
        await inTransaction(pool, async (connection) => {
          await lockEnabledAdmins(connection, [adminId]);
          await replaceRecoveryCodes(connection, adminId, hashes);
          await auth.recordAudit(connection, {
            adminId,
            action: 'recovery_codes.replace',
            entityType: 'admin',
            entityId: adminId,
            details: {},
          });
        });
        return reply.adminView('admin/recovery-codes', {
          title: 'Save your new recovery codes',
          codes,
          next: '/admin/account',
        });
      });

      app.post('/sign-out-everywhere', async (request, reply) => {
        const adminId = currentAdmin(request).id;
        await inTransaction(pool, async (connection) => {
          await lockEnabledAdmins(connection, [adminId]);
          await deleteSessionsOf(connection, adminId);
        });
        auth.clearCookie(reply);
        return reply.redirect('/admin/login', 303);
      });
    },
  };
}
