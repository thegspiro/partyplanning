import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { createOutbox } from '../../src/email/outbox.ts';
import { addressPages } from '../../src/invites/address-pages.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import {
  findInvite,
  holdInvite,
  insertInvite,
  revokeInvite,
  type Invite,
} from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { parsePartyForm } from '../../src/parties/party-form.ts';
import type { Party } from '../../src/parties/party.ts';
import {
  createParty,
  duplicateParty,
  findParty,
  setAskMailingAddress,
  setPartyArchived,
  setPartyStatus,
} from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { Browser } from '../support/browser.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const links = inviteLinks(new URL(ORIGIN), createSecretBox(Buffer.alloc(32, 7)));
const auth = fakeAdminAuth();
const HOME = { address_line1: '1 Main St', city: 'Boston', region: 'MA', postal_code: '02139' };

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
    admin: { auth, pages: [addressPages(pool)] },
    inviteGuestPages: inviteGuestPages({
      pool,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      trustedProxies: [],
      uploadDir: '/nonexistent',
      outbox: createOutbox({ secrets: createSecretBox(Buffer.alloc(32, 7)), enabled: false }),
      photos: null,
    }),
  });
  return () => app.close();
});

async function reload(slug: string): Promise<Party> {
  const found = await findParty(pool, slug);
  if (!found) throw new Error(`no party ${slug}`);
  return found;
}

async function party({ ask = true } = {}): Promise<Party> {
  const form = parsePartyForm({
    title: 'Garden party',
    startsAt: '2099-07-15T19:00',
    timezone: 'America/New_York',
    defaultPlusOnes: '0',
    plusOneNames: 'optional',
    guestListVisibility: 'hidden',
  });
  if (!form.ok) throw new Error('the party form is not valid');
  const { id, slug } = await reload(await createParty(pool, form.details, TEST_ADMIN.id));
  await setPartyStatus(pool, id, 'active');
  await setAskMailingAddress(pool, id, ask);
  return reload(slug);
}

const contact = (first_name: string) =>
  insertContact(pool, {
    first_name,
    last_name: null,
    display_name: null,
    email: null,
    notes: null,
    dietary: null,
    accessibility: null,
  });

/** Puts new contacts with these names on one invite. */
async function invite(target: Party, ...names: string[]): Promise<Invite> {
  const contactIds: number[] = [];
  for (const name of names) contactIds.push(await contact(name));
  const connection = await pool.getConnection();
  try {
    const settings = { contactIds, householdName: null, tier: 1 };
    const id = await insertInvite(connection, target.id, links.create(), settings);
    const created = await findInvite(connection, target.id, id);
    if (!created) throw new Error('no invite');
    return created;
  } finally {
    connection.release();
  }
}

const pathOf = ({ sealedToken }: Invite) => new URL(links.url(sealedToken)).pathname;
const admin = (path: string) => app.inject({ url: `/admin/parties/${path}`, headers: SIGNED_IN });

function setAsk(target: Party, fields: Record<string, string>, csrf = CSRF) {
  return app.inject({
    method: 'POST',
    url: `/admin/parties/${target.slug}/addresses`,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
  });
}

/** Opens the address form as a guest, then sends it. */
async function send(path: string, fields: Record<string, string>) {
  const browser = new Browser(app, ORIGIN);
  expect((await browser.get(`${path}/address`)).statusCode).toBe(200);
  return browser.submit(`${path}/address`, fields);
}

async function saved({ members }: Invite) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT address_line1 AS street, address_from_guest AS fromGuest FROM contacts
      WHERE id IN (?) ORDER BY id`,
    [members.map(({ contactId }) => contactId)],
  );
  return rows;
}

describe('a guest', () => {
  test('sends an address that only admins can read', async () => {
    const target = await party();
    const ana = await invite(target, 'Ana');
    const path = pathOf(ana);
    expect((await app.inject(`${path}/party`)).body).toContain('Add your address');

    const sent = await send(path, { ...HOME, address_line2: ' Apt  2 ' });
    expect(sent.statusCode).toBe(303);
    expect(sent.headers.location).toBe(`${path}/party?address=saved`);
    expect(await saved(ana)).toEqual([{ street: '1 Main St', fromGuest: 1 }]);

    for (const page of ['/party?address=saved', '/address']) {
      const { body } = await app.inject(`${path}${page}`);
      expect(body).not.toContain('Main St');
      expect(body).not.toContain('02139');
    }
    const thanks = (await app.inject(`${path}/party?address=saved`)).body;
    expect(thanks).toContain('Your address was sent');
    expect(thanks).toContain('Your host has your address.');

    const list = (await admin(`${target.slug}/addresses`)).body;
    expect(list).toContain('1 Main St<br>Apt 2<br>Boston, MA 02139');
    expect(list).toContain('No reply yet');
  });

  test('is told what is missing, and keeps what was typed', async () => {
    const ana = await invite(await party(), 'Ana');
    const sent = await send(pathOf(ana), { address_line1: '<b>1 Main</b>', city: '' });
    expect(sent.statusCode).toBe(422);
    expect(sent.body).toContain('Enter your city.');
    expect(sent.body).toContain('Enter your ZIP code');
    expect(sent.body).toContain('value="&lt;b&gt;1 Main&lt;/b&gt;"');
    expect((await send(pathOf(ana), { ...HOME, notes: 'x' })).statusCode).toBe(422);
    expect(await saved(ana)).toEqual([{ street: null, fromGuest: 0 }]);
  });

  test('outside the United States needs no state or ZIP code', async () => {
    const ana = await invite(await party(), 'Ana');
    const abroad = { address_line1: '5 Quay Rd', city: 'Galway', country: 'Ireland' };
    expect((await send(pathOf(ana), { ...abroad, country: 'U.S.A.' })).statusCode).toBe(422);
    expect((await send(pathOf(ana), abroad)).statusCode).toBe(303);
  });

  test('on a shared invite chooses who lives there', async () => {
    const target = await party();
    const family = await invite(target, 'Ana', 'Ben', 'Cy');
    const path = pathOf(family);
    const [ana, ben, cy] = family.members.map(({ contactId }) => String(contactId));
    if (!ana || !ben || !cy) throw new Error('three members expected');
    expect((await send(path, HOME)).body).toContain('Choose who gets mail');

    const both = new Browser(app, ORIGIN);
    const form = await both.get(`${path}/address`);
    const csrf = /name="_csrf" value="([^"]*)"/.exec(form.body)?.[1] ?? '';
    const sent = await app.inject({
      method: 'POST',
      url: `${path}/address`,
      headers: {
        cookie: [...both.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        origin: ORIGIN,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams([
        ['_csrf', csrf],
        ['contact_ids', ana],
        ['contact_ids', ben],
        ...Object.entries(HOME),
      ]).toString(),
    });
    expect(sent.statusCode).toBe(303);
    expect((await app.inject(`${path}/party`)).body).toContain('Add your address');
    // Only Cy is still missing, so only Cy is ticked.
    const next = (await app.inject(`${path}/address`)).body;
    expect(next).toContain('an address for Ana and Ben');
    expect(next.match(/ checked/g)).toHaveLength(1);

    await send(path, { ...HOME, address_line1: '9 Elm Rd', contact_ids: cy });
    expect((await saved(family)).map((row) => row['street'] as string)).toEqual([
      '1 Main St',
      '1 Main St',
      '9 Elm Rd',
    ]);
    const csv = (await admin(`${target.slug}/addresses.csv`)).body.trim().split('\n');
    expect(csv.slice(1)).toEqual([
      'Ana and Ben,1 Main St,,Boston,MA,02139,,No reply yet',
      'Cy,9 Elm Rd,,Boston,MA,02139,,No reply yet',
    ]);
  });

  test('cannot change the address of someone on another invite', async () => {
    const target = await party();
    const [family, other] = [await invite(target, 'Ana', 'Ben'), await invite(target, 'Dee')];
    const dee = String(other.members[0]?.contactId);
    expect((await send(pathOf(family), { ...HOME, contact_ids: dee })).statusCode).toBe(422);
    expect(await saved(other)).toEqual([{ street: null, fromGuest: 0 }]);
  });

  test('cannot send one when it is not asked, or the link stopped working', async () => {
    const quiet = await party({ ask: false });
    const ana = await invite(quiet, 'Ana');
    const path = pathOf(ana);
    expect((await app.inject(`${path}/party`)).body).not.toContain('mailing address');
    expect((await app.inject(`${path}/address`)).headers.location).toBe(`${path}/party`);

    const browser = new Browser(app, ORIGIN);
    await setAskMailingAddress(pool, quiet.id, true);
    await browser.get(`${path}/address`);
    await setAskMailingAddress(pool, quiet.id, false);
    expect((await browser.submit(`${path}/address`, HOME)).statusCode).toBe(409);
    await setAskMailingAddress(pool, quiet.id, true);
    await setPartyStatus(pool, quiet.id, 'ended');
    const ended = await browser.submit(`${path}/address`, HOME);
    expect(ended.body).toContain('This event has ended');
    await setPartyStatus(pool, quiet.id, 'active');
    await revokeInvite(pool, ana.id);
    expect((await browser.submit(`${path}/address`, HOME)).statusCode).toBe(404);
    expect(await saved(ana)).toEqual([{ street: null, fromGuest: 0 }]);
  });

  test('needs the token of the form', async () => {
    const ana = await invite(await party(), 'Ana');
    const forged = new Browser(app, ORIGIN);
    await forged.get(`${pathOf(ana)}/address`);
    const fields = { ...HOME, _csrf: 'wrong' };
    expect((await forged.submit(`${pathOf(ana)}/address`, fields)).statusCode).toBe(403);
  });
});

describe('the Addresses page', () => {
  test('needs a session and a CSRF token', async () => {
    const target = await party();
    for (const page of ['addresses', 'addresses.csv']) {
      const response = await app.inject(`/admin/parties/${target.slug}/${page}`);
      expect(response.headers.location).toBe('/admin/login');
    }
    expect((await setAsk(target, {}, 'wrong')).statusCode).toBe(403);
  });

  test('turns asking on and off, but not for an archived party', async () => {
    const target = await party({ ask: false });
    expect((await setAsk(target, { ask: 'on' })).statusCode).toBe(303);
    expect((await reload(target.slug)).askMailingAddress).toBe(true);
    expect(auth.audit.at(-1)).toMatchObject({ action: 'party.addresses', details: { ask: true } });
    const copy = await duplicateParty(pool, target, TEST_ADMIN.id);
    expect((await reload(copy)).askMailingAddress).toBe(false);
    const asking = await duplicateParty(pool, await reload(target.slug), TEST_ADMIN.id);
    expect((await reload(asking)).askMailingAddress).toBe(true);

    await setAsk(target, {});
    expect((await reload(target.slug)).askMailingAddress).toBe(false);
    expect((await setAsk(target, { ask: 'maybe' })).statusCode).toBe(400);
    await setPartyStatus(pool, target.id, 'ended');
    await setPartyArchived(pool, target.id, true);
    expect((await setAsk(target, { ask: 'on' })).statusCode).toBe(409);
    expect((await admin(`${target.slug}/addresses`)).body).not.toContain('Save</button>');
  });

  test('uses addresses from earlier parties, and leaves out held and revoked invites', async () => {
    const target = await party({ ask: false });
    const [ana, ben, cy] = [
      await invite(target, 'Ana'),
      await invite(target, 'Ben'),
      await invite(target, 'Cy'),
    ];
    await pool.query("UPDATE contacts SET address_line1 = '=1+1', city = 'Salem' WHERE id IN (?)", [
      [ana, ben, cy].flatMap(({ members }) => members.map(({ contactId }) => contactId)),
    ]);
    const dee = await invite(target, 'Dee');
    await holdInvite(pool, ben.id);
    await revokeInvite(pool, cy.id);
    const csv = await admin(`${target.slug}/addresses.csv`);
    expect(csv.headers['content-disposition']).toContain(`${target.slug}-addresses.csv`);
    expect(csv.body.trim().split('\n').slice(1)).toEqual(["Ana,'=1+1,,Salem,,,,No reply yet"]);
    const { body } = await admin(`${target.slug}/addresses`);
    expect(body).toContain('No address yet');
    expect(body).toContain(`/admin/contacts/${dee.members[0]?.contactId ?? ''}"`);
    expect(body).not.toContain('Ben');
  });
});
