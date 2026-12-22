import formbody from '@fastify/formbody';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Connection, Pool } from 'mysql2/promise';
import { z } from 'zod';
import { inTransaction } from '../db/transaction.ts';
import { parseForm } from '../http/forms.ts';
import { securityHeaders } from '../http/security-headers.ts';
import { renderView } from '../http/views.ts';
import {
  completeSetup,
  findAdminBySetupToken,
  findCredentials,
  lockEnabledAdmins,
  normalizeEmail,
} from './admins.ts';
import { enteredPassword, newPassword, passkeyForm } from './fields.ts';
import { limitAttempts, recordSignIn } from './login-attempts.ts';
import type { passkeyService } from './passkeys.ts';
import {
  completePasswordReset,
  findAdminByResetToken,
  requestPasswordReset,
  RESET_LINK_MINUTES,
  type AdminEmail,
} from './password-reset.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import {
  findRecoveryCode,
  generateRecoveryCodes,
  hashRecoveryCodes,
  redeemRecoveryCode,
  replaceRecoveryCodes,
} from './recovery-codes.ts';
import { nextStep, type SessionAuth } from './session-auth.ts';
import { deleteSession, type Session } from './sessions.ts';

export const LOCKED_MESSAGE = 'Too many failed attempts. Wait a while, then try again.';
const PASSKEY_FAILED = 'That passkey was not accepted. Please try again.';

const loginForm = z.strictObject({ email: z.string().max(254), password: enteredPassword });
const forgotForm = z.strictObject({ email: z.string().trim().pipe(z.email().max(254)) });
const passkeyAnswerForm = z.strictObject({ credential: z.string().max(20_000) });
const recoveryForm = z.strictObject({ code: z.string().max(100) });
/** For a setup link and for a reset link. */
const choosePasswordForm = z
  .strictObject({ password: newPassword, password_again: z.string() })
  .refine((form) => form.password === form.password_again, {
    path: ['password_again'],
    error: 'The two passwords are different.',
  });

export interface LoginPagesOptions {
  pool: Pool;
  auth: SessionAuth;
  passkeys: ReturnType<typeof passkeyService>;
  baseUrl: URL;
  /** Null when the server cannot send email. */
  adminEmail: AdminEmail | null;
}

/** The pages before a full session: password and its reset, passkey, recovery code, setup. */
export function loginPages({ pool, auth, passkeys, baseUrl, adminEmail }: LoginPagesOptions) {
  function show(request: FastifyRequest, reply: FastifyReply, view: string, data: object) {
    const html = renderView(view, {
      admin: null,
      csrfToken: auth.csrfToken(request),
      error: null,
      ...data,
    });
    return reply.type('text/html; charset=utf-8').send(html);
  }

  const showLogin = (request: FastifyRequest, reply: FastifyReply, data: object = {}) =>
    show(request, reply, 'admin/login/password', { title: 'Sign in', email: '', ...data });

  const showPasskey = (request: FastifyRequest, reply: FastifyReply, data: object = {}) =>
    show(request, reply, 'admin/login/passkey', { title: 'Use your passkey', ...data });

  const showEnroll = (request: FastifyRequest, reply: FastifyReply, data: object = {}) =>
    show(request, reply, 'admin/login/enroll', { title: 'Set up a passkey', ...data });

  const showRecovery = (request: FastifyRequest, reply: FastifyReply, data: object = {}) =>
    show(request, reply, 'admin/login/recovery', { title: 'Use a recovery code', ...data });

  const showForgot = (request: FastifyRequest, reply: FastifyReply, data: object = {}) =>
    show(request, reply, 'admin/login/forgot', {
      title: 'Forgot your password?',
      email: '',
      canEmail: adminEmail !== null,
      ...data,
    });

  /** Returns the session if it is at this step. Otherwise sends the visitor where they belong. */
  async function sessionAt(step: string, request: FastifyRequest, reply: FastifyReply) {
    const session = await auth.session(request);
    if (session && nextStep(session) === step) return session;
    await reply.redirect(nextStep(session), 303);
    return null;
  }

  /**
   * Replaces the half-finished session with a full one under a new cookie. Returns false if that
   * session was ended meanwhile, for example by signing out everywhere on another device. The
   * changes are saved only together with the full session, and can refuse it by returning false.
   */
  async function finish(
    request: FastifyRequest,
    reply: FastifyReply,
    session: Session,
    changes: (connection: Connection) => Promise<boolean> = () => Promise.resolve(true),
  ): Promise<boolean> {
    const finished = await inTransaction(pool, async (connection) => {
      await lockEnabledAdmins(connection, [session.admin.id]);
      if (!(await deleteSession(connection, session.id))) return false;
      if (!(await changes(connection))) return false;
      await auth.startSession(connection, request, reply, {
        adminId: session.admin.id,
        stage: 'full',
      });
      return true;
    });
    if (!finished) {
      request.log.warn({ adminId: session.admin.id }, 'sign-in was ended before it finished');
      return false;
    }
    await recordSignIn(pool, {
      email: normalizeEmail(session.admin.email),
      ipPrefix: auth.network(request),
    });
    request.log.info({ adminId: session.admin.id }, 'admin signed in');
    return true;
  }

  /** Returns false if the admin was disabled or got a new password since it was checked. */
  async function startPasswordSession(
    request: FastifyRequest,
    reply: FastifyReply,
    checked: { id: number; passwordHash: string | null },
  ): Promise<boolean> {
    const previous = await auth.session(request);
    return inTransaction(pool, async (connection) => {
      const [admin] = await lockEnabledAdmins(connection, [checked.id]);
      if (admin?.passwordHash !== checked.passwordHash) return false;
      if (previous) await deleteSession(connection, previous.id);
      await auth.startSession(connection, request, reply, {
        adminId: checked.id,
        stage: 'password_ok',
      });
      return true;
    });
  }

  return async function register(app: FastifyInstance): Promise<void> {
    app.addHook('onRequest', securityHeaders);
    app.addHook('onRequest', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      await auth.prepareVisitor(request, reply);
    });
    app.addHook('preHandler', auth.verifyCsrf);
    app.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.statusCode ?? 500;
      if (status >= 500) request.log.error({ err: error }, 'sign-in request failed');
      else request.log.info({ err: error }, 'sign-in request rejected');
      const html = renderView('admin/error', {
        admin: null,
        title: status >= 500 ? 'Something went wrong' : 'That did not work',
        message:
          status >= 500 ? 'The server could not finish this. Please try again.' : error.message,
      });
      return reply.code(status).type('text/html; charset=utf-8').send(html);
    });
    await app.register(formbody);

    app.get('/login', async (request, reply) => {
      const session = await auth.session(request);
      if (session?.stage === 'full') return reply.redirect('/admin', 303);
      return showLogin(request, reply);
    });

    app.post('/login', async (request, reply) => {
      const form = parseForm(loginForm, request.body);
      if (!form.success) {
        return showLogin(request, reply.code(422), { error: 'Enter your email and password.' });
      }
      const email = normalizeEmail(form.data.email);
      const admin = await findCredentials(pool, email);
      const attempter = { email, ipPrefix: auth.network(request) };
      const result = await limitAttempts(pool, attempter, () =>
        verifyPassword(admin?.passwordHash ?? null, form.data.password),
      );
      const signedIn =
        result === 'ok' && admin !== null && (await startPasswordSession(request, reply, admin));
      if (!signedIn) {
        request.log.warn({ ...attempter, result }, 'admin sign-in failed');
        return result === 'locked'
          ? showLogin(request, reply.code(429), { email, error: LOCKED_MESSAGE })
          : showLogin(request, reply.code(422), {
              email,
              error: 'The email or password is not right.',
            });
      }
      return reply.redirect(admin.mustEnrollPasskey ? ENROLL_STEP : PASSKEY_STEP, 303);
    });

    app.get('/login/forgot', (request, reply) => showForgot(request, reply));

    app.post('/login/forgot', async (request, reply) => {
      if (adminEmail === null) return showForgot(request, reply);
      const form = parseForm(forgotForm, request.body);
      if (!form.success) {
        return showForgot(request, reply.code(422), { error: 'Enter your email address.' });
      }
      // Answers before looking the email up, so neither the page nor its timing shows whether
      // the email belongs to an admin.
      await show(request, reply, 'admin/login/forgot-sent', {
        title: 'Check your email',
        minutes: RESET_LINK_MINUTES,
      });
      try {
        const result = await requestPasswordReset(pool, { baseUrl, adminEmail }, form.data.email);
        request.log.info({ ipPrefix: auth.network(request), result }, 'password reset requested');
      } catch (error) {
        request.log.error({ err: error }, 'password reset email could not be queued');
      }
      return reply;
    });

    app.get('/reset/:token', async (request, reply) => {
      const admin = await findAdminByResetToken(pool, linkToken(request));
      if (!admin) return showResetGone(request, reply);
      return showReset(request, reply, { email: admin.email });
    });

    app.post('/reset/:token', async (request, reply) => {
      const token = linkToken(request);
      const admin = await findAdminByResetToken(pool, token);
      if (!admin) return showResetGone(request, reply);
      const form = parseForm(choosePasswordForm, request.body);
      if (!form.success) {
        const { errors } = form;
        return showReset(request, reply.code(422), { email: admin.email, errors });
      }
      const passwordHash = await hashPassword(form.data.password);
      const completed = await inTransaction(pool, async (connection) => {
        if (!(await completePasswordReset(connection, admin.id, token, passwordHash))) return false;
        // Stands for the password only. The passkey or a recovery code is still to come.
        await auth.startSession(connection, request, reply, {
          adminId: admin.id,
          stage: 'password_ok',
        });
        return true;
      });
      if (!completed) return showResetGone(request, reply);
      request.log.info({ adminId: admin.id }, 'admin password reset');
      return reply.redirect(PASSKEY_STEP, 303);
    });

    app.get('/login/passkey', async (request, reply) => {
      if (!(await sessionAt(PASSKEY_STEP, request, reply))) return reply;
      return showPasskey(request, reply);
    });

    app.post('/login/passkey/options', async (request, reply) => {
      const session = await sessionAt(PASSKEY_STEP, request, reply);
      return session ? passkeys.authenticationOptions(session) : reply;
    });

    app.post('/login/passkey/verify', async (request, reply) => {
      const session = await sessionAt(PASSKEY_STEP, request, reply);
      if (!session) return reply;
      const form = parseForm(passkeyAnswerForm, request.body);
      if (!form.success || !(await passkeys.authenticate(session, form.data.credential))) {
        request.log.warn({ adminId: session.admin.id }, 'passkey refused');
        return showPasskey(request, reply.code(422), { error: PASSKEY_FAILED });
      }
      const finished = await finish(request, reply, session);
      return reply.redirect(finished ? '/admin' : '/admin/login', 303);
    });

    app.get('/login/recovery', async (request, reply) => {
      if (!(await sessionAt(PASSKEY_STEP, request, reply))) return reply;
      return showRecovery(request, reply);
    });

    app.post('/login/recovery', async (request, reply) => {
      const session = await sessionAt(PASSKEY_STEP, request, reply);
      if (!session) return reply;
      const { admin } = session;
      const form = parseForm(recoveryForm, request.body);
      const attempter = { email: normalizeEmail(admin.email), ipPrefix: auth.network(request) };
      const code = { id: null as number | null };
      const result = await limitAttempts(pool, attempter, async () => {
        code.id = form.success ? await findRecoveryCode(pool, admin.id, form.data.code) : null;
        return code.id !== null;
      });
      if (result !== 'ok' || code.id === null) {
        request.log.warn({ adminId: admin.id, result }, 'recovery code refused');
        return result === 'locked'
          ? showRecovery(request, reply.code(429), { error: LOCKED_MESSAGE })
          : showRecovery(request, reply.code(422), {
              error: 'That code is not right, or it has been used already.',
            });
      }
      const codeId = code.id;
      const finished = await finish(request, reply, session, async (connection) => {
        if (!(await redeemRecoveryCode(connection, codeId))) return false;
        await auth.recordAudit(connection, {
          adminId: admin.id,
          action: 'recovery_code.use',
          entityType: 'admin',
          entityId: admin.id,
          details: {},
        });
        return true;
      });
      return reply.redirect(finished ? '/admin/account?notice=recovery-used' : '/admin/login', 303);
    });

    app.get('/enroll', async (request, reply) => {
      if (!(await sessionAt(ENROLL_STEP, request, reply))) return reply;
      return showEnroll(request, reply);
    });

    app.post('/enroll/options', async (request, reply) => {
      const session = await sessionAt(ENROLL_STEP, request, reply);
      return session ? passkeys.registrationOptions(session) : reply;
    });

    app.post('/enroll', async (request, reply) => {
      const session = await sessionAt(ENROLL_STEP, request, reply);
      if (!session) return reply;
      const form = parseForm(passkeyForm, request.body);
      if (
        !form.success ||
        !(await passkeys.register(session, form.data.credential, form.data.nickname))
      ) {
        return showEnroll(request, reply.code(422), { error: PASSKEY_FAILED });
      }
      const codes = generateRecoveryCodes();
      const hashes = await hashRecoveryCodes(codes);
      const finished = await finish(request, reply, session, async (connection) => {
        await replaceRecoveryCodes(connection, session.admin.id, hashes);
        return true;
      });
      if (!finished) return reply.redirect('/admin/login', 303);
      return show(request, reply, 'admin/recovery-codes', {
        title: 'Save your recovery codes',
        codes,
        next: '/admin',
      });
    });

    app.get('/setup/:token', async (request, reply) => {
      const admin = await findAdminBySetupToken(pool, linkToken(request));
      if (!admin) return showSetupGone(request, reply);
      return showSetup(request, reply, { email: admin.email });
    });

    app.post('/setup/:token', async (request, reply) => {
      const token = linkToken(request);
      const admin = await findAdminBySetupToken(pool, token);
      if (!admin) return showSetupGone(request, reply);
      const form = parseForm(choosePasswordForm, request.body);
      if (!form.success) {
        const { errors } = form;
        return showSetup(request, reply.code(422), { email: admin.email, errors });
      }
      const passwordHash = await hashPassword(form.data.password);
      const completed = await inTransaction(pool, async (connection) => {
        if (!(await completeSetup(connection, token, passwordHash))) return false;
        await auth.recordAudit(connection, {
          adminId: admin.id,
          action: 'admin.setup',
          entityType: 'admin',
          entityId: admin.id,
          details: {},
        });
        await auth.startSession(connection, request, reply, {
          adminId: admin.id,
          stage: 'password_ok',
        });
        return true;
      });
      return completed ? reply.redirect(ENROLL_STEP, 303) : showSetupGone(request, reply);
    });

    app.post('/logout', async (request, reply) => {
      const session = await auth.session(request);
      if (session) await deleteSession(pool, session.id);
      auth.clearCookie(reply);
      return reply.redirect('/admin/login', 303);
    });
  };

  function showSetup(request: FastifyRequest, reply: FastifyReply, data: object) {
    const path = `/admin/setup/${linkToken(request)}`;
    return show(request, reply, 'admin/login/choose-password', {
      title: 'Choose your password',
      path,
      next: 'You will set up a passkey next.',
      errors: {},
      ...data,
    });
  }

  function showReset(request: FastifyRequest, reply: FastifyReply, data: object) {
    return show(request, reply, 'admin/login/choose-password', {
      title: 'Choose a new password',
      path: `/admin/reset/${linkToken(request)}`,
      next: 'This signs you out everywhere. You will use your passkey next.',
      errors: {},
      ...data,
    });
  }

  function showResetGone(request: FastifyRequest, reply: FastifyReply) {
    return show(request, reply.code(404), 'admin/error', {
      title: 'This link no longer works',
      message:
        'It has expired or was used already. Choose "Forgot your password?" on the sign-in page to get a new one.',
    });
  }

  function showSetupGone(request: FastifyRequest, reply: FastifyReply) {
    return show(request, reply.code(404), 'admin/error', {
      title: 'This link no longer works',
      message: 'It has expired or was used already. Ask another admin for a new one.',
    });
  }
}

const PASSKEY_STEP = '/admin/login/passkey';
const ENROLL_STEP = '/admin/enroll';

function linkToken(request: FastifyRequest): string {
  return (request.params as { token: string }).token;
}
