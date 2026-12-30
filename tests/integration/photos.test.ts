import { randomBytes } from 'node:crypto';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { dashboardPage } from '../../src/admin/dashboard-page.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { MemtlyError, type GalleryRequest } from '../../src/integrations/memtly/client.ts';
import { createJobRunner } from '../../src/jobs/runner.ts';
import { partyPages } from '../../src/parties/admin-pages.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { photoPages } from '../../src/photos/admin-pages.ts';
import { photoGalleries, type PhotoGalleries } from '../../src/photos/galleries.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ATTEMPTS = 5;

let database: TestDatabase;
let pool: Pool;
let photos: PhotoGalleries;
let app: ReturnType<typeof buildApp>;
let manualOnly: ReturnType<typeof buildApp>;
let jobs: ReturnType<typeof createJobRunner>;
const auth = fakeAdminAuth();

/** What Memtly was asked to create. It refuses while problem is set. */
let created: GalleryRequest[] = [];
let problem: Error | null = null;
let refusedKeys: string[] = [];
let keysToRefuse = 0;
const memtly = {
  acceptsKey: ({ key }: { key: string }) => {
    if (refusedKeys.length >= keysToRefuse) return Promise.resolve(true);
    refusedKeys.push(key);
    return Promise.resolve(false);
  },
  createGallery: (gallery: GalleryRequest) => {
    created.push(gallery);
    return problem ? Promise.reject(problem) : Promise.resolve();
  },
};

function buildTestApp(galleries: PhotoGalleries): ReturnType<typeof buildApp> {
  return buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: {
      auth,
      pages: [
        dashboardPage(pool, { failedGalleries: () => galleries.listFailed(pool) }),
        partyPages(pool, 'America/New_York', galleries),
        photoPages(pool, galleries),
      ],
    },
  });
}

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  await connection.end();
  pool = createPool(database.config);
  const options = {
    publicUrl: new URL('https://memtly.example.com'),
    secrets: createSecretBox(randomBytes(32)),
  };
  photos = photoGalleries({ ...options, memtly });
  app = buildTestApp(photos);
  manualOnly = buildTestApp(photoGalleries({ ...options, memtly: null }));
  jobs = createJobRunner({ pool, handlers: photos.jobs(pool), logger: pino({ level: 'silent' }) });
});

afterAll(async () => {
  await app.close();
  await manualOnly.close();
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  created = [];
  problem = null;
  refusedKeys = [];
  keysToRefuse = 0;
  await pool.query('DELETE FROM jobs');
});

const get = (path: string, from = app) => from.inject({ url: `/admin${path}`, headers: SIGNED_IN });

function post(path: string, fields: Record<string, string> = {}, to = app, csrf = CSRF) {
  return to.inject({
    method: 'POST',
    url: `/admin${path}`,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
  });
}

/** Creates a party through the form and returns its path below /admin. */
async function party(title: string, using = app): Promise<string> {
  const response = await post(
    '/parties',
    {
      title,
      startsAt: '2027-07-15T19:00',
      timezone: 'America/New_York',
      defaultPlusOnes: '0',
      plusOneNames: 'optional',
      guestListVisibility: 'hidden',
    },
    using,
  );
  expect(response.statusCode).toBe(303);
  return String(response.headers.location).slice('/admin'.length);
}

async function row(path: string): Promise<RowDataPacket> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM parties WHERE slug = ?', [
    path.split('/')[2],
  ]);
  if (!rows[0]) throw new Error(`no party ${path}`);
  return rows[0];
}

async function guestUrl(path: string): Promise<string | null> {
  return photos.guestUrl(pool, (await row(path))['id'] as number);
}

async function failEveryAttempt(message: string): Promise<void> {
  problem = new MemtlyError(message);
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    await pool.query('UPDATE jobs SET run_at = UTC_TIMESTAMP(3)');
    await jobs.runDue();
  }
}

describe('automatic galleries', () => {
  test('a new party gets a gallery, and guests get no link until it is ready', async () => {
    const path = await party('Garden party');
    expect((await row(path))['memtly_status']).toBe('pending');
    expect(await guestUrl(path)).toBeNull();
    expect((await get(path)).body).toContain('being created');

    await jobs.runDue();
    expect(created).toHaveLength(1);
    const [gallery] = created;
    expect(gallery?.name).toBe('Garden party');
    expect(gallery?.identifier).toMatch(/^[a-z0-9]{32}$/);
    expect(gallery?.key).toMatch(/^[a-z0-9]{48}$/);
    expect((await row(path))['memtly_status']).toBe('ready');
    expect(await guestUrl(path)).toBe(
      `https://memtly.example.com/Gallery?identifier=${gallery?.identifier ?? ''}&key=${gallery?.key ?? ''}`,
    );
  });

  test('the key is not stored as plain text', async () => {
    const path = await party('Secretive');
    await jobs.runDue();
    const stored = (await row(path))['memtly_gallery_key_enc'] as Buffer;
    expect(stored.includes(created[0]?.key ?? '')).toBe(false);
  });

  test('a key that Memtly cannot use is replaced before the gallery is made', async () => {
    const path = await party('Unlucky');
    keysToRefuse = 2;
    await jobs.runDue();
    expect(created).toHaveLength(1);
    const key = created[0]?.key ?? '';
    expect(new Set([...refusedKeys, key]).size).toBe(3);
    expect((await row(path))['memtly_status']).toBe('ready');
    expect(await guestUrl(path)).toContain(`&key=${key}`);
  });

  test('gives up for now when Memtly accepts no key at all', async () => {
    const path = await party('Hopeless');
    keysToRefuse = Infinity;
    await jobs.runDue();
    expect(created).toHaveLength(0);
    expect(await row(path)).toMatchObject({
      memtly_status: 'pending',
      memtly_error: 'Memtly did not accept any key for the gallery.',
    });
  });

  test('a duplicated party gets its own gallery with a name of its own', async () => {
    const path = await party('Annual');
    await post(`${path}/duplicate`);
    await party('Annual');
    await jobs.runDue();
    expect(created.map(({ name }) => name)).toEqual([
      'Annual',
      'Annual (copy)',
      'Annual (annual-2)',
    ]);
    expect(new Set(created.map(({ identifier }) => identifier)).size).toBe(3);
  });

  test('a long title still fits Memtly’s 100 characters', async () => {
    await party('A'.repeat(200));
    await party('A'.repeat(200));
    await jobs.runDue();
    expect(created.map(({ name }) => name.length)).toEqual([100, 100]);
    expect(created[1]?.name).toMatch(/A \(a+-2\)$/);
  });

  test('a temporary problem is shown, then solved with the same gallery', async () => {
    const path = await party('Hiccup');
    problem = new MemtlyError('Memtly could not be reached.');
    await jobs.runDue();
    expect((await row(path))['memtly_status']).toBe('pending');
    expect((await get(`${path}/photos`)).body).toContain('Memtly could not be reached.');

    problem = null;
    await pool.query('UPDATE jobs SET run_at = UTC_TIMESTAMP(3)');
    await jobs.runDue();
    expect(await row(path)).toMatchObject({ memtly_status: 'ready', memtly_error: null });
    expect(created[1]).toEqual(created[0]);
  });

  test('a lasting problem is shown on the home page until a retry works', async () => {
    const path = await party('Unlucky <party>');
    await failEveryAttempt('Memtly said <no>.');
    expect((await row(path))['memtly_status']).toBe('failed');
    expect(await guestUrl(path)).toBeNull();
    const home = (await get('')).body;
    expect(home).toContain('photo gallery for Unlucky &lt;party&gt;');
    expect(home).toContain(`/admin${path}/photos`);
    expect((await get(`${path}/photos`)).body).toContain('Memtly said &lt;no&gt;.');

    problem = null;
    expect((await post(`${path}/photos/retry`)).statusCode).toBe(303);
    await jobs.runDue();
    expect((await row(path))['memtly_status']).toBe('ready');
    expect((await get('')).body).not.toContain('photo gallery for');
    expect(auth.audit.at(-1)).toMatchObject({ action: 'party.photos_retry', entityType: 'party' });
  });

  test('an unexpected error does not show its details to admins', async () => {
    const path = await party('Internal');
    problem = new TypeError('secret internals');
    await jobs.runDue();
    expect(String((await row(path))['memtly_error'])).not.toContain('internals');
  });

  test('retrying while waiting leaves only one job', async () => {
    const path = await party('Impatient');
    await post(`${path}/photos/retry`);
    await post(`${path}/photos/retry`);
    await jobs.runDue();
    expect(created).toHaveLength(1);
  });

  test('a party from before Memtly was set up can get a gallery', async () => {
    const path = await party('Older', manualOnly);
    expect((await row(path))['memtly_status']).toBe('disabled');
    expect((await get(`${path}/photos`)).body).toContain('Create gallery');
    await post(`${path}/photos/retry`);
    await jobs.runDue();
    expect((await row(path))['memtly_status']).toBe('ready');
  });

  test('retrying never replaces a gallery that works', async () => {
    const path = await party('Working');
    await jobs.runDue();
    const before = await guestUrl(path);
    expect((await post(`${path}/photos/retry`)).statusCode).toBe(409);
    expect(await guestUrl(path)).toBe(before);
  });

  test('creating a gallery does not disturb an admin who is editing the party', async () => {
    const path = await party('Being edited');
    const before = (await row(path))['updated_at'] as Date;
    await jobs.runDue();
    expect((await row(path))['updated_at']).toEqual(before);
  });
});

describe('galleries entered by hand', () => {
  const manual = { identifier: 'b'.repeat(32), key: 'my key & more' };

  test('replace a failed one, and guests see no difference', async () => {
    const path = await party('By hand');
    await failEveryAttempt('no');
    const response = await post(`${path}/photos`, { ...manual, identifier: ` ${'B'.repeat(32)} ` });
    expect(response.statusCode).toBe(303);
    expect(await guestUrl(path)).toBe(
      `https://memtly.example.com/Gallery?identifier=${manual.identifier}&key=my+key+%26+more`,
    );
    expect(auth.audit.at(-1)).toMatchObject({ action: 'party.photos_manual' });
    expect(JSON.stringify(auth.audit.at(-1))).not.toContain('my key');
  });

  test('win over a job that is still waiting', async () => {
    const path = await party('Race');
    await post(`${path}/photos`, manual);
    await jobs.runDue();
    expect(created).toHaveLength(0);
    expect((await row(path))['memtly_gallery_id']).toBe(manual.identifier);
  });

  test('win over a job that is already running', async () => {
    const path = await party('Close race');
    const original = memtly.createGallery;
    memtly.createGallery = async () => {
      await post(`${path}/photos`, manual);
      throw new MemtlyError('too late');
    };
    try {
      await jobs.runDue();
    } finally {
      memtly.createGallery = original;
    }
    expect(await row(path)).toMatchObject({
      memtly_status: 'ready',
      memtly_error: null,
      memtly_gallery_id: manual.identifier,
    });
  });

  test.each([
    ['identifier', { ...manual, identifier: 'https://memtly.example.com' }],
    ['identifier', { ...manual, identifier: 'default' }],
    ['key', { ...manual, key: '  ' }],
    ['key', { ...manual, key: 'k'.repeat(201) }],
  ])('a wrong %s is explained and changes nothing', async (field, fields) => {
    const path = await party('Typo');
    const response = await post(`${path}/photos`, fields);
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain(`id="${field}-error"`);
    expect((await row(path))['memtly_status']).toBe('pending');
  });

  test('work without a service account, which also hides the retry button', async () => {
    const path = await party('No service', manualOnly);
    expect((await get(`${path}/photos`, manualOnly)).body).not.toContain('Create gallery');
    expect((await post(`${path}/photos/retry`, {}, manualOnly)).statusCode).toBe(409);
    expect((await post(`${path}/photos`, manual, manualOnly)).statusCode).toBe(303);
    expect((await row(path))['memtly_status']).toBe('ready');
  });
});

describe('protection', () => {
  test('posts need the CSRF token', async () => {
    const path = await party('Forged');
    expect((await post(`${path}/photos/retry`, {}, app, 'wrong')).statusCode).toBe(403);
    expect((await post(`${path}/photos`, {}, app, 'wrong')).statusCode).toBe(403);
  });

  test('an archived party cannot be changed', async () => {
    const path = await party('Archived');
    await post(`${path}/archive`);
    expect((await post(`${path}/photos/retry`)).statusCode).toBe(409);
    expect(
      (await post(`${path}/photos`, { identifier: 'c'.repeat(32), key: 'k' })).statusCode,
    ).toBe(409);
  });

  test('a party that does not exist is a 404', async () => {
    expect((await get('/parties/nope/photos')).statusCode).toBe(404);
  });
});

test('without Memtly the party page says nothing about photos', async () => {
  const plain = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: { auth, pages: [partyPages(pool, 'America/New_York')] },
  });
  const path = await party('Plain', plain);
  expect((await get(path, plain)).body).not.toContain('Photos');
  await plain.close();
});
