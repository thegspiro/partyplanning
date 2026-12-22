import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { attendancePages } from '../../src/follow-up/attendance-pages.ts';
import { listAttendance } from '../../src/follow-up/attendance.ts';
import { inviteService } from '../../src/invites/service.ts';
import { listInvites } from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import type { Party } from '../../src/parties/party.ts';
import { createParty, findParty, setPartyStatus } from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { saveRsvp } from '../../src/rsvp/repository.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const links = inviteLinks(
  new URL('https://party.example.com'),
  createSecretBox(Buffer.alloc(32, 7)),
);
const auth = fakeAdminAuth();

let database: TestDatabase;
let pool: Pool;
let app: ReturnType<typeof buildApp>;
let service: ReturnType<typeof inviteService>;

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  await createAdmin(connection, { ...TEST_ADMIN, passwordHash: null });
  await connection.end();
  pool = createPool(database.config);
  service = inviteService(pool, links, auth.recordAudit);
});

afterAll(async () => {
  await pool.end();
  await database.drop();
});

beforeEach(() => {
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: { auth, pages: [attendancePages(pool)] },
  });
  return () => app.close();
});

async function reload(slug: string): Promise<Party> {
  const found = await findParty(pool, slug);
  if (!found) throw new Error(`no party ${slug}`);
  return found;
}

async function party(startsAt = new Date('2026-01-10T23:00:00Z')): Promise<Party> {
  const slug = await createParty(
    pool,
    {
      title: 'Garden party',
      descriptionMd: null,
      startsAt,
      endsAt: null,
      timezone: 'America/New_York',
      venueName: null,
      address: null,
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
    },
    TEST_ADMIN.id,
  );
  await setPartyStatus(pool, (await reload(slug)).id, 'active');
  return reload(slug);
}

let contacts = 0;
function contact(first_name: string, withEmail = true): Promise<number> {
  contacts += 1;
  return insertContact(pool, {
    first_name,
    last_name: null,
    display_name: null,
    email: withEmail ? `guest${contacts}@example.com` : null,
    notes: null,
    dietary: null,
    accessibility: null,
  });
}

/** One invite for each contact, in order. Returns their ids. */
async function invite(target: Party, contactIds: number[]): Promise<number[]> {
  await service.inviteEach(TEST_ADMIN.id, target, contactIds, 1);
  const invites = await listInvites(pool, target.id);
  return contactIds.map((contactId) => {
    const found = invites.find(({ members }) => members.some((m) => m.contactId === contactId));
    if (!found) throw new Error(`contact ${contactId} has no invite`);
    return found.id;
  });
}

async function reply(inviteId: number, response: 'yes' | 'no', people = 1): Promise<void> {
  const connection = await pool.getConnection();
  await saveRsvp(connection, inviteId, null, {
    response,
    announce: false,
    message: 'We are bringing the lemon cake',
    answers: {},
    attendees: Array.from({ length: people }, () => ({
      contactId: null,
      name: 'Someone',
      attending: response === 'yes',
      answers: {},
    })),
  });
  connection.release();
}

const get = (target: Party, path: string) =>
  app.inject({ url: `/admin/parties/${target.slug}/${path}`, headers: SIGNED_IN });

function post(target: Party, path: string, fields: [string, string][] = [], csrf = CSRF) {
  return app.inject({
    method: 'POST',
    url: `/admin/parties/${target.slug}/${path}`,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams([['_csrf', csrf], ...fields]).toString(),
  });
}

describe('attendance', () => {
  const marks = async (target: Party) => Object.fromEntries(await listAttendance(pool, target.id));

  test('is marked, changed and taken away', async () => {
    const target = await party();
    const [ana = 0, ben = 0] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    const saved = await post(target, 'attendance', [
      [`was_${ana}`, ''],
      [`came_${ana}`, '2'],
      [`was_${ben}`, ''],
      [`came_${ben}`, '0'],
    ]);
    expect(saved.headers.location).toBe(`/admin/parties/${target.slug}/attendance?done=saved`);
    expect(await marks(target)).toEqual({ [ana]: 2, [ben]: 0 });
    expect(auth.audit.at(-1)).toMatchObject({
      action: 'attendance.save',
      details: { invites: 2 },
    });

    await post(target, 'attendance', [
      [`was_${ana}`, '2'],
      [`came_${ana}`, ''],
    ]);
    expect(await marks(target)).toEqual({ [ben]: 0 });
  });

  test('two admins marking different guests do not undo each other', async () => {
    const target = await party();
    const [ana = 0, ben = 0] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    const blank: [string, string][] = [
      [`was_${ana}`, ''],
      [`was_${ben}`, ''],
    ];
    await post(target, 'attendance', [...blank, [`came_${ana}`, '1'], [`came_${ben}`, '']]);
    await post(target, 'attendance', [...blank, [`came_${ana}`, ''], [`came_${ben}`, '3']]);
    expect(await marks(target)).toEqual({ [ana]: 1, [ben]: 3 });
  });

  test('can be filled in from the replies, keeping what is typed', async () => {
    const target = await party();
    const [ana = 0, ben = 0, cleo = 0] = await invite(target, [
      await contact('Ana'),
      await contact('Ben'),
      await contact('Cleo'),
    ]);
    await reply(ana, 'yes', 2);
    await reply(ben, 'yes', 2);
    await reply(cleo, 'no');
    await post(target, 'attendance', [
      [`was_${ben}`, ''],
      [`came_${ben}`, '1'],
      ['fill', 'yes'],
    ]);
    expect(await marks(target)).toEqual({ [ana]: 2, [ben]: 1 });
  });

  test('refuses numbers that make no sense and saves nothing', async () => {
    const target = await party();
    const [ana = 0, ben = 0] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    const response = await post(target, 'attendance', [
      [`came_${ana}`, '1'],
      [`came_${ben}`, '-1'],
    ]);
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain('Nothing was saved');
    expect(response.body).toContain('value="-1"');
    expect(await marks(target)).toEqual({});
  });

  test('ignores invites of another party', async () => {
    const target = await party();
    const other = await party();
    const [ana = 0] = await invite(other, [await contact('Ana')]);
    await post(target, 'attendance', [[`came_${ana}`, '1']]);
    expect(await marks(other)).toEqual({});
  });

  test('needs the CSRF token, and an archived party stays as it is', async () => {
    const target = await party();
    const [ana = 0] = await invite(target, [await contact('Ana')]);
    expect((await post(target, 'attendance', [[`came_${ana}`, '1']], 'wrong')).statusCode).toBe(
      403,
    );
    await pool.query('UPDATE parties SET status = "ended", archived_at = NOW(3) WHERE id = ?', [
      target.id,
    ]);
    expect((await post(target, 'attendance', [[`came_${ana}`, '1']])).statusCode).toBe(409);
    const page = await get(target, 'attendance');
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain(`came_${ana}`);
    expect(await marks(target)).toEqual({});
  });

  test('keeps an invite from being combined or split', async () => {
    const target = await party();
    const [ana = 0, ben = 0] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    await post(target, 'attendance', [[`came_${ana}`, '1']]);
    await expect(service.group(TEST_ADMIN.id, target, [ana, ben], null)).rejects.toThrow(
      'attendance or a thank-you note',
    );
    expect(await listInvites(pool, target.id)).toHaveLength(2);
  });
});
