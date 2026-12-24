import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { partyPages } from '../../src/parties/admin-pages.ts';
import { findParty } from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { listFields } from '../../src/rsvp/repository.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

let database: TestDatabase;
let pool: Pool;
let app: ReturnType<typeof buildApp>;
const auth = fakeAdminAuth();

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  await connection.end();
  pool = createPool(database.config);
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: { auth, pages: [partyPages(pool, 'America/New_York')] },
  });
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

const get = (path: string) => app.inject({ url: `/admin/parties${path}`, headers: SIGNED_IN });

function post(path: string, fields: Record<string, string> = {}, csrf = CSRF) {
  return app.inject({
    method: 'POST',
    url: `/admin/parties${path}`,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
  });
}

const form = {
  title: 'Summer party',
  descriptionMd: 'Bring **snacks**\n\n<script>alert(1)</script>',
  startsAt: '2027-07-15T19:00',
  endsAt: '2027-07-15T22:00',
  timezone: 'America/New_York',
  venueName: 'Our garden',
  address: '1 Main St, Springfield',
  mapUrlOverride: '',
  rsvpDeadlineAt: '',
  allowRsvpEdits: 'on',
  defaultPlusOnes: '1',
  plusOneNames: 'optional',
  guestListVisibility: 'hidden',
};

/** Creates a party through the form and returns its path below /admin/parties. */
async function create(title: string): Promise<string> {
  const response = await post('', { ...form, title });
  expect(response.statusCode).toBe(303);
  const location = String(response.headers.location);
  expect(location).toMatch(/^\/admin\/parties\/[a-z0-9-]+$/);
  return location.slice('/admin/parties'.length);
}

async function updatedAt(path: string): Promise<string> {
  const party = await findParty(pool, path.slice(1));
  if (!party) throw new Error(`no party ${path}`);
  return party.updatedAt.toISOString();
}

test('every page and action needs a session', async () => {
  for (const [method, path] of [
    ['GET', ''],
    ['GET', '/x/preview'],
    ['POST', '/x/status'],
  ] as const) {
    const response = await app.inject({ method, url: `/admin/parties${path}` });
    expect(response.headers.location).toBe('/admin/login');
  }
});

test('posts without the CSRF token change nothing', async () => {
  const path = await create('Forged');
  expect((await post(`${path}/status`, { status: 'active' }, 'wrong')).statusCode).toBe(403);
  expect((await findParty(pool, path.slice(1)))?.status).toBe('draft');
});

describe('creating and editing', () => {
  test('the new form starts with the default time zone', async () => {
    const response = await get('/new');
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('<option value="America/New_York" selected>');
  });

  test('a created party is listed, shown and audited', async () => {
    const path = await create('Listed & shown');
    expect((await get('')).body).toContain('Listed &amp; shown');
    const page = await get(path);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Thursday, July 15, 2027');
    expect(auth.audit.at(-1)).toMatchObject({ adminId: 1, action: 'party.create' });
  });

  test('a starting point sets the food and leads to the next page', async () => {
    const dinner = (await get('/new?from=dinner')).body;
    expect(dinner).toContain('name="startFrom" value="dinner"');
    expect(dinner).not.toMatch(/name="offerMaybe"[^>]* checked/);
    expect((await get('/new')).body).toMatch(/name="offerMaybe"[^>]* checked/);

    const response = await post('', { ...form, title: 'From dinner', startFrom: 'dinner' });
    expect(response.headers.location).toBe('/admin/parties/from-dinner/food');
    expect(auth.audit.at(-1)?.details).toMatchObject({ startFrom: 'dinner' });
    const party = await findParty(pool, 'from-dinner');
    expect(party).toMatchObject({ servingStyle: 'plated', offerMaybe: false });
    const fields = await listFields(pool, party?.id ?? 0);
    expect(fields.map(({ label }) => label).slice(0, 3)).toEqual(['Starter', 'Main', 'Dessert']);
    // Nothing unfinished reaches guests.
    expect((await get('/from-dinner/preview')).body).not.toContain('Starter');

    await post('', { ...form, title: 'From potluck', startFrom: 'potluck' });
    const potluck = await findParty(pool, 'from-potluck');
    expect(potluck).toMatchObject({ servingStyle: 'potluck', showPotluck: true });
    expect((await listFields(pool, potluck?.id ?? 0))[0]).toMatchObject({
      purpose: 'potluck',
      isHidden: false,
    });

    const birthday = await post('', { ...form, title: 'From birthday', startFrom: 'birthday' });
    const next = String(birthday.headers.location).slice('/admin/parties'.length);
    expect((await get(next)).body).toContain('Suggested for this kind of party');
  });

  test('a mistake keeps the starting point, and an unknown one is refused', async () => {
    const mistake = await post('', { ...form, title: '', startFrom: 'potluck' });
    expect(mistake.statusCode).toBe(422);
    expect(mistake.body).toContain('name="startFrom" value="potluck"');
    expect((await post('', { ...form, startFrom: 'rave' })).statusCode).toBe(400);
  });

  test('a rejected form keeps what was typed and points at the problem', async () => {
    const response = await post('', { ...form, title: 'Keep <me>', startsAt: '' });
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain('value="Keep &lt;me&gt;"');
    expect(response.body).toContain('Enter a start date and time');
    expect(response.body).toContain('aria-invalid="true"');
  });

  test('an edit is saved', async () => {
    const path = await create('Before');
    expect((await get(`${path}/edit`)).body).toContain('value="2027-07-15T19:00"');
    const response = await post(path, {
      ...form,
      title: 'After',
      updatedAt: await updatedAt(path),
    });
    expect(response.statusCode).toBe(303);
    expect((await get(path)).body).toContain('After');
  });

  test('an edit made over someone else’s asks first, then can be saved', async () => {
    const path = await create('Two admins');
    const opened = await updatedAt(path);
    await post(path, { ...form, title: 'Partner edit', updatedAt: opened });

    const conflict = await post(path, { ...form, title: 'My edit', updatedAt: opened });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain('value="My edit"');
    expect((await findParty(pool, path.slice(1)))?.title).toBe('Partner edit');

    const offered = /name="updatedAt" value="([^"]+)"/.exec(conflict.body)?.[1] ?? '';
    await post(path, { ...form, title: 'My edit', updatedAt: offered });
    expect((await findParty(pool, path.slice(1)))?.title).toBe('My edit');
  });

  test.each(['/nope', '/nope/edit', '/nope/preview', '/nope/calendar.ics'])(
    '%s is a 404',
    async (path) => {
      expect((await get(path)).statusCode).toBe(404);
    },
  );
});

describe('status', () => {
  test('rejects a status that does not exist', async () => {
    const path = await create('Bad status');
    expect((await post(`${path}/status`, { status: 'paused' })).statusCode).toBe(400);
  });

  test('ending a party swaps the guest page for the ended page', async () => {
    const path = await create('Closing');
    await post(`${path}/status`, { status: 'active' });
    expect((await get(`${path}/preview`)).body).toContain('Our garden');

    await post(`${path}/status`, { status: 'ended' });
    const preview = await get(`${path}/preview`);
    expect(preview.body).toContain('This event has ended');
    expect(preview.body).not.toContain('Our garden');
  });

  test('archiving needs the party to be off, and an archived party cannot be edited', async () => {
    const path = await create('Old party');
    await post(`${path}/status`, { status: 'active' });
    expect((await post(`${path}/archive`)).statusCode).toBe(409);

    await post(`${path}/status`, { status: 'ended' });
    expect((await post(`${path}/archive`)).statusCode).toBe(303);
    expect((await get('')).body).not.toContain('Old party');
    expect((await get('?archived=1')).body).toContain('Old party');
    expect((await get(`${path}/edit`)).statusCode).toBe(409);
    expect((await post(`${path}/status`, { status: 'active' })).statusCode).toBe(409);

    expect((await post(`${path}/restore`)).statusCode).toBe(303);
    expect((await get('')).body).toContain('Old party');
  });
});

test('duplicating opens the copy for editing', async () => {
  const path = await create('Yearly');
  const response = await post(`${path}/duplicate`);
  expect(response.headers.location).toBe('/admin/parties/yearly-copy/edit');
  expect((await get('/yearly-copy/edit')).body).toContain('value="Yearly (copy)"');
});

test('notes can be added, edited and deleted from the party page', async () => {
  const path = await create('With notes');
  await post(`${path}/notes`, { body: 'Ran out of <ice>' });
  const page = (await get(path)).body;
  expect(page).toContain('Ran out of &lt;ice&gt;');
  const action = /action="\/admin\/parties(\/with-notes\/notes\/\d+)"/.exec(page)?.[1] ?? '';

  await post(action, { body: 'Buy more ice' });
  expect((await get(path)).body).toContain('Buy more ice');
  await post(`${action}/delete`);
  expect((await get(path)).body).not.toContain('Buy more ice');

  expect((await post(`${path}/notes`, { body: '  ' })).statusCode).toBe(422);
  expect((await post(`${path}/notes/999999`, { body: 'x' })).statusCode).toBe(404);
});

describe('extra details', () => {
  test('are saved, shown to the right guests, and removed when blank', async () => {
    const path = await create('Extras');
    const saved = await post(`${path}/details`, {
      dress_code: 'Garden **casual** <b>',
      parking: 'Use gate 4',
      parking_after_yes: 'on',
      hotels: '  ',
      updatedAt: await updatedAt(path),
    });
    expect(saved.statusCode).toBe(303);
    expect(auth.audit.at(-1)).toMatchObject({ action: 'party.update_details' });
    expect((await get(`${path}/details`)).body).toContain('Use gate 4');

    const before = (await get(`${path}/preview`)).body;
    expect(before).toContain('Garden <strong>casual</strong> &lt;b&gt;');
    expect(before).not.toMatch(/gate 4|Where to stay/);
    expect(before).toContain('More details appear here once you say yes.');
    const after = (await get(`${path}/preview?reply=yes`)).body;
    expect(after).toContain('Use gate 4');
    expect(after).not.toContain('More details appear');

    await post(`${path}/details`, { updatedAt: await updatedAt(path) });
    expect((await get(`${path}/preview?reply=yes`)).body).not.toContain('Dress code');
  });

  test('a save over someone else’s change asks first, and mistakes keep the text', async () => {
    const path = await create('Extras twice');
    const opened = await updatedAt(path);
    await post(`${path}/details`, { kids: 'Welcome', updatedAt: opened });
    const conflict = await post(`${path}/details`, { kids: 'Adults only', updatedAt: opened });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain('Adults only');
    expect((await get(`${path}/details`)).body).toContain('Welcome');

    const tooLong = await post(`${path}/details`, {
      kids: 'x'.repeat(5001),
      updatedAt: await updatedAt(path),
    });
    expect(tooLong.statusCode).toBe(422);
    expect(tooLong.body).toContain('Use at most 5,000 characters');
  });

  test('an archived party shows them without a way to save', async () => {
    const path = await create('Extras archived');
    await post(`${path}/archive`);
    const page = await get(`${path}/details`);
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain('Save details');
    expect((await post(`${path}/details`, { kids: 'x' })).statusCode).toBe(409);
  });
});

describe('guest info page', () => {
  test('shows the details, map, calendar link and safe description', async () => {
    const path = await create('Info page');
    const { body, headers } = await get(`${path}/preview`);
    expect(body).toContain('7:00 PM to 10:00 PM EDT');
    expect(body).toContain('1 Main St, Springfield');
    expect(body).toContain('https://www.google.com/maps/search/?api=1&amp;query=1%20Main%20St');
    expect(body).toContain(`href="/admin/parties${path}/calendar.ics"`);
    expect(body).toContain('<strong>snacks</strong>');
    expect(body).not.toContain('<script>alert');
    expect(headers['content-security-policy']).toContain("default-src 'self'");
  });

  test('leaves out what the party does not have', async () => {
    const path = await create('Bare');
    await post(path, {
      ...form,
      title: 'Bare',
      descriptionMd: '',
      venueName: '',
      address: '',
      updatedAt: await updatedAt(path),
    });
    const { body } = await get(`${path}/preview`);
    expect(body).not.toMatch(/Where|google/);
  });

  test('the calendar file downloads with the location', async () => {
    const path = await create('Calendar');
    const response = await get(`${path}/calendar.ics`);
    expect(response.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="calendar.ics"');
    expect(response.body).toMatch(/^UID:[0-9a-f-]{36}\r$/m);
    expect(response.body).toContain('LOCATION:Our garden\\, 1 Main St\\, Springfield');
    // Calendars show plain text, so formatting marks would be read as they are.
    expect(response.body).toContain('DESCRIPTION:Bring snacks\\n\\n<script>');
  });
});

test('/ended is public and has security headers', async () => {
  const response = await app.inject('/ended');
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain('This event has ended');
  expect(response.headers['content-security-policy']).toContain("default-src 'self'");
});
