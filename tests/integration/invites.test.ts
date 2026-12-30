import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { inTransaction } from '../../src/db/transaction.ts';
import { createOutbox } from '../../src/email/outbox.ts';
import { invitePages } from '../../src/invites/admin-pages.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import { listInvites, type Invite } from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import type { Party, PartyDetails } from '../../src/parties/party.ts';
import {
  createParty,
  duplicateParty,
  findParty,
  setPartyStatus,
  updateParty,
} from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { photoGalleries } from '../../src/photos/galleries.ts';
import { fieldPages } from '../../src/rsvp/field-pages.ts';
import { foodPages } from '../../src/rsvp/food-pages.ts';
import { findRsvp, listFields, listHistory } from '../../src/rsvp/repository.ts';
import { responsePages } from '../../src/rsvp/response-pages.ts';
import { themePages } from '../../src/themes/theme-pages.ts';
import { Browser } from '../support/browser.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const links = inviteLinks(new URL(ORIGIN), createSecretBox(Buffer.alloc(32, 7)));
const photos = photoGalleries({
  publicUrl: new URL('https://memtly.example.com'),
  secrets: createSecretBox(Buffer.alloc(32, 7)),
  memtly: null,
});
const auth = fakeAdminAuth();
const uploadDir = mkdtempSync(join(tmpdir(), 'party-uploads-'));

let database: TestDatabase;
let pool: Pool;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  await createAdmin(connection, { ...TEST_ADMIN, passwordHash: null });
  await connection.end();
  pool = createPool(database.config);
});

afterAll(async () => {
  await pool.end();
  await database.drop();
});

// A new app for each test also starts its rate limits afresh.
beforeEach(() => {
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: {
      auth,
      pages: [
        invitePages(pool, links),
        fieldPages(pool),
        foodPages(pool),
        themePages(pool, uploadDir),
        responsePages(pool),
      ],
    },
    inviteGuestPages: inviteGuestPages({
      pool,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      trustedProxies: [],
      uploadDir,
      outbox: createOutbox({ secrets: createSecretBox(Buffer.alloc(32, 7)), enabled: false }),
      photos,
    }),
  });
  return () => app.close();
});

const details: PartyDetails = {
  title: 'Garden party',
  descriptionMd: 'Bring *snacks*',
  startsAt: new Date('2099-07-15T23:00:00Z'),
  endsAt: null,
  timezone: 'America/New_York',
  venueName: 'Our garden',
  address: '1 Main St',
  mapUrlOverride: null,
  rsvpDeadlineAt: null,
  rsvpLocked: false,
  addressAfterYes: false,
  offerMaybe: true,
  yesLabel: null,
  maybeLabel: null,
  noLabel: null,
  allowRsvpEdits: true,
  maxHeadcount: null,
  defaultPlusOnes: 1,
  plusOneNames: 'optional',
  guestListVisibility: 'hidden',
};

async function party(changes: Partial<PartyDetails> = {}): Promise<Party> {
  const slug = await createParty(pool, { ...details, ...changes }, TEST_ADMIN.id);
  const created = await reload(slug);
  await setPartyStatus(pool, created.id, 'active');
  return reload(slug);
}

async function reload(slug: string): Promise<Party> {
  const found = await findParty(pool, slug);
  if (!found) throw new Error(`no party ${slug}`);
  return found;
}

async function change(target: Party, changes: Partial<PartyDetails>): Promise<void> {
  const current = await reload(target.slug);
  expect(await updateParty(pool, current, { ...current, ...changes })).toBe(true);
}

const contact = (first_name: string, dietary: string | null = null) =>
  insertContact(pool, {
    first_name,
    last_name: null,
    display_name: null,
    email: null,
    notes: null,
    dietary,
    accessibility: null,
  });

const admin = (path: string) => app.inject({ url: `/admin/parties/${path}`, headers: SIGNED_IN });

function post(path: string, fields: [string, string][] = [], csrf = CSRF) {
  return app.inject({
    method: 'POST',
    url: `/admin/parties/${path}`,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams([['_csrf', csrf], ...fields]).toString(),
  });
}

/** Invites contacts through the admin form and returns the party's invites. */
async function invite(
  target: Party,
  contactIds: number[],
  mode: 'each' | 'together' = 'each',
): Promise<Invite[]> {
  const ids = contactIds.map((id): [string, string] => ['contact_ids', String(id)]);
  const response = await post(`${target.slug}/guests`, [
    ...ids,
    ['mode', mode],
    ['household_name', ''],
  ]);
  expect(response.statusCode).toBe(303);
  return listInvites(pool, target.id);
}

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error('nothing found');
  return item;
}

const pathOf = ({ sealedToken }: Invite) => new URL(links.url(sealedToken)).pathname;

/** Reads the form's hidden fields and its question names. */
function hidden(body: string): Record<string, string> {
  return Object.fromEntries(
    ['version', 'form'].map((name) => [
      name,
      new RegExp(`name="${name}" value="([^"]*)"`).exec(body)?.[1] ?? '',
    ]),
  );
}

async function reply(browser: Browser, path: string, fields: Record<string, string>) {
  const form = await browser.get(`${path}/rsvp`);
  expect(form.statusCode).toBe(200);
  return browser.submit(`${path}/rsvp`, { ...hidden(form.body), ...fields });
}

async function events(inviteId: number): Promise<string[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT type FROM invite_events WHERE invite_id = ? ORDER BY id',
    [inviteId],
  );
  return rows.map((row) => row['type'] as string);
}

describe('inviting', () => {
  test('each person gets a working link of their own, once', async () => {
    const target = await party();
    const people = [await contact('Ana'), await contact('Ben')];
    const invites = await invite(target, people);
    expect(invites.map(({ kind }) => kind)).toEqual(['individual', 'individual']);
    expect(new Set(invites.map(pathOf)).size).toBe(2);

    const again = await post(`${target.slug}/guests`, [
      ['contact_ids', String(people[0])],
      ['mode', 'each'],
    ]);
    expect(again.headers.location).toContain('done=none');
    expect(await listInvites(pool, target.id)).toHaveLength(2);
    const list = (await admin(`${target.slug}/guests`)).body;
    expect(list).toContain('Not opened yet');
    expect((await admin(`${target.slug}/guests/add`)).body).toContain('2 already invited');
    expect(auth.audit.at(-1)).toMatchObject({ action: 'invite.create', entityType: 'invite' });
  });

  test('the list is grouped by reply, and tells how many people come', async () => {
    const target = await party();
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('two invites expected');
    await reply(new Browser(app, ORIGIN), pathOf(ben), { response: 'yes', coming_m1: 'on' });
    expect(await findRsvp(pool, ben.id)).toMatchObject({ response: 'yes' });
    const list = (await admin(`${target.slug}/guests`)).body;
    const places = ['Said yes', `/guests/${ben.id}"`, 'Waiting for a reply', `/guests/${ana.id}"`];
    const found = places.map((text) => list.indexOf(text));
    expect(found).not.toContain(-1);
    expect(found).toEqual(found.toSorted((a, b) => a - b));
    expect(list).not.toContain('Said no');
    expect(list).toMatch(/class="figure"><strong>1<\/strong>/);
  });

  test('two admins inviting the same people at once make one invite each', async () => {
    const target = await party();
    const ids = [await contact('Ana'), await contact('Ben')].map((id): [string, string] => [
      'contact_ids',
      String(id),
    ]);
    const responses = await Promise.all(
      [1, 2, 3].map(() => post(`${target.slug}/guests`, [...ids, ['mode', 'each']])),
    );
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([303, 303, 303]);
    expect(await listInvites(pool, target.id)).toHaveLength(2);
  });

  test('the database never holds the token', async () => {
    const target = await party();
    const [created] = await invite(target, [await contact('Ana')]);
    const token = pathOf(first([created].flatMap((item) => item ?? []))).slice(3);
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS found FROM invites WHERE INSTR(token_enc, ?) > 0 OR token_hash = ?',
      [token, token],
    );
    expect(rows[0]?.['found']).toBe(0);
  });

  test('needs somebody ticked, and two for a shared invite', async () => {
    const target = await party();
    const ana = String(await contact('Ana'));
    expect((await post(`${target.slug}/guests`, [['mode', 'each']])).statusCode).toBe(422);
    const alone = await post(`${target.slug}/guests`, [
      ['contact_ids', ana],
      ['mode', 'together'],
    ]);
    expect(alone.statusCode).toBe(422);
    expect(alone.body).toContain('at least two people');
    expect(await listInvites(pool, target.id)).toEqual([]);
  });

  test('invites can be combined into a household and split again', async () => {
    const target = await party();
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('two invites expected');
    await app.inject(pathOf(ben));

    const combined = await post(`${target.slug}/guests/group`, [
      ['invite_ids', String(ben.id)],
      ['invite_ids', String(ana.id)],
      ['household_name', 'The Garcias'],
    ]);
    expect(combined.statusCode).toBe(303);
    const household = first(await listInvites(pool, target.id));
    expect(household).toMatchObject({
      id: ana.id,
      kind: 'household',
      householdName: 'The Garcias',
    });
    expect(household.members.map(({ name }) => name)).toEqual(['Ana', 'Ben']);
    expect((await app.inject(pathOf(ben))).statusCode).toBe(404);
    expect(await events(ana.id)).toEqual(['link_opened']);

    expect((await post(`${target.slug}/guests/${ana.id}/split`)).statusCode).toBe(303);
    const apart = await listInvites(pool, target.id);
    expect(apart.map(({ kind, members }) => [kind, members.map(({ name }) => name)])).toEqual([
      ['individual', ['Ana']],
      ['individual', ['Ben']],
    ]);
    expect(pathOf(first(apart))).toBe(pathOf(ana));
  });

  test('people on an invite stay as they are once it has a reply', async () => {
    const target = await party();
    const household = first(
      await invite(target, [await contact('Ana'), await contact('Ben')], 'together'),
    );
    await reply(new Browser(app, ORIGIN), pathOf(household), { response: 'yes', coming_m1: 'on' });
    const split = await post(`${target.slug}/guests/${household.id}/split`);
    expect(split.statusCode).toBe(409);
    expect(split.body).toContain('already replied');
  });

  test('settings are saved, and a plus-one limit is checked', async () => {
    const target = await party();
    const { id } = first(await invite(target, [await contact('Ana')]));
    const path = `${target.slug}/guests/${id}`;
    expect((await post(path, [['plus_ones', '21']])).statusCode).toBe(422);
    await post(path, [
      ['plus_ones', '0'],
      ['personal_message', 'See <you>'],
    ]);
    const saved = first(await listInvites(pool, target.id));
    expect(saved).toMatchObject({ plusOnesOverride: 0, personalMessage: 'See <you>' });
    expect((await app.inject(`${pathOf(saved)}/party`)).body).toContain('See &lt;you&gt;');
  });

  test('pages of one party do not show invites of another', async () => {
    const [mine, other] = [await party(), await party()];
    const { id } = first(await invite(other, [await contact('Ana')]));
    for (const path of ['', '/qr.svg', '/rsvp']) {
      expect((await admin(`${mine.slug}/guests/${id}${path}`)).statusCode).toBe(404);
    }
    expect((await post(`${mine.slug}/guests/${id}/revoke`)).statusCode).toBe(404);
    expect((await post(`${other.slug}/guests/${id}/revoke`, [], 'wrong')).statusCode).toBe(403);
    expect(first(await listInvites(pool, other.id)).revokedAt).toBeNull();
  });

  test('QR codes come as SVG, PNG and a sheet without revoked invites', async () => {
    const target = await party();
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('two invites expected');
    const path = `${target.slug}/guests/${ana.id}`;
    expect((await admin(`${path}/qr.svg`)).body).toMatch(/^<svg/);
    expect((await admin(`${path}/qr.png`)).headers['content-type']).toBe('image/png');
    await post(`${target.slug}/guests/${ben.id}/revoke`);
    const sheet = (await admin(`${target.slug}/guests/qr-sheet`)).body;
    expect(sheet.match(/<figure>/g)).toHaveLength(1);
    expect(sheet).toContain(links.url(ana.sealedToken));
    expect((await admin(`${target.slug}/guests/${ben.id}/qr.svg`)).statusCode).toBe(409);
  });
});

describe('a guest link', () => {
  test('is tracked, sets a cookie and leads to the party page', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana')]));
    const browser = new Browser(app, ORIGIN);
    const opened = await browser.get(pathOf(ana));
    expect(opened.statusCode).toBe(303);
    expect(opened.headers.location).toBe(`${pathOf(ana)}/invite`);
    expect(opened.cookies[0]).toMatchObject({
      name: '__Host-party_guest',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    });
    expect(await events(ana.id)).toEqual(['link_opened']);
    expect(first(await listInvites(pool, target.id)).status).toBe('opened');

    const page = await browser.get(`${pathOf(ana)}/party`);
    expect(page.body).toContain('For Ana');
    expect(page.body).toContain('Our garden');
    expect(page.body).toContain('<em>snacks</em>');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('same-origin');
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");

    const calendar = await browser.get(`${pathOf(ana)}/calendar.ics`);
    expect(calendar.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect((await browser.get(`${pathOf(ana)}/qr.svg`)).body).toMatch(/^<svg/);
    expect((await admin(`${target.slug}/tracking`)).body).toContain('Once');
  });

  test('checked with HEAD is not counted as opened', async () => {
    const ana = first(await invite(await party(), [await contact('Ana')]));
    await app.inject({ method: 'HEAD', url: pathOf(ana) });
    expect(await events(ana.id)).toEqual([]);
  });

  test('says nothing about why it does not work', async () => {
    const draft = await party();
    const [ana, ben] = await invite(draft, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('two invites expected');
    await post(`${draft.slug}/guests/${ben.id}/revoke`);
    await setPartyStatus(pool, draft.id, 'draft');
    const bodies = new Set<string>();
    for (const path of [pathOf(ana), pathOf(ben), '/i/AAAAAAAAAAAAAAAAAAAAAA', '/i/x']) {
      for (const page of ['', '/invite', '/party', '/rsvp', '/calendar.ics', '/qr.svg']) {
        const response = await app.inject(`${path}${page}`);
        expect(response.statusCode).toBe(404);
        bodies.add(response.body);
      }
    }
    expect(bodies.size).toBe(1);
  });

  test('shows the ended page everywhere once the party is over', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana')]));
    await setPartyStatus(pool, target.id, 'ended');
    for (const page of ['', '/invite', '/party', '/rsvp', '/calendar.ics', '/qr.svg']) {
      const response = await app.inject(`${pathOf(ana)}${page}`);
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('This event has ended');
      expect(response.body).not.toContain('garden');
    }
  });

  describe('to the photos', () => {
    const gallery = { identifier: 'a'.repeat(32), key: 'gallery-key' };

    /** A guest of a party, which has a gallery unless told otherwise. */
    async function guest(hasGallery = true, startsAt = new Date(Date.now() - 60_000)) {
      const target = await party({ startsAt });
      const ana = first(await invite(target, [await contact('Ana')]));
      if (hasGallery) {
        await inTransaction(pool, (connection) => photos.enter(connection, target.id, gallery));
      }
      return { target, ana, path: pathOf(ana) };
    }

    async function clicks(ana: Invite): Promise<number> {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT id FROM invite_events WHERE invite_id = ? AND type = 'gallery_link_clicked'",
        [ana.id],
      );
      return rows.length;
    }

    test('opens the gallery and is tracked, without the key on any page', async () => {
      const { target, ana, path } = await guest();
      const page = await app.inject(`${path}/party`);
      expect(page.body).toContain(`href="${path}/photos"`);
      expect(page.body).not.toContain(gallery.key);
      expect(page.body).not.toContain('memtly');

      const response = await app.inject(`${path}/photos`);
      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe(await photos.guestUrl(pool, target.id));
      expect(response.headers['cache-control']).toBe('no-store');
      expect(await clicks(ana)).toBe(1);
      expect((await admin(`${target.slug}/guests/${ana.id}`)).body).toContain('Opened the photos');
    });

    test('does not count link previews', async () => {
      const { ana, path } = await guest();
      await app.inject({ url: `${path}/photos`, headers: { 'user-agent': 'WhatsApp/2.23' } });
      await app.inject({ method: 'HEAD', url: `${path}/photos` });
      expect(await clicks(ana)).toBe(0);
    });

    test('keeps working once the party has ended', async () => {
      const { target, ana, path } = await guest();
      await setPartyStatus(pool, target.id, 'ended');
      const page = await app.inject(`${path}/party`);
      expect(page.body).toContain('This event has ended');
      expect(page.body).toContain(`href="${path}/photos"`);
      expect((await app.inject(`${path}/photos`)).headers.location).toBe(
        await photos.guestUrl(pool, target.id),
      );
      expect(await clicks(ana)).toBe(1);
    });

    test('opens when the party starts', async () => {
      const { target, ana, path } = await guest(true, new Date(Date.now() + 60_000));
      const isClosed = async () => {
        expect((await app.inject(`${path}/party`)).body).not.toContain('/photos');
        const response = await app.inject(`${path}/photos`);
        expect(response.statusCode).toBe(404);
        expect(response.headers.location).toBeUndefined();
      };
      await isClosed();
      await setPartyStatus(pool, target.id, 'ended');
      await isClosed();
      expect(await clicks(ana)).toBe(0);

      await setPartyStatus(pool, target.id, 'active');
      await change(target, { startsAt: new Date(Date.now() - 1000) });
      expect((await app.inject(`${path}/party`)).body).toContain(`${path}/photos`);
      expect((await app.inject(`${path}/photos`)).statusCode).toBe(303);
    });

    test('is not offered before there is a gallery', async () => {
      const { target, ana, path } = await guest(false);
      expect((await app.inject(`${path}/party`)).body).not.toContain('/photos');
      const response = await app.inject(`${path}/photos`);
      expect(response.statusCode).toBe(404);
      expect(response.body).toContain('There are no photos to see yet.');
      await setPartyStatus(pool, target.id, 'ended');
      expect((await app.inject(`${path}/party`)).body).not.toContain('/photos');
      expect((await app.inject(`${path}/photos`)).statusCode).toBe(404);
      expect(await clicks(ana)).toBe(0);
    });

    test('is closed to revoked guests and while the party is a draft', async () => {
      const { target, ana, path } = await guest();
      await setPartyStatus(pool, target.id, 'draft');
      expect((await app.inject(`${path}/photos`)).statusCode).toBe(404);
      await setPartyStatus(pool, target.id, 'ended');
      await post(`${target.slug}/guests/${ana.id}/revoke`);
      const response = await app.inject(`${path}/photos`);
      expect(response.statusCode).toBe(404);
      expect(response.headers.location).toBeUndefined();
    });
  });

  test('can be replaced, which also brings back a revoked invite', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana')]));
    const path = `${target.slug}/guests/${ana.id}`;
    await post(`${path}/revoke`);
    expect((await app.inject(`${pathOf(ana)}/party`)).statusCode).toBe(404);
    expect((await admin(path)).body).toContain('This invite is revoked');
    await post(`${path}/new-link`);
    const renewed = first(await listInvites(pool, target.id));
    expect((await app.inject(`${pathOf(renewed)}/party`)).statusCode).toBe(200);
    expect((await app.inject(`${pathOf(ana)}/party`)).statusCode).toBe(404);
  });

  test('guessing links is slowed down', async () => {
    const statuses = [];
    for (let index = 0; index < 22; index += 1) {
      statuses.push((await app.inject(`/i/${String(index).padStart(22, 'A')}`)).statusCode);
    }
    expect(statuses.slice(0, 20).every((status) => status === 404)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
  });
});

describe('replying', () => {
  test('saves people, answers and history, and shows them to the admin', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana', 'Vegan, she told me')]));
    const path = pathOf(ana);
    const browser = new Browser(app, ORIGIN);
    const form = await browser.get(`${path}/rsvp`);
    expect(form.body).not.toContain('she told me');

    const sent = await reply(browser, path, {
      response: 'yes',
      q_dietary_m1: 'No nuts',
      coming_g1: 'on',
      name_g1: 'Zed',
      q_dietary_g1: '',
      message: 'Can’t wait <3',
    });
    expect(sent.statusCode).toBe(303);
    expect((await browser.get(String(sent.headers.location))).body).toContain('Your RSVP is saved');
    expect(await findRsvp(pool, ana.id)).toMatchObject({
      response: 'yes',
      attendeeCount: 2,
      version: 1,
      message: 'Can’t wait <3',
    });

    const edit = await browser.get(`${path}/rsvp`);
    expect(edit.body).toContain('value="Zed"');
    expect(edit.body).toContain('No nuts');
    await reply(browser, path, { response: 'no' });
    expect(await events(ana.id)).toEqual(['rsvp_submitted', 'rsvp_updated']);
    expect(first(await listInvites(pool, target.id)).status).toBe('responded');
    const history = await listHistory(pool, ana.id);
    expect(history.map(({ snapshot }) => snapshot.response)).toEqual(['no', 'yes']);
    expect(history[1]?.snapshot.attendees[0]).toEqual({
      name: 'Ana',
      attending: true,
      answers: [{ question: 'Food allergies or dietary needs', answer: 'No nuts' }],
    });

    const page = (await admin(`${target.slug}/guests/${ana.id}`)).body;
    expect(page).toContain('Earlier version');
    expect(page).toContain('Changed the RSVP');
  });

  test('responses add up, with needs, notes and a CSV', async () => {
    const target = await party();
    const [ana, ben] = await invite(target, [
      await contact('Ana', 'Vegan, she told me'),
      await contact('Ben'),
    ]);
    if (!ana || !ben) throw new Error('two invites expected');
    await reply(new Browser(app, ORIGIN), pathOf(ana), {
      response: 'yes',
      q_dietary_m1: 'No nuts',
    });
    const page = (await admin(`${target.slug}/responses`)).body;
    expect(page).toContain('No nuts');
    expect(page).toContain('Vegan, she told me');
    expect(page).toContain('No reply yet');
    const csv = await admin(`${target.slug}/responses.csv`);
    expect(csv.headers['content-disposition']).toContain(`${target.slug}-responses.csv`);
    expect(csv.body).toContain('Ana,Ana,Yes,Yes,No,No nuts,,');
  });

  test('a mistake keeps what was typed and saves nothing', async () => {
    const target = await party({ plusOneNames: 'required' });
    const ana = first(await invite(target, [await contact('Ana')]));
    const response = await reply(new Browser(app, ORIGIN), pathOf(ana), {
      response: 'yes',
      q_dietary_m1: '<Nuts>',
      coming_g1: 'on',
    });
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain('Enter their name');
    expect(response.body).toContain('&lt;Nuts&gt;');
    expect(await findRsvp(pool, ana.id)).toBeNull();
  });

  test('two open tabs cannot overwrite each other', async () => {
    const ana = first(await invite(await party(), [await contact('Ana')]));
    const path = `${pathOf(ana)}/rsvp`;
    const browser = new Browser(app, ORIGIN);
    const opened = hidden((await browser.get(path)).body);
    expect((await browser.submit(path, { ...opened, response: 'yes' })).statusCode).toBe(303);
    const late = await browser.submit(path, { ...opened, response: 'no' });
    expect(late.statusCode).toBe(409);
    expect(late.body).toContain('were not saved');
    expect((await findRsvp(pool, ana.id))?.response).toBe('yes');
  });

  test('the same form sent twice at once is saved once', async () => {
    const ana = first(await invite(await party(), [await contact('Ana')]));
    const path = `${pathOf(ana)}/rsvp`;
    const browser = new Browser(app, ORIGIN);
    const opened = hidden((await browser.get(path)).body);
    const sent = await Promise.all(
      [1, 2].map(() => browser.submit(path, { ...opened, response: 'yes' })),
    );
    expect(sent.map(({ statusCode }) => statusCode).sort()).toEqual([303, 409]);
    expect(await listHistory(pool, ana.id)).toHaveLength(1);
  });

  test('is refused after the deadline, when locked, and when final, but shows the answers', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana')]));
    const path = pathOf(ana);
    const browser = new Browser(app, ORIGIN);
    const opened = hidden((await browser.get(`${path}/rsvp`)).body);
    await browser.submit(`${path}/rsvp`, { ...opened, response: 'yes', q_dietary_m1: 'Nuts' });

    for (const [changes, text] of [
      [{ rsvpDeadlineAt: new Date('2020-01-01T00:00:00Z') }, 'deadline has passed'],
      [{ rsvpDeadlineAt: null, rsvpLocked: true }, 'RSVPs are closed'],
      [{ rsvpLocked: false, allowRsvpEdits: false }, 'Your RSVP is final'],
    ] as const) {
      await change(target, changes);
      const response = await browser.submit(`${path}/rsvp`, {
        ...opened,
        version: '1',
        response: 'no',
      });
      expect(response.statusCode).toBe(409);
      expect(response.body).toContain(text);
      expect(response.body).toContain('Nuts');
      expect(response.body).not.toContain('<form');
    }
    expect((await findRsvp(pool, ana.id))?.response).toBe('yes');
  });

  test('admins can reply for a guest after the deadline, under their own name', async () => {
    const target = await party({ rsvpDeadlineAt: new Date('2020-01-01T00:00:00Z') });
    const ana = first(await invite(target, [await contact('Ana')]));
    const path = `${target.slug}/guests/${ana.id}`;
    const opened = hidden((await admin(`${path}/rsvp`)).body);
    const saved = await post(`${path}/rsvp`, [...Object.entries(opened), ['response', 'yes']]);
    expect(saved.statusCode).toBe(303);
    expect((await listHistory(pool, ana.id))[0]).toMatchObject({
      changedBy: 'admin',
      adminName: TEST_ADMIN.displayName,
    });
    expect(await events(ana.id)).toEqual([]);
    expect(auth.audit.at(-1)).toMatchObject({ action: 'rsvp.save', entityId: ana.id });
    expect((await admin(path)).body).toContain('RSVP entered by Test Admin');
  });

  test('needs the token of this browser and this invite, from this site', async () => {
    const target = await party();
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('two invites expected');
    const browser = new Browser(app, ORIGIN);
    const opened = hidden((await browser.get(`${pathOf(ana)}/rsvp`)).body);
    const values = { ...opened, response: 'yes' };
    const attempts = [
      browser.submit(`${pathOf(ana)}/rsvp`, { ...values, _csrf: 'forged' }),
      browser.submit(`${pathOf(ana)}/rsvp`, values, { origin: 'https://evil.example' }),
      // The page of one invite cannot reply for another.
      browser.submit(`${pathOf(ben)}/rsvp`, values),
      // Another browser has its own cookie.
      browser.submit(`${pathOf(ana)}/rsvp`, values, { cookie: '__Host-party_guest=other' }),
    ];
    for (const { statusCode } of await Promise.all(attempts)) expect(statusCode).toBe(403);
    expect(await findRsvp(pool, ana.id)).toBeNull();
    expect(await findRsvp(pool, ben.id)).toBeNull();
  });

  test('is limited to ten tries a minute for one invite', async () => {
    const ana = first(await invite(await party(), [await contact('Ana')]));
    const browser = new Browser(app, ORIGIN);
    const statuses = [];
    for (let index = 0; index < 11; index += 1) {
      statuses.push((await browser.submit(`${pathOf(ana)}/rsvp`)).statusCode);
    }
    expect(statuses.slice(-2)).toEqual([403, 429]);
  });
});

describe('what a yes reveals', () => {
  test('the address, map and calendar location wait for a yes, and go again', async () => {
    const target = await party({
      addressAfterYes: true,
      mapUrlOverride: 'https://maps.example/secret',
    });
    const ana = first(await invite(target, [await contact('Ana')]));
    const path = pathOf(ana);
    const browser = new Browser(app, ORIGIN);
    const page = async () => (await browser.get(`${path}/party`)).body;
    const calendar = async () => (await browser.get(`${path}/calendar.ics`)).body;

    for (const response of [null, 'maybe', 'no'] as const) {
      if (response) await reply(browser, path, { response });
      expect(await page()).not.toMatch(/1 Main St|maps\.example/);
      expect(await page()).toContain('You will see the address once you say yes.');
      expect(await calendar()).not.toContain('1 Main St');
      expect(await calendar()).toMatch(/^SEQUENCE:0\r$/m);
    }

    await reply(browser, path, { response: 'yes' });
    const revealed = (await browser.get(`${path}/party?rsvp=saved`)).body;
    expect(revealed).toContain('1 Main St');
    expect(revealed).toContain('https://maps.example/secret');
    expect(revealed).toContain('add it again');
    expect(await calendar()).toContain('LOCATION:Our garden\\, 1 Main St');
    expect(await calendar()).toMatch(/^SEQUENCE:1\r$/m);

    await reply(browser, path, { response: 'no' });
    expect(await page()).not.toContain('1 Main St');
  });

  test('a party that hides nothing shows its address before any reply', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana')]));
    const { body } = await new Browser(app, ORIGIN).get(`${pathOf(ana)}/party`);
    expect(body).toContain('1 Main St');
    expect(body).not.toContain('once you say yes');
  });
});

describe('the replies a party offers', () => {
  test('guests read the party’s own words, admins the usual ones', async () => {
    const target = await party({ yesLabel: 'Joyfully accept', noLabel: 'Sadly <decline>' });
    const ana = first(await invite(target, [await contact('Ana')]));
    const browser = new Browser(app, ORIGIN);
    const form = (await browser.get(`${pathOf(ana)}/rsvp`)).body;
    expect(form).toContain('Joyfully accept');
    expect(form).toContain('Sadly &lt;decline&gt;');
    await reply(browser, pathOf(ana), { response: 'yes' });
    expect((await browser.get(`${pathOf(ana)}/party`)).body).toContain('Joyfully accept, 1 person');
    expect((await admin(`${target.slug}/responses`)).body).toContain('Yes, 1 person');
  });

  test('without maybe, it is refused, and earlier maybes stay until changed', async () => {
    const target = await party();
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('no invites');
    const browser = new Browser(app, ORIGIN);
    await reply(browser, pathOf(ana), { response: 'maybe' });
    await change(target, { offerMaybe: false });

    expect((await browser.get(`${pathOf(ben)}/rsvp`)).body).not.toContain('value="maybe"');
    expect((await reply(browser, pathOf(ben), { response: 'maybe' })).statusCode).toBe(422);
    expect(await findRsvp(pool, ben.id)).toBeNull();
    expect((await browser.get(`${pathOf(ana)}/party`)).body).toContain('Maybe, 1 person');
    expect((await reply(browser, pathOf(ana), { response: 'yes' })).statusCode).toBe(303);
  });
});

describe('food', () => {
  const addCourse = (target: Party, name: string, choices: string, ask = true) =>
    post(`${target.slug}/food/courses`, [
      ['name', name],
      ['choices', choices],
      ['kids', ''],
      ...(ask ? [['ask', 'on'] as [string, string]] : []),
      ['required', 'on'],
    ]);
  const setFood = (target: Party, ...fields: [string, string][]) =>
    post(`${target.slug}/food`, fields);

  test('guests choose where there is a choice, and read the rest of the menu', async () => {
    const target = await party();
    await setFood(target, ['servingStyle', 'plated']);
    await addCourse(target, 'Main', 'Salmon');
    await addCourse(target, 'Dessert', 'Cake\nSorbet');
    await addCourse(target, 'Drinks', 'Wine\nWater', false);
    await addCourse(target, 'Starter', '');
    const ana = first(await invite(target, [await contact('Ana')]));
    const browser = new Browser(app, ORIGIN);
    const page = (await browser.get(`${pathOf(ana)}/party`)).body;
    for (const text of ['A plated meal.', 'Salmon', 'Sorbet', 'Wine']) expect(page).toContain(text);
    expect(page).not.toContain('Starter');

    const form = (await browser.get(`${pathOf(ana)}/rsvp`)).body;
    expect(form).toContain('Dessert');
    expect(form).not.toMatch(/Main|Drinks|Starter/);
    // Food comes before the other questions.
    expect(form.indexOf('Dessert')).toBeLessThan(form.indexOf('Food allergies'));

    const fields = await listFields(pool, target.id);
    const dessert = fields.find(({ label }) => label === 'Dessert');
    if (!dessert) throw new Error('no course');
    expect((await reply(browser, pathOf(ana), { response: 'yes' })).statusCode).toBe(422);
    await reply(browser, pathOf(ana), { response: 'yes', [`q_${dessert.key}_m1`]: 'Sorbet' });
    expect((await admin(`${target.slug}/responses`)).body).toContain('<strong>Sorbet</strong>: 1');
    const csv = (await admin(`${target.slug}/responses.csv`)).body;
    expect(csv).toContain('Dessert');
    expect(csv).not.toMatch(/Main|Drinks/);

    // Once chosen from, a course cannot be removed; others can.
    const courses = `${target.slug}/food/courses`;
    expect((await post(`${courses}/${dessert.key}/remove`)).statusCode).toBe(409);
    const drinks = fields.find(({ label }) => label === 'Drinks');
    expect((await post(`${courses}/${drinks?.key ?? ''}/remove`)).statusCode).toBe(303);
    expect((await admin(`${target.slug}/food`)).body).not.toContain('Drinks</strong>');

    // Taking an option away keeps the guest's choice in the totals.
    await post(`${courses}/${dessert.key}`, [
      ['name', 'Dessert'],
      ['choices', 'Cake\nFruit'],
      ['kids', ''],
      ['ask', 'on'],
    ]);
    expect((await admin(`${target.slug}/responses`)).body).toMatch(
      /Sorbet<\/strong>: 1 \(no longer offered\)/,
    );
  });

  test('courses and questions are ordered and edited apart', async () => {
    const target = await party();
    await addCourse(target, 'Main', 'A\nB');
    await addCourse(target, 'Dessert', 'C\nD');
    const labels = async () => (await listFields(pool, target.id)).map(({ label }) => label);
    const [, dessert, dietary] = await listFields(pool, target.id);
    await post(`${target.slug}/food/courses/${dessert?.key ?? ''}/up`);
    await post(`${target.slug}/fields/${dietary?.key ?? ''}/down`);
    expect(await labels()).toEqual([
      'Dessert',
      'Main',
      'Accessibility needs',
      'Food allergies or dietary needs',
    ]);
    expect((await admin(`${target.slug}/fields`)).body).not.toContain('Dessert');
    expect((await admin(`${target.slug}/fields/${dessert?.key ?? ''}`)).statusCode).toBe(404);
    expect((await admin(`${target.slug}/food/courses/dietary`)).statusCode).toBe(404);
  });

  test('the potluck list is shown only when allowed, with names only where guests agreed', async () => {
    const target = await party({ guestListVisibility: 'opted_in_names' });
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('no invites');
    const browser = new Browser(app, ORIGIN);
    expect((await browser.get(`${pathOf(ana)}/rsvp`)).body).not.toContain('What are you bringing?');

    await setFood(target, ['servingStyle', 'potluck'], ['askPotluck', 'on']);
    expect((await browser.get(`${pathOf(ana)}/rsvp`)).body).not.toContain('Other guests can see');
    await reply(browser, pathOf(ana), {
      response: 'yes',
      q_bringing: 'Lemon <tart>',
      announce: 'on',
    });
    await reply(browser, pathOf(ben), { response: 'yes', q_bringing: 'Secret salad' });
    const page = async () => (await browser.get(`${pathOf(ben)}/party`)).body;
    expect(await page()).not.toContain('Lemon');

    await setFood(target, ['servingStyle', 'potluck'], ['askPotluck', 'on'], ['showPotluck', 'on']);
    expect((await browser.get(`${pathOf(ana)}/rsvp`)).body).toContain('Other guests can see');
    expect(await page()).toMatch(/Lemon &lt;tart&gt; <span class="muted">\(Ana\)/);
    expect(await page()).toMatch(/<li>Secret salad<\/li>/);

    await reply(browser, pathOf(ana), { response: 'no' });
    expect(await page()).not.toContain('Lemon');
    await setFood(target, ['servingStyle', ''], ['showPotluck', 'on']);
    expect(await page()).not.toContain('Secret salad');
  });

  test('a copied party has the same menu and settings', async () => {
    const target = await party();
    await setFood(target, ['servingStyle', 'mixed'], ['askPotluck', 'on'], ['showPotluck', 'on']);
    await addCourse(target, 'Main', 'A\nB');
    const copy = await reload(await duplicateParty(pool, await reload(target.slug), TEST_ADMIN.id));
    expect(copy).toMatchObject({ servingStyle: 'mixed', showPotluck: true });
    const shape = async ({ id }: Party) =>
      (await listFields(pool, id)).map(({ label, purpose, options, isHidden }) => ({
        label,
        purpose,
        options,
        isHidden,
      }));
    expect(await shape(copy)).toEqual(await shape(target));
  });

  test('a wrong serving style or course is refused', async () => {
    const target = await party();
    expect((await setFood(target, ['servingStyle', 'thrown'])).statusCode).toBe(422);
    const response = await addCourse(target, '', 'Keep me');
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain('Keep me');
  });
});

describe('maximum headcount', () => {
  async function pair(changes: Partial<PartyDetails>) {
    const target = await party(changes);
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('no invites');
    return { target, ana, ben, browser: new Browser(app, ORIGIN) };
  }

  test('refuses a yes past the maximum, and frees places again', async () => {
    const { target, ana, ben, browser } = await pair({ maxHeadcount: 2 });
    await reply(browser, pathOf(ana), { response: 'yes' });
    expect((await browser.get(`${pathOf(ben)}/rsvp`)).body).toContain('Only 1 place is left');

    const tooMany = await reply(browser, pathOf(ben), { response: 'yes', coming_g1: 'on' });
    expect(tooMany.statusCode).toBe(422);
    expect(tooMany.body).toContain('Only 1 place is left for you.');
    expect(await findRsvp(pool, ben.id)).toBeNull();
    await reply(browser, pathOf(ana), { response: 'yes', coming_g1: 'on' });

    expect((await reply(browser, pathOf(ben), { response: 'yes' })).body).toContain(
      'party is full',
    );
    expect((await reply(browser, pathOf(ben), { response: 'maybe' })).statusCode).toBe(303);
    await reply(browser, pathOf(ana), { response: 'no' });
    expect((await reply(browser, pathOf(ben), { response: 'yes' })).statusCode).toBe(303);
    expect((await admin(`${target.slug}/guests`)).body).toMatch(/Places left of 2<\/dt><dd>1</);
  });

  test('two guests cannot both take the last place', async () => {
    const { target, ana, ben } = await pair({ maxHeadcount: 1 });
    const statuses = await Promise.all(
      [ana, ben].map(async (guest) => {
        const browser = new Browser(app, ORIGIN);
        return (await reply(browser, pathOf(guest), { response: 'yes' })).statusCode;
      }),
    );
    expect(statuses.sort()).toEqual([303, 422]);
    expect((await admin(`${target.slug}/guests`)).body).toMatch(/People coming<\/dt><dd>1</);
  });

  test('a lowered maximum takes nobody’s place, and stops them adding more', async () => {
    const { target, ana, browser } = await pair({ maxHeadcount: 5, defaultPlusOnes: 2 });
    await reply(browser, pathOf(ana), { response: 'yes', coming_g1: 'on' });
    await change(target, { maxHeadcount: 1 });
    const same = { response: 'yes', coming_g1: 'on' };
    const more = await reply(browser, pathOf(ana), { ...same, coming_g2: 'on' });
    expect(more.statusCode).toBe(422);
    const saved = await reply(browser, pathOf(ana), { ...same, message: 'Still coming' });
    expect(saved.statusCode).toBe(303);
  });

  test('an admin can go over, with a warning', async () => {
    const { target, ana, ben, browser } = await pair({ maxHeadcount: 1 });
    await reply(browser, pathOf(ana), { response: 'yes' });
    const path = `${target.slug}/guests/${ben.id}/rsvp`;
    const form = hidden((await admin(path)).body);
    const saved = await post(path, [...Object.entries(form), ['response', 'yes']]);
    expect(saved.headers.location).toContain('done=over');
    expect((await admin(`${target.slug}/guests`)).body).toContain('1 more person is coming');
  });
});

describe('guesses about who might come', () => {
  const guessed = async (target: Party) =>
    (await listInvites(pool, target.id)).flatMap(({ members }) =>
      members.map(({ name, guess }) => [name, guess]),
    );

  test('are saved per person, counted, and replaced by the reply', async () => {
    const target = await party();
    const [ana, ben, cy] = [await contact('Ana'), await contact('Ben'), await contact('Cy')];
    await invite(target, [ana, ben], 'together');
    const cyInvite = (await invite(target, [cy])).find(({ kind }) => kind === 'individual');
    if (!cyInvite) throw new Error('no invite');
    const saved = await post(`${target.slug}/guests/guesses`, [
      [`guess_${ana}`, 'likely'],
      [`was_${ana}`, ''],
      [`guess_${ben}`, 'unlikely'],
      [`was_${ben}`, ''],
      [`guess_${cy}`, 'likely'],
      [`was_${cy}`, ''],
    ]);
    expect(saved.statusCode).toBe(303);
    expect(saved.headers.location).toContain('done=guesses');
    expect(auth.audit.at(-1)).toMatchObject({
      action: 'party.guesses',
      entityType: 'party',
      entityId: target.id,
      details: { changed: 3 },
    });
    expect(await guessed(target)).toEqual([
      ['Ana', 'likely'],
      ['Ben', 'unlikely'],
      ['Cy', 'likely'],
    ]);
    const before = (await admin(`${target.slug}/guests`)).body;
    expect(before).toMatch(/Likely to come<\/dt><dd>2</);
    expect(before).toMatch(/Unlikely<\/dt><dd>1</);
    expect(before).toContain('Plan for about 2 people');

    const browser = new Browser(app, ORIGIN);
    await reply(browser, pathOf(cyInvite), { response: 'maybe' });
    const after = (await admin(`${target.slug}/guests`)).body;
    expect(after).toMatch(/Likely to come<\/dt><dd>1</);
    expect(after).toMatch(/Might come<\/dt><dd>1</);
    expect(after).not.toContain(`name="guess_${cy}"`);

    for (const page of ['party', 'rsvp']) {
      expect((await browser.get(`${pathOf(cyInvite)}/${page}`)).body).not.toMatch(/likely|guess/i);
    }
  });

  test('the estimate stays after the last reply while a maybe is open', async () => {
    const target = await party();
    const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    if (!ana || !ben) throw new Error('two invites expected');
    await reply(new Browser(app, ORIGIN), pathOf(ana), { response: 'yes' });
    await reply(new Browser(app, ORIGIN), pathOf(ben), { response: 'maybe' });
    const list = async () => (await admin(`${target.slug}/guests`)).body;
    const open = await list();
    expect(open).toContain('Plan for about 1 person, or up to 2 if every maybe comes.');
    expect(open).not.toMatch(/guess/i);
    await reply(new Browser(app, ORIGIN), pathOf(ben), { response: 'no' });
    expect(await list()).not.toContain('Plan for about');
  });

  test('a page opened earlier does not undo what another admin saved since', async () => {
    const target = await party();
    const [ana, ben] = [await contact('Ana'), await contact('Ben')];
    await invite(target, [ana, ben]);
    await post(`${target.slug}/guests/guesses`, [
      [`guess_${ana}`, 'likely'],
      [`was_${ana}`, ''],
    ]);
    await post(`${target.slug}/guests/guesses`, [
      [`guess_${ana}`, ''],
      [`was_${ana}`, ''],
      [`guess_${ben}`, 'maybe'],
      [`was_${ben}`, ''],
    ]);
    expect(await guessed(target)).toEqual([
      ['Ana', 'likely'],
      ['Ben', 'maybe'],
    ]);
    await post(`${target.slug}/guests/guesses`, [
      [`guess_${ana}`, ''],
      [`was_${ana}`, 'likely'],
    ]);
    expect(await guessed(target)).toEqual([
      ['Ana', null],
      ['Ben', 'maybe'],
    ]);
  });

  test('stay with each person when invites are combined and split', async () => {
    const target = await party();
    const [ana, ben] = [await contact('Ana'), await contact('Ben')];
    const invites = await invite(target, [ana, ben]);
    await post(`${target.slug}/guests/guesses`, [
      [`guess_${ana}`, 'likely'],
      [`guess_${ben}`, 'maybe'],
    ]);
    await post(
      `${target.slug}/guests/group`,
      invites.map(({ id }): [string, string] => ['invite_ids', String(id)]),
    );
    const kept = [
      ['Ana', 'likely'],
      ['Ben', 'maybe'],
    ];
    expect(await guessed(target)).toEqual(kept);
    await post(`${target.slug}/guests/${first(invites).id}/split`);
    expect(await listInvites(pool, target.id)).toHaveLength(2);
    expect(await guessed(target)).toEqual(kept);
  });

  test('are refused when invalid, forged or for an archived party, and stay within a party', async () => {
    const [target, other] = [await party(), await party()];
    const ana = await contact('Ana');
    await invite(target, [ana]);
    await invite(other, [ana]);
    const path = `${target.slug}/guests/guesses`;
    expect((await post(path, [[`guess_${ana}`, 'surely']])).statusCode).toBe(422);
    expect((await post(path, [['guess_x', 'likely']])).statusCode).toBe(422);
    expect((await post(path, [[`guess_${ana}`, 'likely']], 'wrong')).statusCode).toBe(403);
    expect(await guessed(target)).toEqual([['Ana', null]]);
    await post(path, [[`guess_${ana}`, 'likely']]);
    expect(await guessed(target)).toEqual([['Ana', 'likely']]);
    expect(await guessed(other)).toEqual([['Ana', null]]);

    await pool.execute('UPDATE parties SET archived_at = UTC_TIMESTAMP(3) WHERE id = ?', [
      target.id,
    ]);
    expect((await post(path, [[`guess_${ana}`, 'maybe']])).statusCode).toBe(409);
    const archived = (await admin(`${target.slug}/guests`)).body;
    expect(archived).toContain('>Likely</td>');
    expect(archived).not.toContain('<select');
  });
});

describe('second-tier invites', () => {
  async function held(target: Party, names: string[]): Promise<Invite[]> {
    const ids = await Promise.all(names.map((name) => contact(name)));
    const response = await post(`${target.slug}/guests`, [
      ...ids.map((id): [string, string] => ['contact_ids', String(id)]),
      ['mode', 'each'],
      ['tier', '2'],
    ]);
    expect(response.headers.location).toContain('done=held');
    return (await listInvites(pool, target.id)).filter(({ tier }) => tier === 2);
  }

  test('do not work or count anywhere until released', async () => {
    const target = await party();
    const [ana, ben] = await held(target, ['Ana', 'Ben']);
    if (!ana || !ben) throw new Error('no invites');
    const browser = new Browser(app, ORIGIN);
    for (const page of ['', '/invite', '/party', '/rsvp', '/calendar.ics', '/qr.svg']) {
      expect((await browser.get(`${pathOf(ana)}${page}`)).statusCode).toBe(404);
    }
    for (const page of ['responses', 'tracking', 'guests/qr-sheet']) {
      expect((await admin(`${target.slug}/${page}`)).body).not.toContain('Ana');
    }
    expect((await admin(`${target.slug}/guests`)).body).toContain('Second tier, not released');

    const chosen = await post(`${target.slug}/guests/release`, [['invite_ids', String(ana.id)]]);
    expect(chosen.statusCode).toBe(303);
    expect(auth.audit.at(-1)).toMatchObject({ action: 'invite.release', entityId: ana.id });
    expect((await reply(browser, pathOf(ana), { response: 'yes' })).statusCode).toBe(303);
    expect((await browser.get(`${pathOf(ben)}/party`)).statusCode).toBe(404);

    await post(`${target.slug}/guests/release`, [['all', '1']]);
    expect((await browser.get(`${pathOf(ben)}/party`)).statusCode).toBe(200);
    expect((await post(`${target.slug}/guests/release`, [['all', '1']])).statusCode).toBe(422);
  });

  test('an invite can be held back until its guest replies', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana')]));
    const browser = new Browser(app, ORIGIN);
    const opened = hidden((await browser.get(`${pathOf(ana)}/rsvp`)).body);
    await post(`${target.slug}/guests/${ana.id}/hold`);
    const late = await browser.submit(`${pathOf(ana)}/rsvp`, { ...opened, response: 'yes' });
    expect(late.statusCode).toBe(404);
    expect((await post(`${target.slug}/guests/${ana.id}/rsvp`)).statusCode).toBe(409);

    await post(`${target.slug}/guests/${ana.id}/release`);
    await reply(browser, pathOf(ana), { response: 'no' });
    expect((await post(`${target.slug}/guests/${ana.id}/hold`)).statusCode).toBe(409);
  });

  test('stay held when split, and do not combine with released ones', async () => {
    const target = await party();
    const [ana, ben] = await held(target, ['Ana', 'Ben']);
    const cy = first(
      (await invite(target, [await contact('Cy')])).filter(({ tier }) => tier === 1),
    );
    if (!ana || !ben) throw new Error('no invites');
    const group = (...ids: number[]) =>
      post(`${target.slug}/guests/group`, [
        ...ids.map((id): [string, string] => ['invite_ids', String(id)]),
        ['household_name', ''],
      ]);
    expect((await group(ana.id, cy.id)).statusCode).toBe(409);
    expect((await group(ana.id, ben.id)).statusCode).toBe(303);
    await post(`${target.slug}/guests/${ana.id}/split`);
    const tiers = (await listInvites(pool, target.id)).map(({ tier, releasedAt }) => [
      tier,
      releasedAt,
    ]);
    expect(tiers.sort()).toEqual([
      [1, null],
      [2, null],
      [2, null],
    ]);
  });
});

test('other guests see only what the party allows', async () => {
  const target = await party();
  const [ana, ben] = await invite(target, [await contact('Ana'), await contact('Ben')]);
  if (!ana || !ben) throw new Error('two invites expected');
  const page = async () => (await app.inject(`${pathOf(ben)}/party`)).body;
  await reply(new Browser(app, ORIGIN), pathOf(ana), { response: 'yes' });
  expect(await page()).not.toMatch(/Who is coming|Ana/);
  await change(target, { guestListVisibility: 'count_only' });
  expect(await page()).toContain('1 person is coming');
  await change(target, { guestListVisibility: 'opted_in_names' });
  expect(await page()).not.toContain('Ana');
  await reply(new Browser(app, ORIGIN), pathOf(ana), { response: 'yes', announce: 'on' });
  expect(await page()).toContain('<li>Ana</li>');
  await post(`${target.slug}/guests/${ana.id}/revoke`);
  expect(await page()).not.toContain('Ana');
});

describe('questions', () => {
  test('a new party has the two usual ones, and a copy of a party has the same as the original', async () => {
    const original = await party();
    expect((await listFields(pool, original.id)).map(({ key }) => key)).toEqual([
      'dietary',
      'accessibility',
    ]);
    await post(`${original.slug}/fields`, [
      ['label', 'Song'],
      ['type', 'text'],
      ['scope', 'invite'],
    ]);
    const copy = await reload(await duplicateParty(pool, original, TEST_ADMIN.id));
    const shape = async ({ id }: Party) =>
      (await listFields(pool, id)).map(({ key, label, type, scope }) => [key, label, type, scope]);
    expect(await shape(copy)).toEqual(await shape(original));
  });

  test('can be added, edited, moved and hidden, and hiding keeps the answers', async () => {
    const target = await party();
    const path = `${target.slug}/fields`;
    const added = await post(path, [
      ['label', 'Meal <type>'],
      ['type', 'select'],
      ['scope', 'each_attendee'],
      ['choices', 'Beef\r\nTofu'],
      ['required', 'on'],
    ]);
    expect(added.statusCode).toBe(303);
    const { key, id } = first((await listFields(pool, target.id)).slice(2));
    expect((await admin(path)).body).toContain('Meal &lt;type&gt;');

    const ana = first(await invite(target, [await contact('Ana')]));
    const browser = new Browser(app, ORIGIN);
    const missing = await reply(browser, pathOf(ana), { response: 'yes' });
    expect(missing.statusCode).toBe(422);
    await reply(browser, pathOf(ana), { response: 'yes', [`q_${key}_m1`]: 'Tofu' });

    await post(`${path}/${key}/up`);
    expect((await listFields(pool, target.id)).map((field) => field.key)).toEqual([
      'dietary',
      key,
      'accessibility',
    ]);
    await post(`${path}/${key}/hide`);
    expect((await browser.get(`${pathOf(ana)}/rsvp`)).body).not.toContain('Tofu');
    await reply(browser, pathOf(ana), { response: 'yes', message: 'Hi' });
    expect((await findRsvp(pool, ana.id))?.attendees[0]?.answers).toEqual({ [id]: 'Tofu' });

    expect((await admin(`${path}/${key}`)).body).toContain('Beef\nTofu');
    const edited = await post(`${path}/${key}`, [
      ['label', 'Dinner'],
      ['choices', 'Tofu\nRice'],
    ]);
    expect(edited.statusCode).toBe(303);
    expect((await listFields(pool, target.id))[1]).toMatchObject({
      label: 'Dinner',
      type: 'select',
      required: false,
      options: { choices: ['Tofu', 'Rice'] },
    });
  });

  test('a form opened before a question was added is shown again', async () => {
    const target = await party();
    const ana = first(await invite(target, [await contact('Ana')]));
    const browser = new Browser(app, ORIGIN);
    const opened = hidden((await browser.get(`${pathOf(ana)}/rsvp`)).body);
    await post(`${target.slug}/fields`, [
      ['label', 'Song'],
      ['type', 'text'],
      ['scope', 'invite'],
    ]);
    const response = await browser.submit(`${pathOf(ana)}/rsvp`, { ...opened, response: 'yes' });
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain('Song');
  });

  test('parties from before RSVP forms got the usual questions from the migration', async () => {
    const target = await party();
    await pool.query('DELETE FROM rsvp_fields WHERE party_id = ?', [target.id]);
    const seed = (await loadMigrations(MIGRATIONS_DIR)).find(({ version }) => version === 33);
    for (const statement of seed?.up ?? []) await pool.query(statement);
    const fields = await listFields(pool, target.id);
    expect(fields.map(({ key, isBuiltin }) => [key, isBuiltin])).toEqual([
      ['dietary', true],
      ['accessibility', true],
    ]);
  });
});

test('an archived party can be read but not changed', async () => {
  const target = await party();
  const { id } = first(await invite(target, [await contact('Ana')]));
  await pool.query('UPDATE parties SET status = "ended", archived_at = NOW(3) WHERE id = ?', [
    target.id,
  ]);
  for (const page of ['food', 'guests', `guests/${id}`, 'fields', 'responses', 'tracking']) {
    const response = await admin(`${target.slug}/${page}`);
    expect(response.statusCode).toBe(200);
    expect(response.body.match(/<form/g) ?? []).toHaveLength(page === 'guests' ? 2 : 1);
  }
  expect((await post(`${target.slug}/guests/${id}/revoke`)).statusCode).toBe(409);
  expect((await post(`${target.slug}/fields/dietary/hide`)).statusCode).toBe(409);
});
