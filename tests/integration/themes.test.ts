import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { createOutbox } from '../../src/email/outbox.ts';
import { invitePages } from '../../src/invites/admin-pages.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import { listInvites } from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { partyPages } from '../../src/parties/admin-pages.ts';
import type { Party } from '../../src/parties/party.ts';
import {
  duplicateParty,
  findParty,
  setPartyStatus,
  updateTheme,
} from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { ALL_ELEMENTS } from '../../src/themes/templates.ts';
import { themePages } from '../../src/themes/theme-pages.ts';
import { Browser } from '../support/browser.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const OPENED = '__Secure-party_opened';
const links = inviteLinks(new URL(ORIGIN), createSecretBox(Buffer.alloc(32, 7)));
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

beforeEach(() => {
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: {
      auth,
      pages: [
        partyPages(pool, 'America/New_York'),
        invitePages(pool, links),
        themePages(pool, uploadDir),
      ],
    },
    inviteGuestPages: inviteGuestPages({
      pool,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      trustedProxies: [],
      uploadDir,
      photos: null,
      outbox: createOutbox({ secrets: createSecretBox(Buffer.alloc(32, 7)), enabled: false }),
    }),
  });
  return () => app.close();
});

async function reload(slug: string): Promise<Party> {
  const found = await findParty(pool, slug);
  if (!found) throw new Error(`no party ${slug}`);
  return found;
}

const admin = (path: string) => app.inject({ url: `/admin/parties/${path}`, headers: SIGNED_IN });

function post(path: string, fields: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: `/admin/parties${path}`,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: CSRF, ...fields }).toString(),
  });
}

/** Creates an active party through the form. */
async function party(): Promise<Party> {
  const response = await post('', {
    title: 'Garden party',
    descriptionMd: '',
    startsAt: '2099-07-15T19:00',
    endsAt: '',
    timezone: 'America/New_York',
    venueName: 'Our garden',
    address: '',
    mapUrlOverride: '',
    rsvpDeadlineAt: '',
    defaultPlusOnes: '0',
    plusOneNames: 'optional',
    guestListVisibility: 'hidden',
  });
  const { id, slug } = await reload(String(response.headers.location).split('/').at(-1) ?? '');
  await setPartyStatus(pool, id, 'active');
  return reload(slug);
}

/** Submits the design form with the template's own values, changed by `fields` and `files`. */
async function design(
  target: Party,
  fields: Record<string, string> = {},
  files: Record<string, Buffer> = {},
) {
  const body = new FormData();
  const { updatedAt } = await reload(target.slug);
  const own = ALL_ELEMENTS.flatMap((element) =>
    element.kind === 'image' ? [] : [[element.key, element.fallback]],
  );
  const values = {
    _csrf: CSRF,
    updatedAt: updatedAt.toISOString(),
    template: 'envelope',
    ...(Object.fromEntries(own) as Record<string, string>),
    ...fields,
  };
  for (const [name, value] of Object.entries(values)) body.set(name, value);
  for (const { key, kind } of ALL_ELEMENTS) {
    if (kind !== 'image') continue;
    const file = files[key];
    body.set(key, new Blob(file ? [new Uint8Array(file)] : []), file ? '../../evil.svg' : '');
  }
  const encoded = new Response(body);
  return app.inject({
    method: 'POST',
    url: `/admin/parties/${target.slug}/theme`,
    headers: { ...SIGNED_IN, 'content-type': encoded.headers.get('content-type') ?? '' },
    payload: Buffer.from(await encoded.arrayBuffer()),
  });
}

/** The address of a new invite's pages. */
async function invited(target: Party): Promise<string> {
  const id = await insertContact(pool, {
    first_name: 'Ana <3',
    last_name: null,
    display_name: null,
    email: null,
    notes: null,
    dietary: null,
    accessibility: null,
  });
  await post(`/${target.slug}/guests`, { contact_ids: String(id), mode: 'each' });
  const [invite] = await listInvites(pool, target.id);
  if (!invite) throw new Error('an invite expected');
  return new URL(links.url(invite.sealedToken)).pathname;
}

async function views(target: Party): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT e.id FROM invite_events e JOIN invites i ON i.id = e.invite_id
      WHERE i.party_id = ? AND e.type = 'invite_viewed'`,
    [target.id],
  );
  return rows.length;
}

const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } })
    .withExif({ IFD0: { Artist: 'Secret Name' } })
    .jpeg()
    .toBuffer();

describe('the opening', () => {
  test('comes first, addressed to the guest, with the party page behind it', async () => {
    const path = await invited(await party());
    const browser = new Browser(app, ORIGIN);
    expect((await browser.get(path)).headers.location).toBe(`${path}/invite`);
    const page = await browser.get(`${path}/invite`);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<span class="env-to opening-names">Ana &lt;3</span>');
    expect(page.body).toContain('Our garden');
    expect(page.body).toContain(`data-party-url="${path}/party"`);
    expect(page.body).toContain('content="#e8dfd3" media="(prefers-color-scheme: light)"');
    expect(page.body).toMatch(/content="#[0-3][0-9a-f]{5}" media="\(prefers-color-scheme: dark\)"/);
    // The security policy blocks both.
    expect(page.body).not.toMatch(/<script>| style=/);
    const css = await browser.get(`${path}/theme/theme.css`);
    expect(css.headers['content-type']).toContain('text/css');
    expect(css.body).toContain('--envelope: #b5523b;');
  });

  test('plays once, and is counted once a day', async () => {
    const target = await party();
    const path = await invited(target);
    const browser = new Browser(app, ORIGIN);
    await browser.get(path);
    expect(await views(target)).toBe(0);
    await browser.get(`${path}/invite`);
    const viewed = await browser.submit(`${path}/viewed`);
    expect(viewed.statusCode).toBe(204);
    expect(viewed.cookies[0]).toMatchObject({ name: OPENED, path, httpOnly: true, secure: true });
    await browser.submit(`${path}/viewed`);
    expect(await views(target)).toBe(1);
    expect((await browser.get(path)).headers.location).toBe(`${path}/party`);
    expect((await browser.get(`${path}/party`)).body).toContain(`href="${path}/invite"`);
    const tracking = (await admin(`${target.slug}/tracking`)).body;
    expect(tracking).toContain('<dt>Saw the invitation</dt><dd>1</dd>');
  });

  test('cannot be reported by another site or without the page', async () => {
    const target = await party();
    const path = await invited(target);
    const browser = new Browser(app, ORIGIN);
    expect((await browser.submit(`${path}/viewed`)).statusCode).toBe(403);
    await browser.get(`${path}/invite`);
    const forged = await browser.submit(`${path}/viewed`, {}, { origin: 'https://evil.example' });
    expect(forged.statusCode).toBe(403);
    expect(await views(target)).toBe(0);
  });

  test('is skipped for a party with the plain page, which still counts as seen', async () => {
    const target = await party();
    const path = await invited(target);
    expect((await design(target, { template: 'none' })).statusCode).toBe(303);
    const browser = new Browser(app, ORIGIN);
    expect((await browser.get(path)).headers.location).toBe(`${path}/party`);
    expect((await browser.get(`${path}/invite`)).headers.location).toBe(`${path}/party`);
    const page = (await browser.get(`${path}/party`)).body;
    expect(page).toContain('<h1>Garden party</h1>');
    expect(page).not.toContain('theme.css');
    expect(page).toContain('content="#f4ece6" media="(prefers-color-scheme: light)"');
    // No cookie, so the opening plays if the party gets one later.
    expect((await browser.submit(`${path}/viewed`)).cookies).toEqual([]);
    expect(await views(target)).toBe(1);
  });

  test('and its files are gone once the party is over', async () => {
    const target = await party();
    const path = await invited(target);
    await setPartyStatus(pool, target.id, 'ended');
    expect((await app.inject(`${path}/invite`)).body).toContain('This event has ended');
    expect((await app.inject(`${path}/theme/theme.css`)).statusCode).toBe(404);
  });

  test('a party made before themes keeps the plain page', async () => {
    const target = await party();
    await pool.execute(
      'UPDATE parties SET theme_template = NULL, theme_settings = NULL WHERE id = ?',
      [target.id],
    );
    expect((await reload(target.slug)).theme).toEqual({ template: null, settings: {} });
    const path = await invited(target);
    expect((await app.inject(path)).headers.location).toBe(`${path}/party`);
  });
});

describe('every design', () => {
  test.each([
    ['scratch', 'Admit Ana &lt;3', '/assets/themes/scratch/scratch.js'],
    ['gift', 'For Ana &lt;3', 'gift-lid'],
    ['curtain', 'Starring Ana &lt;3', 'curtain-valance'],
    ['photo', 'You’re invited!', 'photo-shot'],
  ])('%s opens for a guest', async (template, words, piece) => {
    const target = await party();
    expect((await design(target, { template })).statusCode).toBe(303);
    const path = await invited(target);
    expect((await app.inject(path)).headers.location).toBe(`${path}/invite`);
    const page = await app.inject(`${path}/invite`);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(`/assets/themes/${template}/theme.css`);
    expect(page.body).toContain(words);
    expect(page.body).toContain(piece);
    expect(page.body).toContain('Our garden');
    expect(page.body).not.toMatch(/<script>| style=/);
  });

  test('keeps its settings and picture while another one is picked', async () => {
    const target = await party();
    const own = { scratchFoil: '#aa7744', scratchShare: '40' };
    await design(target, { template: 'scratch', ...own }, { scratchImage: await picture(40, 30) });
    const { scratchImage = '' } = (await reload(target.slug)).theme.settings;
    const path = await invited(target);
    const page = (await app.inject(`${path}/invite`)).body;
    expect(page).toContain(`src="${path}/theme/${scratchImage}"`);
    expect(page).toContain('data-share="40"');
    expect((await app.inject(`${path}/theme/${scratchImage}`)).statusCode).toBe(200);
    await design(target, { template: 'photo', ...own });
    expect((await reload(target.slug)).theme).toEqual({
      template: 'photo',
      settings: { ...own, scratchImage },
    });
  });
});

describe('the design page', () => {
  test('saves changes, escapes text and shows them to guests', async () => {
    const target = await party();
    const saved = await design(target, { headline: '<b>Hi</b>', envelopeColor: '#114455' });
    expect(saved.headers.location).toBe(`/admin/parties/${target.slug}/theme?saved=1`);
    expect(auth.audit.at(-1)).toMatchObject({ action: 'party.theme_update' });
    expect((await admin(`${target.slug}/theme`)).body).toContain('value="#114455"');
    const path = await invited(target);
    expect((await app.inject(`${path}/party`)).body).toContain('<h1>&lt;b&gt;Hi&lt;/b&gt;</h1>');
    expect((await app.inject(`${path}/theme/theme.css`)).body).toContain('--envelope: #114455;');
    const preview = (await admin(`${target.slug}/preview?opening=1`)).body;
    expect(preview).toContain('Alex &amp; Sam');
    expect(preview).not.toContain('data-party-url');
    expect(preview).not.toContain('id="viewed"');
  });

  test('needs a session and the CSRF token', async () => {
    const target = await party();
    const url = `/admin/parties/${target.slug}/theme`;
    expect((await app.inject(url)).headers.location).toBe('/admin/login');
    expect((await design(target, { _csrf: 'wrong' })).statusCode).toBe(403);
  });

  test('does not overwrite a change made in the meantime', async () => {
    const target = await party();
    const { updatedAt } = target;
    await design(target, { headline: 'First' });
    const late = await design(target, {
      headline: 'Second',
      updatedAt: updatedAt.toISOString(),
    });
    expect(late.statusCode).toBe(409);
    expect(late.body).toContain('value="Second"');
    expect(await updateTheme(pool, target, target.theme)).toBe(false);
    expect((await reload(target.slug)).theme.settings).toEqual({ headline: 'First' });
  });

  test('re-encodes pictures, keeps them on later saves and serves them only for this party', async () => {
    const target = await party();
    const saved = await design(target, {}, { cardImage: await picture(3000, 1000) });
    expect(saved.statusCode).toBe(303);
    const name = (await reload(target.slug)).theme.settings['cardImage'] ?? '';
    expect(name).toMatch(/^[0-9a-f]{32}\.webp$/);

    await design(target, { headline: 'Later' });
    const path = await invited(target);
    const response = await app.inject(`${path}/theme/${name}`);
    expect(response.headers).toMatchObject({
      'content-type': 'image/webp',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=31536000, immutable',
    });
    const metadata = await sharp(response.rawPayload).metadata();
    expect(metadata).toMatchObject({ format: 'webp', width: 2400, height: 800 });
    expect(metadata.exif).toBeUndefined();

    const other = await party();
    expect((await app.inject(`${await invited(other)}/theme/${name}`)).statusCode).toBe(404);
    for (const file of ['..%2f..%2fetc%2fpasswd', 'x.webp', 'theme.js']) {
      expect((await app.inject(`${path}/theme/${file}`)).statusCode).toBe(404);
    }

    // A copy keeps the picture even when the original takes it away.
    const copy = await reload(await duplicateParty(pool, await reload(target.slug), TEST_ADMIN.id));
    await design(target, { remove_cardImage: 'on' });
    expect((await reload(target.slug)).theme.settings).toEqual({});
    expect((await admin(`${copy.slug}/theme/${name}`)).statusCode).toBe(200);
  });

  test('refuses other files and leaves nothing behind', async () => {
    const target = await party();
    const stored = () => readdirSync(uploadDir, { recursive: true }).length;
    await design(target, {}, { cardImage: await picture(20, 20) });
    await design(target, { remove_cardImage: 'on' });
    const before = stored();
    const good = await picture(20, 20);
    for (const [bad, message] of [
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'Choose a PNG, JPEG or WebP'],
      [good.subarray(0, 60), 'damaged or too large'],
    ] as const) {
      const response = await design(
        target,
        { headline: 'Kept' },
        { linerImage: good, cardImage: bad },
      );
      expect(response.statusCode).toBe(422);
      expect(response.body).toContain(message);
      expect(response.body).toContain('value="Kept"');
    }
    const huge = await design(target, {}, { cardImage: Buffer.alloc(10 * 1024 * 1024 + 1) });
    expect(huge.statusCode).toBe(413);
    expect(huge.body).toContain('larger than 10 MB');
    expect((await reload(target.slug)).theme.settings).toEqual({});
    expect(stored()).toBe(before);
  });
});
