import type { FastifyInstance } from 'fastify';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { hashPassword } from '../../src/admin/passwords.ts';
import { signInOptions } from '../../src/admin/sign-in.ts';
import { buildApp } from '../../src/app.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { Browser } from '../support/browser.ts';
import { SoftwarePasskey } from '../support/software-passkey.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const EMAIL = 'gabriel@example.com';
const PASSWORD = 'correct horse battery';
const SESSION = '__Host-party_admin';

let database: TestDatabase;
let pool: Pool;
let app: FastifyInstance;
let adminId: number;

beforeEach(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  adminId = await createAdmin(connection, {
    email: EMAIL,
    displayName: 'Gabriel <b>',
    passwordHash: await hashPassword(PASSWORD),
  });
  await connection.end();
  pool = createPool(database.config);
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    ...signInOptions({
      pool,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      trustedProxies: ['127.0.0.1/32'],
      pages: [],
    }),
  });
});

afterEach(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

function browser(ip = '203.0.113.7') {
  return new Browser(app, ORIGIN, { 'cf-connecting-ip': ip });
}

async function rows(sql: string, values: (string | number)[] = []) {
  const [result] = await pool.execute<RowDataPacket[]>(sql, values);
  return result;
}

async function enterPassword(page: Browser, password = PASSWORD, email = EMAIL) {
  await page.get('/admin/login');
  return page.submit('/admin/login', { email, password });
}

/** First sign-in: password, new passkey, and the recovery codes that are shown once. */
async function enroll(page = browser()) {
  const passkey = new SoftwarePasskey(ORIGIN);
  await enterPassword(page);
  await page.get('/admin/enroll');
  const options = await page.postJson<{ challenge: string }>('/admin/enroll/options');
  const response = await page.submit('/admin/enroll', {
    credential: passkey.create(options),
    nickname: 'Phone',
  });
  const codes = [...response.body.matchAll(/[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}/g)].map(
    ([code]) => code,
  );
  await page.get('/admin');
  return { page, passkey, codes, response };
}

async function usePasskey(page: Browser, passkey: SoftwarePasskey) {
  await page.get('/admin/login/passkey');
  const options = await page.postJson<{ challenge: string }>('/admin/login/passkey/options');
  return page.submit('/admin/login/passkey/verify', { credential: passkey.get(options) });
}

describe('signing in', () => {
  test('every admin page sends a stranger to the login page', async () => {
    for (const url of [
      '/admin',
      '/admin/account',
      '/admin/admins',
      '/admin/enroll',
      '/admin/nope',
    ]) {
      const response = await browser().get(url);
      expect([url, response.statusCode, response.headers.location]).toEqual([
        url,
        303,
        '/admin/login',
      ]);
    }
  });

  test('a first sign-in goes through passkey enrolment and shows ten recovery codes', async () => {
    const page = browser();
    const afterPassword = await enterPassword(page);
    expect(afterPassword.statusCode).toBe(303);
    expect(afterPassword.headers.location).toBe('/admin/enroll');
    expect((await page.get('/admin')).headers.location).toBe('/admin/enroll');

    const { codes, response } = await enroll(page);
    expect(response.statusCode).toBe(200);
    expect(codes).toHaveLength(10);
    const home = await page.get('/admin');
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('Gabriel &lt;b&gt;');
    expect(home.body).not.toContain('Gabriel <b>');
  });

  test('later sign-ins need the password and then the passkey', async () => {
    const { passkey } = await enroll();
    const page = browser();
    expect((await enterPassword(page)).headers.location).toBe('/admin/login/passkey');
    expect((await page.get('/admin')).headers.location).toBe('/admin/login/passkey');
    const before = page.cookies.get(SESSION);
    expect((await usePasskey(page, passkey)).headers.location).toBe('/admin');
    expect((await page.get('/admin')).statusCode).toBe(200);
    expect(page.cookies.get(SESSION)).not.toBe(before);
  });

  test('a password alone cannot add a passkey to an admin who has one', async () => {
    await enroll();
    const page = browser();
    await enterPassword(page);
    expect((await page.get('/admin/enroll')).headers.location).toBe('/admin/login/passkey');
    await page.get('/admin/login/passkey');
    await expect(page.postJson('/admin/enroll/options')).rejects.toThrow('303');
    const answer = new SoftwarePasskey(ORIGIN).create({ challenge: 'x' });
    const response = await page.submit('/admin/enroll', { credential: answer, nickname: 'Evil' });
    expect(response.headers.location).toBe('/admin/login/passkey');
    expect(await rows('SELECT id FROM admin_passkeys')).toHaveLength(1);
  });

  test("another admin's passkey is refused", async () => {
    await enroll();
    const page = browser();
    await enterPassword(page);
    const response = await usePasskey(page, new SoftwarePasskey(ORIGIN));
    expect(response.statusCode).toBe(422);
    expect((await page.get('/admin')).statusCode).toBe(303);
  });

  test('a passkey answer works once and only for this site', async () => {
    const { passkey } = await enroll();
    const page = browser();
    await enterPassword(page);
    await page.get('/admin/login/passkey');
    const options = await page.postJson<{ challenge: string }>('/admin/login/passkey/options');
    const phished = new SoftwarePasskey('https://evil.example');
    Object.assign(phished, { id: passkey.id, keys: Reflect.get(passkey, 'keys') as object });
    const wrongSite = await page.submit('/admin/login/passkey/verify', {
      credential: phished.get(options),
    });
    expect(wrongSite.statusCode).toBe(422);
    // The failed answer used up the challenge, so a correct answer to it is too late.
    const late = await page.submit('/admin/login/passkey/verify', {
      credential: passkey.get(options),
    });
    expect(late.statusCode).toBe(422);
    expect((await usePasskey(page, passkey)).statusCode).toBe(303);
  });

  test('unknown email, wrong password and disabled admin look the same', async () => {
    const wrong = await enterPassword(browser(), 'wrong password');
    const unknown = await enterPassword(browser('198.51.100.1'), PASSWORD, 'nobody@example.com');
    await pool.execute('UPDATE admins SET disabled_at = UTC_TIMESTAMP(3)');
    const disabled = await enterPassword(browser('192.0.2.1'));
    const visible = (body: string) => body.replace(/ value="[^"]*"/g, '');
    for (const response of [wrong, unknown, disabled]) {
      expect(response.statusCode).toBe(422);
      expect(visible(response.body)).toBe(visible(wrong.body));
    }
  });

  test('sets a hardened cookie and stores only its hash', async () => {
    const response = await enterPassword(browser());
    const cookie = String(response.headers['set-cookie']);
    for (const part of [`${SESSION}=`, 'HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) {
      expect(cookie).toContain(part);
    }
    const token = response.cookies.find(({ name }) => name === SESSION)?.value ?? '';
    const [session] = await rows('SELECT id, ip_prefix FROM admin_sessions');
    expect(session?.['id']).not.toBe(token);
    expect(session?.['ip_prefix']).toBe('203.0.113.0/24');
  });
});

describe('lockout', () => {
  test('locks an email after five wrong passwords, whatever the network', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await enterPassword(browser(`203.0.${attempt}.7`), 'wrong password');
      expect(response.statusCode).toBe(422);
    }
    const locked = await enterPassword(browser('198.51.100.1'));
    expect(locked.statusCode).toBe(429);
    await pool.execute('UPDATE login_attempts SET created_at = created_at - INTERVAL 16 MINUTE');
    expect((await enterPassword(browser('198.51.100.1'))).statusCode).toBe(303);
  });

  test('locks a network that tries many emails', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await enterPassword(browser(), PASSWORD, `guess${attempt}@example.com`);
    }
    expect((await enterPassword(browser('203.0.113.99'))).statusCode).toBe(429);
    expect((await enterPassword(browser('198.51.100.1'))).statusCode).toBe(303);
  });

  test('twenty guesses at once still get at most five tries', async () => {
    const pages = Array.from({ length: 20 }, (_, index) => browser(`10.0.${index}.1`));
    const results = await Promise.all(pages.map((page) => enterPassword(page, 'wrong password')));
    expect(results.filter(({ statusCode }) => statusCode === 422).length).toBeLessThanOrEqual(5);
  });

  test('the right password without the passkey does not clear earlier failures', async () => {
    await enroll();
    for (let attempt = 0; attempt < 4; attempt += 1) await enterPassword(browser(), 'wrong');
    expect((await enterPassword(browser())).statusCode).toBe(303);
    expect((await enterPassword(browser(), 'wrong')).statusCode).toBe(422);
    expect((await enterPassword(browser())).statusCode).toBe(429);
  });
});

describe('forged requests', () => {
  test.each([
    ['a missing token', { _csrf: '' }, {}],
    ['another site', {}, { origin: 'https://evil.example' }],
    ['no origin', {}, { origin: '' }],
  ])('%s is refused at login', async (_name, fields, headers) => {
    const page = browser();
    await page.get('/admin/login');
    const credentials = { email: EMAIL, password: PASSWORD };
    const response = await page.submit('/admin/login', { ...credentials, ...fields }, headers);
    expect(response.statusCode).toBe(403);
    expect(await rows('SELECT id FROM admin_sessions')).toHaveLength(0);
  });

  test('are refused on signed-in pages too', async () => {
    const { page } = await enroll();
    const response = await page.submit('/admin/account/sign-out-everywhere', { _csrf: 'nope' });
    expect(response.statusCode).toBe(403);
    expect((await page.get('/admin')).statusCode).toBe(200);
  });
});

describe('sessions', () => {
  test('logging out ends the session on the server', async () => {
    const { page } = await enroll();
    const stolen = page.cookies.get(SESSION) ?? '';
    await page.submit('/admin/logout');
    expect(page.cookies.has(SESSION)).toBe(false);
    page.cookies.set(SESSION, stolen);
    expect((await page.get('/admin')).statusCode).toBe(303);
  });

  test.each([
    ['twelve idle hours', 'last_seen_at = last_seen_at - INTERVAL 12 HOUR'],
    ['thirty days', 'expires_at = expires_at - INTERVAL 30 DAY'],
  ])('end after %s', async (_name, change) => {
    const { page } = await enroll();
    await pool.execute(`UPDATE admin_sessions SET ${change}`);
    expect((await page.get('/admin')).statusCode).toBe(303);
  });
});

describe('requests that overlap', () => {
  /** Runs changes in a transaction and commits it once the requests are waiting for its locks. */
  async function overlap<T>(changes: string[], waiting: number, requests: () => Promise<T>) {
    const other = await mysql.createConnection(connectionOptions(database.config));
    try {
      await other.beginTransaction();
      for (const sql of changes) await other.query(sql);
      const responses = requests();
      await vi.waitFor(
        async () => {
          const locks = await rows(
            `SELECT DISTINCT ENGINE_TRANSACTION_ID FROM performance_schema.data_locks
              WHERE OBJECT_SCHEMA = ? AND LOCK_STATUS = 'WAITING'`,
            [database.config.name],
          );
          expect(locks).toHaveLength(waiting);
        },
        { timeout: 5000, interval: 20 },
      );
      return { other, responses };
    } catch (error) {
      await other.end();
      throw error;
    }
  }

  test('a passkey sign-in fails if it was signed out everywhere meanwhile', async () => {
    const { passkey } = await enroll();
    const page = browser();
    await enterPassword(page);
    const { other, responses } = await overlap(
      ['UPDATE admin_passkeys SET nickname = nickname, sign_count = sign_count + 1'],
      1,
      () => usePasskey(page, passkey),
    );
    await other.query('DELETE FROM admin_sessions');
    await other.commit();
    await other.end();
    expect((await responses).headers.location).toBe('/admin/login');
    expect(await rows('SELECT id FROM admin_sessions')).toHaveLength(0);
    expect((await page.get('/admin')).headers.location).toBe('/admin/login');
  });

  test('a recovery code is not used up if its sign-in was signed out everywhere meanwhile', async () => {
    const { codes } = await enroll();
    const page = browser();
    await enterPassword(page);
    await page.get('/admin/login/recovery');
    const { other, responses } = await overlap(['SELECT id FROM admins FOR UPDATE'], 1, () =>
      page.submit('/admin/login/recovery', { code: codes[0] ?? '' }),
    );
    await other.query('DELETE FROM admin_sessions');
    await other.commit();
    await other.end();
    expect((await responses).headers.location).toBe('/admin/login');
    expect(await rows('SELECT id FROM admin_sessions')).toHaveLength(0);
    expect(await rows('SELECT id FROM admin_recovery_codes WHERE used_at IS NULL')).toHaveLength(
      10,
    );
  });

  test('an enrolment that was ended meanwhile leaves no recovery codes nobody has seen', async () => {
    const page = browser();
    await enterPassword(page);
    await page.get('/admin/enroll');
    const options = await page.postJson<{ challenge: string }>('/admin/enroll/options');
    const credential = new SoftwarePasskey(ORIGIN).create(options);
    const { other, responses } = await overlap(['SELECT id FROM admins FOR UPDATE'], 1, () =>
      page.submit('/admin/enroll', { credential, nickname: 'Phone' }),
    );
    await other.query('DELETE FROM admin_sessions');
    await other.commit();
    await other.end();
    expect((await responses).headers.location).toBe('/admin/login');
    expect(await rows('SELECT id FROM admin_recovery_codes')).toHaveLength(0);
  });

  test('the old password stops working even for a sign-in that is under way', async () => {
    const page = browser();
    const { other, responses } = await overlap(
      ["UPDATE admins SET password_hash = 'changed'"],
      1,
      () => enterPassword(page),
    );
    await other.commit();
    await other.end();
    expect((await responses).statusCode).toBe(422);
    expect(await rows('SELECT id FROM admin_sessions')).toHaveLength(0);
  });

  test('two admins who disable each other at once cannot both succeed', async () => {
    const { page } = await enroll();
    const email = 'partner@example.com';
    const partnerId = await createAdmin(pool, {
      email,
      displayName: 'Partner',
      passwordHash: await hashPassword(PASSWORD),
    });
    const partner = browser('198.51.100.1');
    await enterPassword(partner, PASSWORD, email);
    await pool.execute("UPDATE admin_sessions SET stage = 'full'");
    await Promise.all([page.get('/admin/admins'), partner.get('/admin/admins')]);
    const { other, responses } = await overlap(['SELECT id FROM admins FOR UPDATE'], 2, () =>
      Promise.all([
        page.submit(`/admin/admins/${partnerId}/disable`),
        partner.submit(`/admin/admins/${adminId}/disable`),
      ]),
    );
    await other.commit();
    await other.end();
    expect((await responses).map(({ statusCode }) => statusCode)).toEqual([303, 303]);
    expect(await rows('SELECT id FROM admins WHERE disabled_at IS NULL')).toHaveLength(1);
    expect(await rows("SELECT id FROM audit_log WHERE action = 'admin.disable'")).toHaveLength(1);
  });
});

describe('recovery codes', () => {
  test('a code replaces the passkey once', async () => {
    const { codes } = await enroll();
    const code = codes[3] ?? '';
    const page = browser();
    await enterPassword(page);
    await page.get('/admin/login/recovery');
    expect((await page.submit('/admin/login/recovery', { code })).headers.location).toBe(
      '/admin/account?notice=recovery-used',
    );
    expect((await page.get('/admin/account?notice=recovery-used')).body).toContain('9 of 10');

    const again = browser();
    await enterPassword(again);
    await again.get('/admin/login/recovery');
    expect((await again.submit('/admin/login/recovery', { code })).statusCode).toBe(422);
  });

  test('regenerating needs the password and voids the old codes', async () => {
    const { page, codes } = await enroll();
    await page.get('/admin/account');
    const refused = await page.submit('/admin/account/recovery-codes', { password: 'wrong' });
    expect(refused.statusCode).toBe(422);
    const renewed = await page.submit('/admin/account/recovery-codes', { password: PASSWORD });
    expect(renewed.statusCode).toBe(200);
    expect(renewed.body).not.toContain(codes[0]);

    const other = browser();
    await enterPassword(other);
    await other.get('/admin/login/recovery');
    const old = await other.submit('/admin/login/recovery', { code: codes[0] ?? '' });
    expect(old.statusCode).toBe(422);
    expect(
      await rows("SELECT id FROM audit_log WHERE action = 'recovery_codes.replace'"),
    ).toHaveLength(1);
  });

  test('the dashboard warns at three codes left', async () => {
    const { page } = await enroll();
    await pool.execute('UPDATE admin_recovery_codes SET used_at = UTC_TIMESTAMP(3) LIMIT 6');
    expect((await page.get('/admin')).body).not.toContain('recovery codes left');
    await pool.execute(
      'UPDATE admin_recovery_codes SET used_at = UTC_TIMESTAMP(3) WHERE used_at IS NULL LIMIT 1',
    );
    expect((await page.get('/admin')).body).toContain('3 recovery codes left');
  });
});

describe('account', () => {
  test('a second passkey can be added, renamed and removed, but never the last one', async () => {
    const { page } = await enroll();
    await page.get('/admin/account');
    const options = await page.postJson<{ challenge: string }>('/admin/account/passkeys/options');
    const second = new SoftwarePasskey(ORIGIN);
    await page.submit('/admin/account/passkeys', {
      credential: second.create(options),
      nickname: 'Laptop',
    });
    const [first, added] = await rows('SELECT id FROM admin_passkeys ORDER BY id');
    const firstId = first?.['id'] as number;
    const addedId = added?.['id'] as number;
    await page.submit(`/admin/account/passkeys/${addedId}`, { nickname: 'Old laptop' });
    expect((await page.get('/admin/account')).body).toContain('Old laptop');

    await page.submit(`/admin/account/passkeys/${firstId}/delete`);
    const refused = await page.submit(`/admin/account/passkeys/${addedId}/delete`);
    expect(refused.statusCode).toBe(409);
    expect(await rows('SELECT id FROM admin_passkeys')).toHaveLength(1);
  });

  test('changing the password signs out other devices and needs the current one', async () => {
    const { page, passkey } = await enroll();
    const other = browser();
    await enterPassword(other);
    await usePasskey(other, passkey);
    await page.get('/admin/account');
    const change = (current: string) =>
      page.submit('/admin/account/password', {
        current_password: current,
        new_password: 'a brand new password',
        new_password_again: 'a brand new password',
      });
    expect((await change('wrong')).statusCode).toBe(422);
    expect((await change(PASSWORD)).statusCode).toBe(303);
    expect((await page.get('/admin')).statusCode).toBe(200);
    expect((await other.get('/admin')).statusCode).toBe(303);
    expect((await enterPassword(browser(), 'a brand new password')).statusCode).toBe(303);
  });
});

describe('admins', () => {
  async function invite(page: Browser) {
    await page.get('/admin/admins');
    const response = await page.submit('/admin/admins', {
      email: ' Partner@Example.com ',
      display_name: 'Partner',
    });
    const link = /https:\/\/party\.example\.com(\/admin\/setup\/[\w-]+)/.exec(response.body)?.[1];
    return { response, link: link ?? '' };
  }

  test('an invited admin sets a password through a one-time link, then enrols', async () => {
    const { page } = await enroll();
    const { link } = await invite(page);
    const partner = browser('198.51.100.1');
    expect((await partner.get(link)).body).toContain('partner@example.com');
    const short = await partner.submit(link, { password: 'short', password_again: 'short' });
    expect(short.statusCode).toBe(422);
    const fields = { password: 'partner password', password_again: 'partner password' };
    expect((await partner.submit(link, fields)).headers.location).toBe('/admin/enroll');
    expect((await browser('192.0.2.1').get(link)).statusCode).toBe(404);
  });

  test('the setup link button goes away once a password is set, before the passkey', async () => {
    const { page } = await enroll();
    const { link } = await invite(page);
    expect((await page.get('/admin/admins')).body).toContain('New setup link');
    const partner = browser('198.51.100.1');
    await partner.get(link);
    await partner.submit(link, {
      password: 'partner password',
      password_again: 'partner password',
    });
    const list = (await page.get('/admin/admins')).body;
    expect(list).toContain('Setting up');
    expect(list).not.toContain('New setup link');
  });

  test('a new link voids the old one, and there is none once a password is set', async () => {
    const { page } = await enroll();
    const { link } = await invite(page);
    const [partner] = await rows("SELECT id FROM admins WHERE display_name = 'Partner'");
    const partnerId = partner?.['id'] as number;
    expect((await page.submit(`/admin/admins/${partnerId}/setup-link`)).statusCode).toBe(200);
    expect((await browser().get(link)).statusCode).toBe(404);
    expect((await page.submit(`/admin/admins/${adminId}/setup-link`)).statusCode).toBe(409);
  });

  test('a setup link expires', async () => {
    const { page } = await enroll();
    const { link } = await invite(page);
    await pool.execute('UPDATE admins SET setup_expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND');
    expect((await browser().get(link)).statusCode).toBe(404);
  });

  test('disabling an admin ends their sessions, and nobody can disable themselves', async () => {
    const { page } = await enroll();
    const { link } = await invite(page);
    const partner = browser('198.51.100.1');
    await partner.get(link);
    await partner.submit(link, {
      password: 'partner password',
      password_again: 'partner password',
    });
    const [row] = await rows("SELECT id FROM admins WHERE display_name = 'Partner'");
    await page.submit(`/admin/admins/${row?.['id'] as number}/disable`);
    expect((await partner.get('/admin/enroll')).headers.location).toBe('/admin/login');
    expect((await page.submit(`/admin/admins/${adminId}/disable`)).statusCode).toBe(409);
  });

  test('an email can be used once', async () => {
    const { page } = await enroll();
    await invite(page);
    expect((await invite(page)).response.statusCode).toBe(409);
  });
});
