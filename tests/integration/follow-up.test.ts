import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { listEmails } from '../../src/email/messages.ts';
import { BODY_CONTEXT, createOutbox } from '../../src/email/outbox.ts';
import { attendancePages } from '../../src/follow-up/attendance-pages.ts';
import { listAttendance } from '../../src/follow-up/attendance.ts';
import { thankYouPages } from '../../src/follow-up/thank-you-pages.ts';
import { inviteService } from '../../src/invites/service.ts';
import { listInvites } from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import type { Party } from '../../src/parties/party.ts';
import { createParty, findParty, setPartyStatus } from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { saveRsvp } from '../../src/rsvp/repository.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const secrets = createSecretBox(Buffer.alloc(32, 7));
const links = inviteLinks(new URL('https://party.example.com'), secrets);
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

function appWith(emailEnabled: boolean) {
  const outbox = createOutbox({ secrets, enabled: emailEnabled });
  return buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: { auth, pages: [attendancePages(pool), thankYouPages(pool, outbox, links, null)] },
  });
}

beforeEach(() => {
  app = appWith(true);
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

describe('thank-you notes', () => {
  const tick = (ids: number[]) => ids.map((id): [string, string] => ['invite_ids', String(id)]);
  const emails = async (target: Party) =>
    (await listEmails(pool, { partyId: target.id, kind: 'thank_you' })).reverse();

  async function bodies(target: Party): Promise<string[]> {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT body_enc AS body FROM email_messages WHERE party_id = ? ORDER BY id',
      [target.id],
    );
    return rows.map((row) => secrets.open(row['body'] as Buffer, BODY_CONTEXT));
  }

  /** Opens the review page for some invites and returns what its Send button submits. */
  async function review(target: Party, ids: number[]): Promise<[string, string][]> {
    const page = await post(target, 'thank-you/review', tick(ids));
    expect(page.statusCode).toBe(200);
    const fingerprint = /name="review" value="([^"]+)"/.exec(page.body)?.[1] ?? '';
    const people = [...page.body.matchAll(/name="contact_ids" value="(\d+)" checked/g)];
    return [
      ['review', fingerprint],
      ...tick(ids),
      ...people.map((match): [string, string] => ['contact_ids', match[1] ?? '']),
    ];
  }

  test('go out as reviewed: one email per person, with their own note or the usual one', async () => {
    const target = await party();
    const [ana = 0, ben = 0] = await invite(target, [await contact('Ana'), await contact('Ben')]);
    await service.inviteTogether(
      TEST_ADMIN.id,
      target,
      [await contact('Cleo'), await contact('Dev'), await contact('Eli', false)],
      'The Does',
      1,
    );
    const household = (await listInvites(pool, target.id)).at(-1)?.id ?? 0;

    await post(target, 'thank-you', [
      ['subject', 'Thanks from {{party_title}}'],
      ['body', 'Hello {{guest_first_name}}, thanks!'],
    ]);
    await post(target, `thank-you/${ana}`, [['body', 'Dear Ana, the **cake** was great.']]);

    const page = await post(target, 'thank-you/review', tick([ana, household]));
    expect(page.body.match(/name="contact_ids"/g)).toHaveLength(3);
    expect(page.body).toContain('Thanks from Garden party');
    expect(page.body).toContain('the <strong>cake</strong> was great');
    expect(page.body).toContain('Hello Dev, thanks!');
    expect(page.body).not.toContain('Ben');
    expect(await emails(target)).toEqual([]);

    const sent = await post(target, 'thank-you/send', await review(target, [ana, household]));
    expect(sent.headers.location).toBe(`/admin/parties/${target.slug}/thank-you?sent=3`);
    expect((await emails(target)).map(({ inviteId, status }) => [inviteId, status])).toEqual([
      [ana, 'queued'],
      [household, 'queued'],
      [household, 'queued'],
    ]);
    expect(await bodies(target)).toEqual([
      'Dear Ana, the **cake** was great.',
      'Hello {{guest_first_name}}, thanks!',
      'Hello {{guest_first_name}}, thanks!',
    ]);
    expect(auth.audit.at(-1)).toMatchObject({ action: 'thank_you.send', details: { queued: 3 } });
    expect(ben).not.toBe(0);
  });

  describe('for a household where only some were coming', () => {
    async function household() {
      const target = await party();
      const [ana, ben] = [await contact('Ana'), await contact('Ben')];
      await service.inviteTogether(TEST_ADMIN.id, target, [ana, ben], null, 1);
      const id = (await listInvites(pool, target.id))[0]?.id ?? 0;
      const connection = await pool.getConnection();
      await saveRsvp(connection, id, null, {
        response: 'yes',
        announce: false,
        message: null,
        answers: {},
        attendees: [
          { contactId: ana, name: null, attending: true, answers: {} },
          { contactId: ben, name: null, attending: false, answers: {} },
        ],
      });
      connection.release();
      await post(target, 'attendance', [[`came_${id}`, '1']]);
      return { target, id, ana, ben };
    }

    test('leaves out who was not coming, and says so', async () => {
      const { target, id, ana } = await household();
      const page = await post(target, 'thank-you/review', tick([id]));
      expect(page.body.match(/the RSVP says they were not coming/g)).toHaveLength(1);
      await post(target, 'thank-you/send', await review(target, [id]));
      expect((await emails(target)).map(({ contactId }) => contactId)).toEqual([ana]);
      // Ben can still be thanked, but is not suggested.
      const list = (await get(target, 'thank-you')).body;
      expect(list).toContain(`name="invite_ids" value="${id}"`);
      expect(list).not.toMatch(/name="invite_ids"[^>]* checked/);
    });

    test('lets the admin tick and untick people', async () => {
      const { target, id, ben } = await household();
      const form = (await review(target, [id])).filter(([name]) => name !== 'contact_ids');
      const nobody = await post(target, 'thank-you/send', form);
      expect(nobody.statusCode).toBe(422);
      expect(nobody.body).toContain('Tick at least one person');
      expect(await emails(target)).toEqual([]);
      await post(target, 'thank-you/send', [...form, ['contact_ids', String(ben)]]);
      expect((await emails(target)).map(({ contactId }) => contactId)).toEqual([ben]);
    });
  });

  test('a guest without an email address gets a note to copy', async () => {
    const target = await party();
    const [eli = 0] = await invite(target, [await contact('Eli', false)]);
    await post(target, `thank-you/${eli}`, [['body', 'Dear {{guest_first_name}}, thanks!']]);
    expect((await get(target, 'thank-you')).body).toContain('Copy the note');
    const page = await get(target, `thank-you/${eli}`);
    expect(page.body).toContain('Note to copy for Eli');
    expect(page.body).toContain('Dear Eli, thanks!');
  });

  test('a note to copy has the real link of the guest, or says why it cannot', async () => {
    const target = await party();
    const [eli = 0] = await invite(target, [await contact('Eli', false)]);
    await post(target, `thank-you/${eli}`, [['body', 'Your link: {{invite_link}}']]);
    const sealed = (await listInvites(pool, target.id))[0]?.sealedToken ?? Buffer.alloc(0);
    const page = await get(target, `thank-you/${eli}`);
    expect(page.body).toContain(`Your link: ${links.url(sealed)}`);
    expect(page.body).not.toContain('their-personal-link');

    await pool.query('UPDATE invites SET token_enc = ? WHERE id = ?', [Buffer.alloc(40), eli]);
    const broken = await get(target, `thank-you/${eli}`);
    expect(broken.statusCode).toBe(200);
    expect(broken.body).toContain('cannot be copied');
    expect(broken.body).not.toContain('their-personal-link');
  });

  test('nobody is thanked twice, even when Send is pressed twice at once', async () => {
    const target = await party();
    const [ana = 0] = await invite(target, [await contact('Ana')]);
    const form = await review(target, [ana]);
    const responses = await Promise.all([
      post(target, 'thank-you/send', form),
      post(target, 'thank-you/send', form),
    ]);
    expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([303, 422]);
    expect(await emails(target)).toHaveLength(1);
    expect((await post(target, 'thank-you/review', tick([ana]))).statusCode).toBe(422);
    expect((await post(target, `thank-you/${ana}`, [['body', 'Late change']])).statusCode).toBe(
      409,
    );
  });

  test('an email that failed can be sent again', async () => {
    const target = await party();
    const [ana = 0] = await invite(target, [await contact('Ana')]);
    await post(target, 'thank-you/send', await review(target, [ana]));
    await pool.query(
      "UPDATE email_messages SET status = 'failed', last_error = 'No such mailbox' WHERE party_id = ?",
      [target.id],
    );
    expect((await get(target, 'thank-you')).body).toContain('No such mailbox');
    await post(target, 'thank-you/send', await review(target, [ana]));
    expect((await emails(target)).map(({ status }) => status)).toEqual(['failed', 'queued']);
  });

  test('nothing is sent when a note changed after the review', async () => {
    const target = await party();
    const [ana = 0] = await invite(target, [await contact('Ana')]);
    const form = await review(target, [ana]);
    await post(target, `thank-you/${ana}`, [['body', 'A better note']]);
    const response = await post(target, 'thank-you/send', form);
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain('Nothing was sent');
    expect(response.body).toContain('A better note');
    expect(await emails(target)).toEqual([]);
  });

  test('ticks who came, or who said yes until attendance is marked', async () => {
    const target = await party();
    const [ana = 0, ben = 0, cleo = 0] = await invite(target, [
      await contact('Ana'),
      await contact('Ben'),
      await contact('Cleo', false),
    ]);
    for (const id of [ana, ben, cleo]) await reply(id, 'yes');
    const ticked = async () =>
      [...(await get(target, 'thank-you')).body.matchAll(/value="(\d+)"[^>]* checked/g)].map(
        (match) => Number(match[1]),
      );
    expect(await ticked()).toEqual([ana, ben]);
    await post(target, 'attendance', [
      [`came_${ana}`, '0'],
      [`came_${ben}`, '1'],
    ]);
    expect(await ticked()).toEqual([ben]);
  });

  test('a note shows what the guest wrote and can go back to the usual message', async () => {
    const target = await party();
    const [ana = 0] = await invite(target, [await contact('Ana')]);
    await reply(ana, 'yes');
    await post(target, `thank-you/${ana}`, [['body', 'Just for Ana']]);
    const page = await get(target, `thank-you/${ana}`);
    expect(page.body).toContain('We are bringing the lemon cake');
    expect(page.body).toContain('Just for Ana');
    await post(target, `thank-you/${ana}/reset`);
    expect((await get(target, `thank-you/${ana}`)).body).not.toContain('Just for Ana');
  });

  test('refuses blank messages and misspelled variables', async () => {
    const target = await party();
    const [ana = 0] = await invite(target, [await contact('Ana')]);
    const blank = await post(target, `thank-you/${ana}`, [['body', '  ']]);
    expect(blank.statusCode).toBe(422);
    const typo = await post(target, 'thank-you', [
      ['subject', 'Thanks'],
      ['body', 'Hi {{guest_frist_name}}'],
    ]);
    expect(typo.statusCode).toBe(422);
    expect(typo.body).toContain('Hi {{guest_frist_name}}');
    expect(typo.body).toContain('does not mean anything');
  });

  test('escapes what admins type', async () => {
    const target = await party();
    const [ana = 0] = await invite(target, [await contact('Ana')]);
    await post(target, `thank-you/${ana}`, [['body', '<script>alert(1)</script>']]);
    expect((await get(target, `thank-you/${ana}`)).body).not.toContain('<script>alert');
    const page = await post(target, 'thank-you/review', tick([ana]));
    expect(page.body).not.toContain('<script>alert');
  });

  test('wait for the party to start, for email to be set up, and for a restored party', async () => {
    const future = await party(new Date('2099-01-10T23:00:00Z'));
    const [ana = 0] = await invite(future, [await contact('Ana')]);
    expect((await get(future, 'thank-you')).body).toContain('once the party has started');
    expect((await post(future, 'thank-you/review', tick([ana]))).statusCode).toBe(409);
    expect((await post(future, `thank-you/${ana}`, [['body', 'Early']])).statusCode).toBe(303);

    const past = await party();
    const [ben = 0] = await invite(past, [await contact('Ben')]);
    const form = await review(past, [ben]);
    await app.close();
    app = appWith(false);
    expect((await get(past, 'thank-you')).body).toContain('Email is not set up');
    expect((await post(past, 'thank-you/send', form)).statusCode).toBe(409);

    await pool.query('UPDATE parties SET archived_at = NOW(3) WHERE id = ?', [past.id]);
    for (const page of ['thank-you', `thank-you/${ben}`]) {
      const response = await get(past, page);
      expect(response.statusCode).toBe(200);
      expect(response.body.match(/<form/g) ?? []).toHaveLength(1);
    }
    expect((await post(past, `thank-you/${ben}`, [['body', 'x']])).statusCode).toBe(409);
  });

  test('never reach the invites of another party', async () => {
    const target = await party();
    const other = await party();
    const [ana = 0] = await invite(other, [await contact('Ana')]);
    expect((await get(target, `thank-you/${ana}`)).statusCode).toBe(404);
    expect((await post(target, 'thank-you/review', tick([ana]))).statusCode).toBe(422);
  });
});
