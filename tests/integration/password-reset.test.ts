import type { FastifyInstance } from 'fastify';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import type { AdminEmail } from '../../src/admin/password-reset.ts';
import { hashPassword } from '../../src/admin/passwords.ts';
import { signInOptions } from '../../src/admin/sign-in.ts';
import { buildApp } from '../../src/app.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { logSerializers } from '../../src/http/logging.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { Browser } from '../support/browser.ts';
import { SoftwarePasskey } from '../support/software-passkey.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const EMAIL = 'gabriel@example.com';
const PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'a brand new password';

type Message = Parameters<AdminEmail['queueToAdmin']>[1];

let database: TestDatabase;
let pool: Pool;
let app: FastifyInstance;
let adminId: number;
let queueToAdmin: ReturnType<typeof vi.fn<AdminEmail['queueToAdmin']>>;
let logged: string[];

beforeEach(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  adminId = await createAdmin(connection, {
    email: EMAIL,
    displayName: 'Gabriel',
    passwordHash: await hashPassword(PASSWORD),
  });
  await connection.end();
  pool = createPool(database.config);
  queueToAdmin = vi.fn<AdminEmail['queueToAdmin']>(() => Promise.resolve());
  logged = [];
  app = build({ enabled: true, queueToAdmin });
});

afterEach(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

function build(adminEmail?: AdminEmail) {
  return buildApp({
    logger: {
      level: 'info',
      serializers: logSerializers,
      stream: { write: (line: string) => void logged.push(line) },
    },
    checkReadiness: () => Promise.resolve({ ready: true }),
    ...signInOptions({
      pool,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      trustedProxies: ['127.0.0.1/32'],
      pages: [],
      ...(adminEmail && { adminEmail }),
    }),
  });
}

const browser = () => new Browser(app, ORIGIN, { 'cf-connecting-ip': '203.0.113.7' });

async function rows(sql: string) {
  const [result] = await pool.query<RowDataPacket[]>(sql);
  return result;
}

async function enterPassword(page: Browser, password: string) {
  await page.get('/admin/login');
  return page.submit('/admin/login', { email: EMAIL, password });
}

/** First sign-in, which adds the passkey. */
async function enroll() {
  const page = browser();
  const passkey = new SoftwarePasskey(ORIGIN);
  await enterPassword(page, PASSWORD);
  await page.get('/admin/enroll');
  const options = await page.postJson<{ challenge: string }>('/admin/enroll/options');
  await page.submit('/admin/enroll', { credential: passkey.create(options), nickname: 'Phone' });
  expect((await page.get('/admin')).statusCode).toBe(200);
  return { page, passkey };
}

/** Asks for a link and waits until the server, which answers first, is done with it. */
async function askForLink(email = EMAIL) {
  const done = () => logged.filter((line) => line.includes('password reset')).length;
  const before = done();
  const page = browser();
  await page.get('/admin/login/forgot');
  const response = await page.submit('/admin/login/forgot', { email });
  await vi.waitFor(() => {
    expect(done()).toBe(before + 1);
  });
  return response;
}

function lastMessage(): Message {
  const message = queueToAdmin.mock.lastCall?.[1];
  if (!message) throw new Error('No email was queued');
  return message;
}

async function getLink(): Promise<string> {
  await askForLink();
  const path = /<https:\/\/party\.example\.com(\/admin\/reset\/[\w-]{43})>/.exec(
    lastMessage().bodyMd,
  )?.[1];
  if (path === undefined) throw new Error('No link in the email');
  return path;
}

async function choose(page: Browser, link: string, password = NEW_PASSWORD, again = password) {
  await page.get(link);
  return page.submit(link, { password, password_again: again });
}

describe('asking for a reset link', () => {
  test('emails the admin a link and stores only its hash', async () => {
    await enroll();
    const link = await getLink();
    expect(queueToAdmin).toHaveBeenCalledOnce();
    expect(lastMessage().adminId).toBe(adminId);
    const minutesLeft = (lastMessage().expiresAt.getTime() - Date.now()) / 60_000;
    expect(minutesLeft).toBeGreaterThan(59);
    expect(minutesLeft).toBeLessThanOrEqual(60);
    const token = link.split('/').at(-1) ?? '';
    const [stored] = await rows('SELECT token_hash FROM admin_password_resets');
    expect(stored?.['token_hash']).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.['token_hash']).not.toBe(token);
    await browser().get(link);
    expect(logged.join('')).not.toContain(token);
  });

  test('answers the same for unknown and disabled admins, and emails nobody', async () => {
    await enroll();
    const known = await askForLink();
    queueToAdmin.mockClear();
    const unknown = await askForLink('nobody@example.com');
    await pool.execute('UPDATE admins SET disabled_at = UTC_TIMESTAMP(3)');
    const disabled = await askForLink();
    for (const response of [unknown, disabled]) {
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(known.body);
    }
    expect(queueToAdmin).not.toHaveBeenCalled();
  });

  test('an admin without a passkey gets no link, which would be enough to sign in', async () => {
    expect((await askForLink()).statusCode).toBe(200);
    expect(queueToAdmin).not.toHaveBeenCalled();
  });

  test('sends at most three links at a time, even when asked all at once', async () => {
    await enroll();
    const pages = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const page = browser();
        await page.get('/admin/login/forgot');
        return page;
      }),
    );
    await Promise.all(pages.map((page) => page.submit('/admin/login/forgot', { email: EMAIL })));
    await vi.waitFor(() => {
      expect(logged.filter((line) => line.includes('password reset requested'))).toHaveLength(6);
    });
    expect(queueToAdmin).toHaveBeenCalledTimes(3);
    await pool.execute('UPDATE admin_password_resets SET expires_at = UTC_TIMESTAMP(3)');
    await askForLink();
    expect(queueToAdmin).toHaveBeenCalledTimes(4);
  });

  test('keeps no link when the email cannot be queued, and logs why', async () => {
    await enroll();
    queueToAdmin.mockRejectedValueOnce(new Error('queue is broken'));
    expect((await askForLink()).statusCode).toBe(200);
    expect(await rows('SELECT id FROM admin_password_resets')).toHaveLength(0);
    expect(logged.join('')).toContain('queue is broken');
  });

  test('refuses something that is not an email, and forged requests', async () => {
    const page = browser();
    await page.get('/admin/login/forgot');
    expect((await page.submit('/admin/login/forgot', { email: 'nope' })).statusCode).toBe(422);
    const forged = await page.submit('/admin/login/forgot', { email: EMAIL, _csrf: 'nope' });
    expect(forged.statusCode).toBe(403);
  });

  test.each([
    ['there is no email', () => undefined],
    ['email is switched off', () => ({ enabled: false, queueToAdmin })],
  ])('explains the server command when %s', async (_name, adminEmail) => {
    await enroll();
    await app.close();
    app = build(adminEmail());
    const page = browser();
    const shown = await page.get('/admin/login/forgot');
    expect(shown.body).toContain('reset-password --email');
    expect(shown.body).not.toContain('Email me a link');
    await page.get('/admin/login');
    const sent = await page.submit('/admin/login/forgot', { email: EMAIL });
    expect(sent.body).toContain('reset-password --email');
    expect(queueToAdmin).not.toHaveBeenCalled();
  });
});

describe('using a reset link', () => {
  test('changes the password and still needs the passkey', async () => {
    const { page: signedIn, passkey } = await enroll();
    const link = await getLink();
    const page = browser();
    expect((await choose(page, link)).headers.location).toBe('/admin/login/passkey');

    // Neither the admin pages nor adding another passkey is open with the password alone.
    for (const url of ['/admin', '/admin/account', '/admin/enroll']) {
      expect((await page.get(url)).headers.location).toBe('/admin/login/passkey');
    }
    expect((await signedIn.get('/admin')).headers.location).toBe('/admin/login');

    await page.get('/admin/login/passkey');
    const options = await page.postJson<{ challenge: string }>('/admin/login/passkey/options');
    await page.submit('/admin/login/passkey/verify', { credential: passkey.get(options) });
    expect((await page.get('/admin')).statusCode).toBe(200);

    expect((await enterPassword(browser(), PASSWORD)).statusCode).toBe(422);
    expect((await enterPassword(browser(), NEW_PASSWORD)).statusCode).toBe(303);
    expect(await rows("SELECT id FROM audit_log WHERE action = 'password.reset'")).toHaveLength(1);
  });

  test('works once and voids the other links', async () => {
    await enroll();
    const first = await getLink();
    const second = await getLink();
    await choose(browser(), second);
    expect((await browser().get(first)).statusCode).toBe(404);
    expect((await browser().get(second)).statusCode).toBe(404);
  });

  test('two submissions at once change the password once', async () => {
    await enroll();
    const link = await getLink();
    const pages = [browser(), browser()];
    await Promise.all(pages.map((page) => page.get(link)));
    const responses = await Promise.all(
      pages.map((page) =>
        page.submit(link, { password: NEW_PASSWORD, password_again: NEW_PASSWORD }),
      ),
    );
    expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([303, 404]);
  });

  test('a password that is refused leaves the link usable', async () => {
    await enroll();
    const link = await getLink();
    const page = browser();
    expect((await choose(page, link, 'short')).statusCode).toBe(422);
    expect((await choose(page, link, NEW_PASSWORD, 'something else')).statusCode).toBe(422);
    expect((await choose(page, link)).statusCode).toBe(303);
  });

  test.each([
    ['expired', 'UPDATE admin_password_resets SET expires_at = UTC_TIMESTAMP(3)'],
    ['for a disabled admin', 'UPDATE admins SET disabled_at = UTC_TIMESTAMP(3)'],
    ['for an admin whose passkeys were reset', 'UPDATE admins SET must_enroll_passkey = TRUE'],
  ])('is refused when it is %s', async (_name, change) => {
    await enroll();
    const link = await getLink();
    const page = browser();
    await page.get(link);
    await pool.execute(change);
    const refused = await page.submit(link, {
      password: NEW_PASSWORD,
      password_again: NEW_PASSWORD,
    });
    expect(refused.statusCode).toBe(404);
    expect((await page.get(link)).statusCode).toBe(404);
  });

  test('changing the password on the account page voids it', async () => {
    const { page } = await enroll();
    const link = await getLink();
    await page.get('/admin/account');
    await page.submit('/admin/account/password', {
      current_password: PASSWORD,
      new_password: NEW_PASSWORD,
      new_password_again: NEW_PASSWORD,
    });
    expect((await browser().get(link)).statusCode).toBe(404);
  });
});
