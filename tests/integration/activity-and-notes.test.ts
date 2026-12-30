import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { activityPage } from '../../src/admin/activity-page.ts';
import { createAdmin } from '../../src/admin/admins.ts';
import { recordAudit } from '../../src/admin/audit.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { inviteService } from '../../src/invites/service.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { notesPage } from '../../src/parties/notes-page.ts';
import type { Party } from '../../src/parties/party.ts';
import { addNote, createParty, findParty } from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const PARTNER = { email: 'partner@example.com', displayName: 'Pat Partner' };

let database: TestDatabase;
let pool: Pool;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  await createAdmin(connection, { ...TEST_ADMIN, passwordHash: null });
  await createAdmin(connection, { ...PARTNER, passwordHash: null });
  await connection.end();
  pool = createPool(database.config);
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: { auth: fakeAdminAuth(), pages: [notesPage(pool), activityPage(pool, 'UTC')] },
  });
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  await pool.query('DELETE FROM audit_log');
  await pool.query('DELETE FROM party_admin_notes');
});

async function party(title: string, timezone = 'America/New_York'): Promise<Party> {
  const slug = await createParty(
    pool,
    {
      title,
      descriptionMd: null,
      startsAt: new Date('2027-01-10T23:00:00Z'),
      endsAt: null,
      timezone,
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
  const found = await findParty(pool, slug);
  if (!found) throw new Error(`no party ${slug}`);
  return found;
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

async function page(url: string): Promise<string> {
  const response = await app.inject({ url, headers: SIGNED_IN });
  expect(response.statusCode).toBe(200);
  return response.body;
}

describe('the notes of all parties', () => {
  const bodies = (html: string) =>
    [...html.matchAll(/note-body">([^<]*)</g)].map((match) => match[1]);

  test('are found by their words or by the party, newest first', async () => {
    const [garden, cider] = [await party('Garden party'), await party('Cider evening')];
    await addNote(pool, garden.id, TEST_ADMIN.id, 'Ran out of ice');
    await addNote(pool, cider.id, 2, 'More <b>chairs</b> & 100% ice');
    expect(bodies(await page('/admin/notes'))).toEqual([
      'More &lt;b&gt;chairs&lt;/b&gt; &amp; 100% ice',
      'Ran out of ice',
    ]);
    expect(bodies(await page('/admin/notes?q=garden'))).toEqual(['Ran out of ice']);
    expect(bodies(await page('/admin/notes?q=RAN'))).toEqual(['Ran out of ice']);
    // Typed signs are no wildcards.
    expect(bodies(await page('/admin/notes?q=100%25'))).toHaveLength(1);
    expect(bodies(await page('/admin/notes?q=R_n'))).toEqual([]);
    const found = await page('/admin/notes?q=chairs');
    expect(found).toContain(`href="/admin/parties/${cider.slug}#notes"`);
    expect(found).toContain('Pat Partner, ');
  });

  test('come in pages', async () => {
    const { id } = await party('Long story');
    for (let number = 1; number <= 51; number += 1) {
      await addNote(pool, id, TEST_ADMIN.id, `note ${number}`);
    }
    const first = await page('/admin/notes?q=note');
    expect(bodies(first)).toHaveLength(50);
    const older = /href="(\/admin\/notes\?[^"]+)">Older/.exec(first)?.[1] ?? '';
    const second = await page(older.replaceAll('&amp;', '&'));
    expect(bodies(second)).toEqual(['note 1']);
    expect(second).not.toContain('Older notes');
  });
});

describe('the activity page', () => {
  const record = async (
    action: string,
    entityType: string,
    entityId: number | null,
    details: Record<string, unknown> = {},
    adminId = TEST_ADMIN.id,
  ) => {
    const connection = await pool.getConnection();
    await recordAudit(connection, { adminId, action, entityType, entityId, details });
    connection.release();
  };
  /** The text of each row, without the headings. */
  const rows = (html: string) =>
    [...html.matchAll(/<tr role="row">\s*<td.*?<\/tr>/gs)].map((match) =>
      match[0]
        .replaceAll(/<[^>]*>/g, ' ')
        .replaceAll(/\s+/g, ' ')
        .replace(/, \d+:\d\d [AP]M UTC/, '')
        .trim(),
    );

  test('says in words who did what', async () => {
    const garden = await party('Garden <party>');
    const [ana, ben] = [await contact('Ana'), await contact('Ben')];
    const service = inviteService(
      pool,
      inviteLinks(new URL('https://party.example.com'), createSecretBox(Buffer.alloc(32, 1))),
      recordAudit,
    );
    await service.inviteTogether(TEST_ADMIN.id, garden, [ana, ben], null, 1);
    await record('party.status', 'party', garden.id, { from: 'draft', to: 'active' });
    await record('email.send', 'party', garden.id, { kind: 'invite', people: 2 }, 2);
    await record('contact.update', 'contact', ana, { changed: ['email'] });
    await record('tag.delete', 'tag', 9, { name: 'Neighbors' });
    await record('invite.group', 'invite', 999_999);
    await record('admin.disable', 'admin', 2);
    await record('newer.release', 'thing', null, { a: 1 });
    const html = await page('/admin/audit');
    expect(rows(html)).toEqual([
      'newer.release Test Admin',
      'Disabled the admin Pat Partner Test Admin',
      'Combined invites into one An invite that is gone Test Admin',
      'Deleted the tag Neighbors Test Admin',
      'Changed the contact Ana Test Admin',
      'Sent “Invitation” (2 people) Garden &lt;party&gt; Pat Partner',
      'Turned it on Garden &lt;party&gt; Test Admin',
      'Invited them Ana and Ben For Garden &lt;party&gt; Test Admin',
    ]);
    expect(html).toContain(`href="/admin/contacts/${ana}"`);
    expect(html).toMatch(new RegExp(`href="/admin/parties/${garden.slug}/guests/\\d+"`));

    expect(rows(await page('/admin/audit?admin=2&area='))).toEqual([
      'Sent “Invitation” (2 people) Garden &lt;party&gt; Pat Partner',
    ]);
    expect(rows(await page('/admin/audit?admin=&area=contacts'))).toHaveLength(2);
    expect(rows(await page('/admin/audit?admin=2&area=contacts'))).toEqual([]);
    const wrong = await app.inject({ url: '/admin/audit?area=nope', headers: SIGNED_IN });
    expect(wrong.statusCode).toBe(400);
  });

  test('comes in pages that keep the filter', async () => {
    const connection = await pool.getConnection();
    for (let number = 1; number <= 101; number += 1) {
      await recordAudit(connection, {
        adminId: 2,
        action: 'tag.create',
        entityType: 'tag',
        entityId: number,
        details: { name: `Tag ${number}` },
      });
    }
    connection.release();
    const first = await page('/admin/audit?admin=2&area=contacts');
    expect(rows(first)).toHaveLength(100);
    const older = /href="(\/admin\/audit\?[^"]+)">Older/.exec(first)?.[1]?.replaceAll('&amp;', '&');
    expect(older).toContain('admin=2&area=contacts&before=');
    expect(rows(await page(older ?? ''))).toEqual(['Added the tag Tag 1 Pat Partner']);
  });

  test('needs a signed-in admin', async () => {
    for (const url of ['/admin/audit', '/admin/notes']) {
      expect((await app.inject({ url })).statusCode).toBe(302);
    }
  });
});
