import { tmpdir } from 'node:os';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { dashboardPage } from '../../src/admin/dashboard-page.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { inTransaction } from '../../src/db/transaction.ts';
import { emailStatusPage, partyEmailPages } from '../../src/email/admin-pages.ts';
import { smtpMailer, type Mailer } from '../../src/email/mailer.ts';
import { emailProblems, listEmails, retryFailed } from '../../src/email/messages.ts';
import { reportFailure } from '../../src/email/failure-report.ts';
import { createOutbox } from '../../src/email/outbox.ts';
import { emailSender } from '../../src/email/sender.ts';
import { findTemplate, saveTemplate } from '../../src/email/templates.ts';
import { emailTracking } from '../../src/email/tracking.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import { linkPages } from '../../src/invites/link-pages.ts';
import { invitePages } from '../../src/invites/admin-pages.ts';
import {
  holdInvite,
  insertInvite,
  listInvites,
  mergeInvites,
  replaceToken,
  revokeInvite,
} from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { createJobRunner } from '../../src/jobs/runner.ts';
import type { Party, PartyDetails } from '../../src/parties/party.ts';
import {
  createParty,
  duplicateParty,
  findParty,
  setPartyStatus,
} from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { photoGalleries, type PhotoGalleries } from '../../src/photos/galleries.ts';
import { Browser } from '../support/browser.ts';
import { fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { smtpError, startMailCatcher, type MailCatcher } from '../support/mail-catcher.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const secrets = createSecretBox(Buffer.alloc(32, 7));
const links = inviteLinks(new URL(ORIGIN), secrets);
const outbox = createOutbox({ secrets, enabled: true });
const photos = photoGalleries({
  publicUrl: new URL('https://memtly.example.com'),
  secrets,
  memtly: null,
});
const auth = fakeAdminAuth();
const logger = pino({ level: 'silent' });

let database: TestDatabase;
let pool: Pool;
let catcher: MailCatcher;
let mailer: Mailer;
let app: ReturnType<typeof buildApp>;
let admin: Browser;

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

beforeEach(async () => {
  await pool.query('DELETE FROM jobs');
  await pool.query('DELETE FROM invite_events');
  await pool.query('DELETE FROM email_messages');
  await pool.query('DELETE FROM email_templates');
  auth.audit.length = 0;
  catcher = await startMailCatcher();
  mailer = smtpMailer(catcher.config, { encrypted: false });
  app = site();
  admin = new Browser(app, ORIGIN, SIGNED_IN);
  return async () => {
    await app.close();
    mailer.close();
    await catcher.close();
  };
});

function site(enabled = true, galleries: PhotoGalleries | null = photos) {
  const options = {
    pool,
    outbox: createOutbox({ secrets, enabled }),
    from: enabled ? catcher.config.from : null,
    dailyLimit: 2,
    photos: galleries,
  };
  return buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: {
      auth,
      pages: [
        dashboardPage(pool, { emailProblems: () => emailProblems(pool) }),
        invitePages(pool, links),
        partyEmailPages(options),
        emailStatusPage(options),
        linkPages(pool, links, galleries),
      ],
    },
    emailTracking: emailTracking(pool, []),
    inviteGuestPages: inviteGuestPages({
      uploadDir: tmpdir(),
      pool,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      trustedProxies: [],
      outbox: options.outbox,
      photos: galleries,
    }),
  });
}

/** What the running app does with its queue, without the waits between emails. */
function worker(options: { mailer?: Mailer; dailyLimit?: number; spacingMs?: number } = {}) {
  const sender = emailSender({
    pool,
    mailer,
    links,
    secrets,
    baseUrl: new URL(ORIGIN),
    secretKey: Buffer.alloc(32, 1),
    dailyLimit: 100,
    logger,
    spacingMs: 0,
    photos,
    ...options,
  });
  const handlers = { ...sender.guestJobs, ...sender.adminJobs };
  return createJobRunner({ pool, handlers, logger });
}

const started = { startsAt: new Date('2025-07-15T23:00:00Z') };

const makeDue = () => pool.query('UPDATE jobs SET run_at = UTC_TIMESTAMP(3)');

const details: PartyDetails = {
  title: 'Garden party',
  descriptionMd: null,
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
  defaultPlusOnes: 0,
  plusOneNames: 'optional',
  guestListVisibility: 'hidden',
};

async function newParty(changes: Partial<PartyDetails> = {}): Promise<Party> {
  const slug = await createParty(pool, { ...details, ...changes }, TEST_ADMIN.id);
  const created = await findParty(pool, slug);
  await setPartyStatus(pool, created?.id ?? 0, 'active');
  const party = await findParty(pool, slug);
  if (!party) throw new Error('no party');
  return party;
}

let contacts = 0;
/** One invite for these people. Returns its id and theirs. */
async function invite(party: Party, ...firstNames: string[]) {
  const contactIds: number[] = [];
  for (const first_name of firstNames) {
    contacts += 1;
    contactIds.push(
      await insertContact(pool, {
        first_name,
        last_name: 'Guest',
        display_name: null,
        email:
          first_name === 'Nomail' ? null : `${first_name.toLowerCase()}${contacts}@example.com`,
        notes: null,
        dietary: null,
        accessibility: null,
      }),
    );
  }
  const id = await inTransaction(pool, (connection) =>
    insertInvite(connection, party.id, links.create(), {
      contactIds,
      householdName: null,
      tier: 1,
    }),
  );
  return { id, contactIds };
}

async function reply(inviteId: number, response: 'yes' | 'no' | 'maybe') {
  await pool.execute(
    `INSERT INTO rsvps (invite_id, response, attendee_count, first_submitted_at, updated_at, version)
     VALUES (?, ?, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 1)`,
    [inviteId, response],
  );
}

async function queue(
  party: Party,
  to: { id: number; contactIds: number[] },
  changes: {
    kind?: 'invite' | 'reminder' | 'thank_you' | 'photos';
    subject?: string;
    bodyMd?: string;
  } = {},
): Promise<number> {
  const id = await outbox.queueToGuest(await freshConnection(), {
    partyId: party.id,
    inviteId: to.id,
    contactId: to.contactIds[0] ?? 0,
    kind: 'invite',
    subject: 'Hello {{guest_first_name}}',
    bodyMd: 'Come to {{party_title}}.\n\n[Open]({{invite_link}})',
    ...changes,
  });
  return id ?? 0;
}

/** The outbox takes a connection so it can join a transaction. A pool works the same way. */
const freshConnection = () => Promise.resolve(pool as unknown as mysql.Connection);

async function message(id: number): Promise<RowDataPacket> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM email_messages WHERE id = ?', [
    id,
  ]);
  if (!rows[0]) throw new Error(`no message ${id}`);
  return rows[0];
}

const addGallery = (party: Party) =>
  inTransaction(pool, (connection) =>
    photos.enter(connection, party.id, { identifier: 'a'.repeat(32), key: 'gallery-key' }),
  );

const recipients = () => catcher.emails.map(({ to }) => (Array.isArray(to) ? '' : to?.text));

async function inviteUrl(party: Party, id: number): Promise<string> {
  const found = (await listInvites(pool, party.id)).find((entry) => entry.id === id);
  return links.url(found?.sealedToken ?? Buffer.alloc(0));
}

describe('sending', () => {
  test('a guest gets their own link, from the host, with a picture that shows it was opened', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    const id = await queue(party, ana);
    expect(String((await message(id))['body_enc'])).not.toContain('Open');
    await worker().runDue();

    const [email] = catcher.emails;
    const url = await inviteUrl(party, ana.id);
    expect(email?.subject).toBe('Hello Ana');
    expect(email?.from?.text).toBe('"Our Parties" <host@example.com>');
    expect(email?.html).toContain(`href="${url}"`);
    // The top names the party, in its color.
    expect(email?.html).toMatch(/<p class="party">[^<]+<\/p>/);
    expect(email?.html).toMatch(/\.party \{[^}]*background: #883e2c;/);
    expect(email?.html).toMatch(/prefers-color-scheme: dark\) \{[^@]*a \{ color: #[0-9a-f]{6}; \}/);
    expect(email?.text).toContain(`Open (${url})`);
    expect(await message(id)).toMatchObject({ status: 'sent', subject: 'Hello Ana' });
    expect((await listInvites(pool, party.id))[0]?.status).toBe('sent');
    // The link itself never reaches the tables.
    const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM email_messages');
    expect(JSON.stringify(rows)).not.toContain(url.split('/').at(-1));

    const picture = /src="https:\/\/party\.example\.com(\/t\/o\/[^"]+\.gif)"/.exec(
      String(email?.html),
    )?.[1];
    const response = await app.inject(picture ?? '');
    expect(response.headers['content-type']).toBe('image/gif');
    const [listed] = await listEmails(pool, { partyId: party.id });
    expect(listed?.openedAt).toBeInstanceOf(Date);
    const unknown = await app.inject('/t/o/AbCdEfGhIjKlMnOpQrStUv.gif');
    expect(unknown.rawPayload.equals(response.rawPayload)).toBe(true);
    const [events] = await pool.query<RowDataPacket[]>('SELECT * FROM invite_events');
    expect(events).toHaveLength(1);
  });

  test('is undone with the transaction that queued it, and runs once', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    await expect(
      inTransaction(pool, async (connection) => {
        await outbox.queueToGuest(connection, {
          partyId: party.id,
          inviteId: ana.id,
          contactId: ana.contactIds[0] ?? 0,
          kind: 'invite',
          subject: 's',
          bodyMd: 'b',
        });
        throw new Error('changed my mind');
      }),
    ).rejects.toThrow('changed my mind');
    await worker().runDue();
    expect(catcher.emails).toHaveLength(0);

    await queue(party, ana);
    await Promise.all([worker().runDue(), worker().runDue()]);
    expect(catcher.emails).toHaveLength(1);
  });

  test('the address stays hidden until the guest says yes', async () => {
    const party = await newParty({ addressAfterYes: true });
    const [ana, ben] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
    await reply(ben.id, 'yes');
    for (const to of [ana, ben]) await queue(party, to, { bodyMd: 'Hi\n\nAddress: {{address}}' });
    await worker().runDue();
    expect(catcher.emails.map(({ text }) => text?.trim())).toEqual([
      'Hi',
      'Hi\n\nAddress: 1 Main St',
    ]);
  });

  test.each([
    ['revoked', 'The invite was revoked.'],
    ['held', 'The invite is waiting to be released.'],
    ['ended', 'The party was not turned on.'],
    ['replied', 'They had already replied.'],
  ])('is cancelled when the invite is %s by then', async (reason, lastError) => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    const id = await queue(party, ana, { kind: 'reminder' });
    if (reason === 'revoked') await revokeInvite(pool, ana.id);
    if (reason === 'held') await holdInvite(pool, ana.id);
    if (reason === 'ended') await setPartyStatus(pool, party.id, 'ended');
    if (reason === 'replied') await reply(ana.id, 'no');
    await worker().runDue();
    expect(catcher.emails).toHaveLength(0);
    expect(await message(id)).toMatchObject({ status: 'cancelled', last_error: lastError });
  });

  test('a thank-you goes out after the party has ended', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    await setPartyStatus(pool, party.id, 'ended');
    await queue(party, ana, { kind: 'thank_you' });
    await worker().runDue();
    expect(catcher.emails).toHaveLength(1);
  });

  test.each([
    ['has no gallery', 'The party has no photo gallery.'],
    ['is a draft again', 'The party was not turned on.'],
    ['was moved to later', 'The party has not started, so its photos are not open yet.'],
  ])('a photos email is cancelled when the party %s', async (reason, lastError) => {
    const party = await newParty(reason === 'was moved to later' ? {} : started);
    const ana = await invite(party, 'Ana');
    if (reason !== 'has no gallery') await addGallery(party);
    if (reason === 'is a draft again') {
      await setPartyStatus(pool, party.id, 'draft');
    }
    const id = await queue(party, ana, { kind: 'photos' });
    await worker().runDue();
    expect(catcher.emails).toHaveLength(0);
    expect(await message(id)).toMatchObject({ status: 'cancelled', last_error: lastError });
  });

  test('a refused address fails at once and does not hold up the others', async () => {
    const party = await newParty();
    const [ana, ben] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
    const [first] = [await queue(party, ana), await queue(party, ben)];
    catcher.onRecipient = (address) => {
      if (address.startsWith('ana')) throw smtpError(550, '5.1.1 No such user');
    };
    await worker().runDue();
    const failed = await message(first);
    expect(failed['status']).toBe('failed');
    expect(failed['last_error']).toMatch(/refused this email:.*No such user/);
    expect(recipients()).toEqual([expect.stringMatching(/^ben/)]);
    expect((await emailProblems(pool)).failed).toMatchObject([{ slug: party.slug, count: 1 }]);

    catcher.onRecipient = () => undefined;
    expect(await inTransaction(pool, (c) => retryFailed(c, party.id))).toBe(1);
    await worker().runDue();
    expect(await message(first)).toMatchObject({ status: 'sent', last_error: null });
  });

  test('goes to the address the contact has by then, or not at all without one', async () => {
    const party = await newParty();
    const [ana, ben] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
    const [first, second] = [await queue(party, ana), await queue(party, ben)];
    catcher.onRecipient = () => {
      throw smtpError(550, '5.1.1 No such user');
    };
    await worker().runDue();
    catcher.onRecipient = () => undefined;
    const setAddress = (contactId: number | undefined, address: string | null) =>
      pool.execute('UPDATE contacts SET email = ? WHERE id = ?', [address, contactId ?? 0]);
    await setAddress(ana.contactIds[0], 'corrected@example.com');
    await setAddress(ben.contactIds[0], null);
    await inTransaction(pool, (c) => retryFailed(c, party.id));
    await worker().runDue();
    expect(recipients()).toEqual(['corrected@example.com']);
    expect(await message(first)).toMatchObject({
      status: 'sent',
      to_address: 'corrected@example.com',
    });
    expect(await message(second)).toMatchObject({
      status: 'cancelled',
      last_error: 'This person no longer has an email address.',
    });
  });

  test('a failed email is not repeated after a newer one of its kind', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    const old = await queue(party, ana);
    await pool.query("UPDATE email_messages SET status = 'failed' WHERE id = ?", [old]);
    await queue(party, ana);
    expect(await inTransaction(pool, (c) => retryFailed(c, party.id))).toBe(0);
    expect(await message(old)).toMatchObject({ status: 'cancelled' });
  });

  test('a temporary problem is tried again with the same message id, then given up on', async () => {
    const party = await newParty();
    const id = await queue(party, await invite(party, 'Ana'));
    const ids: string[] = [];
    const flaky: Mailer = {
      send: (email) => {
        ids.push(email.messageId);
        return mailer.send(email);
      },
      close: () => undefined,
    };
    catcher.onRecipient = () => {
      throw smtpError(451, '4.3.0 Try later');
    };
    const jobs = worker({ mailer: flaky });
    await jobs.runDue();
    expect(await message(id)).toMatchObject({ status: 'queued' });
    for (let attempt = 2; attempt <= 5; attempt += 1) {
      await makeDue();
      await jobs.runDue();
    }
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(1);
    const failed = await message(id);
    expect(failed['status']).toBe('failed');
    expect(failed['last_error']).toMatch(/try again later:.*4\.3\.0/);
  });

  test('a wrong app password pauses everything without using up tries', async () => {
    const party = await newParty();
    const [ana, ben] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
    const ids = [await queue(party, ana), await queue(party, ben)];
    const wrong = smtpMailer({ ...catcher.config, password: 'nope' }, { encrypted: false });
    let sends = 0;
    const counted: Mailer = {
      send: (email) => {
        sends += 1;
        return wrong.send(email);
      },
      close: () => undefined,
    };
    await worker({ mailer: counted }).runDue();
    wrong.close();
    expect(sends).toBe(1);
    for (const id of ids) expect((await message(id))['status']).toBe('queued');
    const [jobs] = await pool.query<RowDataPacket[]>(
      'SELECT attempts, TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(3), run_at) AS wait FROM jobs',
    );
    expect(jobs).toMatchObject([
      { attempts: 0, wait: 14 },
      { attempts: 0, wait: 14 },
    ]);
    expect((await emailProblems(pool)).waiting).toMatchObject({
      count: 2,
      reason: expect.stringContaining('app password') as string,
    });

    // The next start of the app has the right password.
    await makeDue();
    await worker().runDue();
    expect(catcher.emails).toHaveLength(2);
    expect((await emailProblems(pool)).waiting).toBeNull();
  });

  test('stops at the daily limit and goes on a day after the first email', async () => {
    const party = await newParty();
    for (const name of ['Ana', 'Ben', 'Cyd']) await queue(party, await invite(party, name));
    await worker({ dailyLimit: 2 }).runDue();
    expect(catcher.emails).toHaveLength(2);
    const [jobs] = await pool.query<RowDataPacket[]>(
      `SELECT attempts, TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(3), run_at) AS wait
         FROM jobs WHERE done_at IS NULL`,
    );
    expect(jobs).toMatchObject([{ attempts: 0, wait: 24 * 60 - 1 }]);

    await outbox.queueToAdmin(await freshConnection(), {
      adminId: TEST_ADMIN.id,
      subject: 'Reset',
      bodyMd: '<https://party.example.com/reset/a_b_c>',
    });
    await worker({ dailyLimit: 2 }).runDue();
    expect(recipients().at(-1)).toBe(TEST_ADMIN.email);

    await pool.query('UPDATE email_messages SET sent_at = sent_at - INTERVAL 1 DAY');
    await makeDue();
    await worker({ dailyLimit: 2 }).runDue();
    expect(catcher.emails).toHaveLength(4);
  });

  test('waits between emails to guests', async () => {
    const party = await newParty();
    for (const name of ['Ana', 'Ben', 'Cyd']) await queue(party, await invite(party, name));
    const started = Date.now();
    await worker({ spacingMs: 200 }).runDue();
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(catcher.emails).toHaveLength(3);
  });

  test('an email that was cut off by a crash is not sent again by itself', async () => {
    const party = await newParty();
    const id = await queue(party, await invite(party, 'Ana'));
    await pool.query("UPDATE email_messages SET status = 'sending' WHERE id = ?", [id]);
    await worker().runDue();
    expect(catcher.emails).toHaveLength(0);
    const cutOff = await message(id);
    expect(cutOff).toMatchObject({ status: 'failed' });
    expect(cutOff['last_error']).toContain('may or may not have arrived');
  });
});

describe('confirming a reply', () => {
  /** Fills in the RSVP form like a guest would. */
  async function submit(
    party: Party,
    inviteId: number,
    answers: Record<string, string>,
    target = app,
  ) {
    const path = new URL(await inviteUrl(party, inviteId)).pathname;
    const browser = new Browser(target, ORIGIN);
    const { body } = await browser.get(`${path}/rsvp`);
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(body)?.[1];
    const response = await browser.submit(`${path}/rsvp`, {
      version: field('version') ?? '',
      form: field('form') ?? '',
      ...answers,
    });
    expect(response.statusCode).toBe(303);
  }

  test('everyone on the invite with an address gets the reply and the party details', async () => {
    const party = await newParty({ addressAfterYes: true, yesLabel: 'Count me in' });
    const household = await invite(party, 'Ana', 'Ben', 'Nomail');
    await submit(party, household.id, { response: 'yes', coming_m1: 'on', coming_m2: 'on' });
    await worker().runDue();
    expect(recipients()).toEqual([expect.stringMatching(/^ana/), expect.stringMatching(/^ben/)]);
    const [email] = catcher.emails;
    expect(email?.subject).toBe('Your reply for Garden party');
    expect(email?.text).toContain('Your reply: Count me in, 2 people');
    expect(email?.text).toContain('1 Main St');
    expect(email?.text).toContain(await inviteUrl(party, household.id));
  });

  test('a changed reply is confirmed again, once, with only the latest answer', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    await submit(party, ana.id, { response: 'yes', coming_m1: 'on' });
    await submit(party, ana.id, { response: 'no' });
    await worker().runDue();
    expect(catcher.emails.map(({ text }) => /Your reply: (.*)/.exec(text ?? '')?.[1])).toEqual([
      'No',
    ]);
    await submit(party, ana.id, { response: 'maybe', coming_m1: 'on' });
    await worker().runDue();
    expect(catcher.emails).toHaveLength(2);
  });

  test('stops after five in a day, so a link cannot be used to flood somebody', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    for (let time = 0; time < 7; time += 1) {
      await submit(party, ana.id, { response: time % 2 === 0 ? 'no' : 'maybe', coming_m1: 'on' });
      await worker().runDue();
    }
    expect(catcher.emails).toHaveLength(5);
  });

  test('uses the wording of the party', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    const path = `/admin/parties/${party.slug}/email`;
    const { body } = await admin.get(`${path}/new?kind=confirmation`);
    expect(body).toContain('as soon as a guest replies');
    const wording = {
      kind: 'confirmation',
      who: 'all',
      invite: '',
      subject: 'Noted',
      body: 'You said {{rsvp_reply}}',
    };
    const preview = await admin.submit(`${path}/preview`, wording);
    expect(preview.body).toContain('You said Yes, 1 person');
    expect(preview.body).not.toContain('Send to');
    const send = { ...wording, send_key: crypto.randomUUID(), expected: '1' };
    expect((await admin.submit(`${path}/send`, send)).statusCode).toBe(409);
    await admin.submit(`${path}/wording`, { ...wording, scope: 'party' });

    await submit(party, ana.id, { response: 'no' });
    await worker().runDue();
    expect(catcher.emails.map(({ subject, text }) => [subject, text?.trim()])).toEqual([
      ['Noted', 'You said No'],
    ]);
    expect((await admin.get(path)).body).toContain('RSVP confirmation');
  });

  test('a reply is saved without an email while email is not set up', async () => {
    const off = site(false);
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    await submit(party, ana.id, { response: 'no' }, off);
    expect(await listEmails(pool, { partyId: party.id })).toEqual([]);
    await off.close();
  });
});

describe('telling admins that the nightly run failed', () => {
  const output = '2026-12-22 03:00:01 EST ERROR: the database backup failed\n';
  const tell = (options: Partial<Parameters<typeof reportFailure>[0]> = {}) =>
    inTransaction(pool, (connection) =>
      reportFailure({
        connect: () => Promise.resolve(connection),
        outbox,
        mailer,
        from: catcher.config.from.address,
        baseUrl: new URL(ORIGIN),
        step: 'backup',
        output,
        ...options,
      }),
    );

  test('emails admins who can sign in, with what the script said', async () => {
    const extra = await inTransaction(pool, async (connection) => [
      await createAdmin(connection, { ...person('joined'), passwordHash: 'x' }),
      await createAdmin(connection, { ...person('left'), passwordHash: 'x' }),
      await createAdmin(connection, { ...person('invited'), passwordHash: null }),
    ]);
    await pool.query('UPDATE admins SET disabled_at = UTC_TIMESTAMP(3) WHERE id = ?', [extra[1]]);
    expect(await tell()).toBe('emailed joined@example.com');
    const [email] = catcher.emails;
    expect(recipients()).toEqual(['joined@example.com']);
    expect(email?.subject).toBe('The nightly backup of your party site failed');
    expect(email?.text).toContain('ERROR: the database backup failed');
    expect(email?.text).toContain('no update was tried');

    await tell({ step: 'update' });
    expect(catcher.emails[1]?.subject).toBe('The nightly update of your party site failed');

    // The app keeps trying when the mail server is away for now.
    catcher.onRecipient = () => {
      throw smtpError(451, '4.3.0 Try later');
    };
    expect(await tell()).toMatch(/^the app will keep trying to email joined@example.com .*4\.3\.0/);
    catcher.onRecipient = () => undefined;
    await worker().runDue();
    expect(catcher.emails).toHaveLength(3);
    expect(catcher.emails[2]?.text).toContain('ERROR: the database backup failed');

    catcher.onRecipient = () => {
      throw smtpError(550, '5.1.1 No such user');
    };
    await expect(tell()).rejects.toThrow(/could not email joined@example.com.*No such user/);
    await pool.query('DELETE FROM email_messages');
    await pool.query('DELETE FROM admins WHERE id IN (?)', [extra]);
  });

  test('falls back to the sending account when there is no database or admin', async () => {
    const connect = () => Promise.reject(new Error('connect ECONNREFUSED'));
    expect(await tell({ connect })).toBe('emailed host@example.com');
    expect(await tell()).toBe('emailed host@example.com');
    catcher.onRecipient = () => {
      throw smtpError(451, '4.3.0 Try later');
    };
    await expect(tell({ connect })).rejects.toThrow(/could not email host@example.com/);
  });

  const person = (name: string) => ({ email: `${name}@example.com`, displayName: name });
});

describe('emails to admins', () => {
  const queueReset = async (expiresAt?: Date) =>
    outbox.queueToAdmin(await freshConnection(), {
      adminId: TEST_ADMIN.id,
      subject: 'Reset your password',
      bodyMd: 'Open <https://party.example.com/reset/a_b*c>',
      ...(expiresAt && { expiresAt }),
    });

  test('are erased once sent and have no tracking picture', async () => {
    const id = await queueReset();
    await worker().runDue();
    expect(catcher.emails[0]?.text?.trim()).toBe('Open https://party.example.com/reset/a_b*c');
    expect(catcher.emails[0]?.html).not.toContain('<img');
    expect(await message(id)).toMatchObject({
      status: 'sent',
      body_enc: null,
      open_token_hash: null,
    });
  });

  test('are erased and not sent after they expire', async () => {
    const id = await queueReset(new Date(Date.now() - 1000));
    await worker().runDue();
    expect(catcher.emails).toHaveLength(0);
    expect(await message(id)).toMatchObject({ status: 'cancelled', body_enc: null });
  });
});

test('combining invites keeps the emails that were sent', async () => {
  const party = await newParty();
  const [ana, ben] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
  await queue(party, ben);
  await worker().runDue();
  await inTransaction(pool, (connection) =>
    mergeInvites(connection, { id: ana.id, householdName: null }, [ben.id]),
  );
  expect(await listEmails(pool, { partyId: party.id })).toMatchObject([{ inviteId: ana.id }]);
});

test('nothing can be queued while email is not set up', async () => {
  const off = createOutbox({ secrets, enabled: false });
  await expect(
    off.queueToAdmin(await freshConnection(), { adminId: 1, subject: 's', bodyMd: 'b' }),
  ).rejects.toThrow('not set up');
});

describe('the email pages', () => {
  const page = (party: Party, suffix = '') => `/admin/parties/${party.slug}/email${suffix}`;
  const draft = {
    kind: 'invite',
    who: 'new',
    invite: '',
    subject: 'Hi {{guest_first_name}}',
    body: 'Come!\n\n[Open]({{invite_link}})',
  };
  const hidden = (html: string, name: string) =>
    new RegExp(`type="hidden" name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';

  async function preview(party: Party, changes: Partial<typeof draft> = {}) {
    await admin.get(page(party, `/new?kind=${changes.kind ?? draft.kind}`));
    const { body, statusCode } = await admin.submit(page(party, '/preview'), {
      ...draft,
      ...changes,
    });
    return {
      statusCode,
      body,
      send: {
        ...draft,
        ...changes,
        send_key: hidden(body, 'send_key'),
        expected: hidden(body, 'expected'),
      },
    };
  }

  test('previewing sends nothing, and pressing Send twice sends once', async () => {
    const party = await newParty();
    await invite(party, 'Ana', 'Ben');
    await invite(party, 'Nomail');
    const { body, send } = await preview(party);
    expect(body).toContain('<strong>Hi Ana</strong>');
    expect(body).toContain('Send to 2 people');
    expect(body).toMatch(/left out:\s*<a[^>]+>Nomail Guest<\/a>/);
    expect(body).not.toContain(`${ORIGIN}/i/`);
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(0);

    for (let press = 0; press < 2; press += 1) {
      const sent = await admin.submit(page(party, '/send'), send);
      expect(sent.headers.location).toBe(page(party, '?done=sent'));
    }
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(2);
    expect(auth.audit.map(({ action }) => action)).toEqual(['email.send']);
    expect((await preview(party)).body).toContain('Nobody would get this email');

    await worker().runDue();
    const overview = (await admin.get(page(party))).body;
    expect(overview).toContain('Ana Guest');
    expect(overview).toMatch(/<dt>Sent<\/dt><dd>2<\/dd>/);
    const tracking = (await admin.get(`/admin/parties/${party.slug}/tracking`)).body;
    expect(tracking).toMatch(/<dt>Sent<\/dt><dd>1<\/dd>/);
  });

  test('refuses to send when the list of guests changed since the preview', async () => {
    const party = await newParty();
    await invite(party, 'Ana');
    const { send } = await preview(party);
    await invite(party, 'Ben');
    const response = await admin.submit(page(party, '/send'), send);
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain('Send to 2 people');
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(0);
  });

  test('reminders go only to guests who have not replied', async () => {
    const party = await newParty();
    const [ana] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
    await reply(ana.id, 'yes');
    const { body } = await preview(party, { kind: 'reminder', who: 'waiting' });
    expect(body).toContain('Send to 1 person');
    expect(body).toContain('Ben Guest');
    expect(body).not.toContain('Ana Guest');
    const everyone = await preview(party, { kind: 'reminder', who: 'all' });
    expect(everyone.statusCode).toBe(422);
  });

  test('one guest can be emailed from their invite', async () => {
    const party = await newParty();
    const [ana] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
    const show = (await admin.get(`/admin/parties/${party.slug}/guests/${ana.id}`)).body;
    expect(show).toContain(`/email/new?kind=invite&amp;invite=${ana.id}`);
    const { body } = await preview(party, { who: 'one', invite: String(ana.id) });
    expect(body).toContain('Send to 1 person');
    const other = await newParty();
    const wrong = await preview(other, { who: 'one', invite: String(ana.id) });
    expect(wrong.statusCode).toBe(404);
  });

  test('says how many wait for the next day', async () => {
    const party = await newParty();
    await invite(party, 'Ana', 'Ben', 'Cyd');
    expect((await preview(party)).body).toMatch(/1 person will get this later/);
  });

  test('explains mistakes in the wording', async () => {
    const party = await newParty();
    const { statusCode, body } = await preview(party, {
      subject: '{{invite_link}}',
      body: '{{nmae}}',
    });
    expect(statusCode).toBe(422);
    expect(body).toContain('The personal link cannot go in the subject.');
    expect(body).toContain('{{nmae}} does not mean anything.');
  });

  test('wording is kept for one party or for all, and copied with a party', async () => {
    const [party, other] = [await newParty(), await newParty()];
    await admin.get(page(party, '/new?kind=invite'));
    await admin.submit(page(party, '/wording'), { ...draft, subject: 'All', scope: 'all' });
    await admin.submit(page(party, '/wording'), { ...draft, subject: 'Mine', scope: 'party' });
    await admin.submit(page(party, '/wording'), { ...draft, subject: 'Mine 2', scope: 'party' });
    expect((await findTemplate(pool, party.id, 'invite')).subject).toBe('Mine 2');
    expect((await findTemplate(pool, other.id, 'invite')).subject).toBe('All');
    const copy = await findParty(pool, await duplicateParty(pool, party, TEST_ADMIN.id));
    expect((await findTemplate(pool, copy?.id ?? 0, 'invite')).subject).toBe('Mine 2');
  });

  test('waiting emails can be stopped', async () => {
    const party = await newParty();
    await queue(party, await invite(party, 'Ana'));
    await admin.get(page(party));
    await admin.submit(page(party, '/stop'));
    await worker().runDue();
    expect(catcher.emails).toHaveLength(0);
    expect(await listEmails(pool, { partyId: party.id })).toMatchObject([{ status: 'cancelled' }]);
  });

  test('a draft party cannot send', async () => {
    const party = await newParty();
    await invite(party, 'Ana');
    const { send } = await preview(party);
    await setPartyStatus(pool, party.id, 'draft');
    expect((await admin.submit(page(party, '/send'), send)).statusCode).toBe(409);
    expect((await preview(party)).body).not.toContain('Send to');
  });

  test('the photos email takes guests to the gallery, also after the party', async () => {
    const party = await newParty(started);
    const ana = await invite(party, 'Ana');
    await reply(ana.id, 'yes');
    await addGallery(party);
    await setPartyStatus(pool, party.id, 'ended');
    const overview = (await admin.get(page(party))).body;
    expect(overview).toContain('/email/new?kind=photos');
    expect(overview).not.toContain('/email/new?kind=reminder');

    const wording = (await findTemplate(pool, party.id, 'photos')) as { bodyMd: string };
    const photosDraft = { kind: 'photos', who: 'yes', body: wording.bodyMd };
    const { body, send } = await preview(party, photosDraft);
    expect(body).toContain('their-personal-link/photos');
    expect(body).toContain('Send to 1 person');
    const sent = await admin.submit(page(party, '/send'), send);
    expect(sent.headers.location).toBe(page(party, '?done=sent'));
    await worker().runDue();

    const link = `${await inviteUrl(party, ana.id)}/photos`;
    expect(catcher.emails[0]?.text).toContain(`See the photos (${link})`);
    expect(catcher.emails[0]?.html).toContain(`href="${link}"`);
    expect(catcher.emails[0]?.html).not.toContain('gallery-key');
    const opened = await app.inject(new URL(link).pathname);
    expect(opened.headers.location).toBe(await photos.guestUrl(pool, party.id));
  });

  test('the photos email waits for a gallery, and other emails for an active party', async () => {
    const party = await newParty(started);
    await reply((await invite(party, 'Ana')).id, 'yes');
    const early = await preview(party, { kind: 'photos', who: 'yes' });
    expect(early.body).toContain('This party has no photo gallery yet');
    expect(early.body).not.toContain('Send to 1 person');
    const forced = { ...early.send, send_key: crypto.randomUUID(), expected: '1' };
    expect((await admin.submit(page(party, '/send'), forced)).statusCode).toBe(409);

    await addGallery(party);
    await setPartyStatus(pool, party.id, 'draft');
    expect((await admin.submit(page(party, '/send'), forced)).statusCode).toBe(409);

    await setPartyStatus(pool, party.id, 'ended');
    const update = await preview(party, { kind: 'update', who: 'all' });
    expect(update.body).not.toContain('Send to 1 person');
    const forcedUpdate = { ...update.send, send_key: crypto.randomUUID(), expected: '1' };
    expect((await admin.submit(page(party, '/send'), forcedUpdate)).statusCode).toBe(409);
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(0);
  });

  test('the photos email can be written before the party, but not sent', async () => {
    const party = await newParty();
    await reply((await invite(party, 'Ana')).id, 'yes');
    await addGallery(party);
    const { bodyMd: body } = await findTemplate(pool, party.id, 'photos');
    const early = await preview(party, { kind: 'photos', who: 'yes', body });
    expect(early.body).toContain('their-personal-link/photos');
    expect(early.body).toContain('Guests can see the photos once the party has started');
    expect(early.body).not.toContain('Send to 1 person');
    const forced = { ...early.send, send_key: crypto.randomUUID(), expected: '1' };
    expect((await admin.submit(page(party, '/send'), forced)).statusCode).toBe(409);
  });

  test('photos are not mentioned where galleries are not set up', async () => {
    const without = site(true, null);
    const browser = new Browser(without, ORIGIN, SIGNED_IN);
    const party = await newParty();
    expect((await browser.get(page(party))).body).not.toContain('kind=photos');
    expect((await browser.get(page(party, '/new?kind=photos'))).statusCode).toBe(404);
    await without.close();
  });

  test('without a mail server, everything but sending works', async () => {
    const off = site(false);
    const browser = new Browser(off, ORIGIN, SIGNED_IN);
    const party = await newParty();
    await invite(party, 'Ana');
    expect((await browser.get('/admin/email')).body).toContain('secrets/smtp_password');
    await browser.get(page(party, '/new?kind=invite'));
    const shown = await browser.submit(page(party, '/preview'), draft);
    expect(shown.body).toContain('Email is not set up yet');
    const send = { ...draft, send_key: crypto.randomUUID(), expected: '1' };
    expect((await browser.submit(page(party, '/send'), send)).statusCode).toBe(409);
    expect((await browser.submit('/admin/email/test')).statusCode).toBe(409);
    await off.close();
  });

  test('an admin can send themselves a test', async () => {
    expect((await admin.get('/admin/email')).body).toContain('0 of at most 2');
    await admin.submit('/admin/email/test');
    await worker().runDue();
    expect(recipients()).toEqual([TEST_ADMIN.email]);
  });

  test('the home page shows emails that failed', async () => {
    const party = await newParty({ title: 'Boat trip' });
    const id = await queue(party, await invite(party, 'Ana'));
    await pool.query("UPDATE email_messages SET status = 'failed' WHERE id = ?", [id]);
    expect((await admin.get('/admin/')).body).toContain('1 email for Boat trip could not be sent');
  });
});

describe('sending links yourself', () => {
  const page = (party: Party, suffix = '') => `/admin/parties/${party.slug}/links${suffix}`;
  const statusOf = async (party: Party) => (await listInvites(pool, party.id))[0]?.status;

  test('shows each guest a filled-in message with their own link', async () => {
    const party = await newParty();
    const home = await invite(party, 'Ana', 'Ben');
    const held = await invite(party, 'Cyd');
    await holdInvite(pool, held.id);
    const { body } = await admin.get(page(party));
    expect(body).toMatch(/Hi Ana and Ben! You’re invited to Garden party on .*\nYour invitation:/);
    expect(body).toContain(`${await inviteUrl(party, home.id)}</textarea>`);
    expect(body).not.toContain('Cyd');
  });

  test('a marked guest leaves the list, is not emailed an invitation, and can be put back', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    await admin.get(page(party));
    const fields = { show: 'new', invite: '' };
    const marked = await admin.submit(page(party, `/${ana.id}/sent`), fields);
    expect(marked.headers.location).toBe(page(party, '?show=new'));
    expect(await statusOf(party)).toBe('sent');
    expect(auth.audit.at(-1)?.action).toBe('invite.link_sent');
    expect((await admin.get(page(party))).body).toContain('Nobody is on this list');
    expect((await admin.get(page(party, '?show=all'))).body).toContain('Mark as not sent');
    const email = { kind: 'invite', who: 'new', subject: 's', body: 'b' };
    const preview = await admin.submit(`/admin/parties/${party.slug}/email/preview`, email);
    expect(preview.body).toContain('Nobody would get this email');
    const tracking = (await admin.get(`/admin/parties/${party.slug}/tracking`)).body;
    expect(tracking).toContain('Link sent by you');

    await admin.submit(page(party, `/${ana.id}/not-sent`), fields);
    expect(await statusOf(party)).toBe('not_sent');
    expect((await admin.get(page(party))).body).toContain('Ana');
  });

  test('an emailed guest is not on the list, and stays sent when the mark is taken back', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    await queue(party, ana);
    await worker().runDue();
    expect((await admin.get(page(party))).body).toContain('Nobody is on this list');
    await admin.submit(page(party, `/${ana.id}/sent`), { show: 'all' });
    await admin.submit(page(party, `/${ana.id}/not-sent`), { show: 'all' });
    expect(await statusOf(party)).toBe('sent');
  });

  test('a new link has to be sent again', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    await admin.get(page(party));
    await admin.submit(page(party, `/${ana.id}/sent`), { show: 'new' });
    await replaceToken(pool, ana.id, links.create());
    expect(await statusOf(party)).toBe('not_sent');
    expect((await admin.get(page(party))).body).toContain(await inviteUrl(party, ana.id));
  });

  test('guests without a reply get reminder wording, which can be changed', async () => {
    const party = await newParty();
    const [ana] = [await invite(party, 'Ana'), await invite(party, 'Ben')];
    await reply(ana.id, 'yes');
    const waiting = (await admin.get(page(party, '?show=waiting'))).body;
    expect(waiting).toContain('Hi Ben! Can you make it');
    expect(waiting).not.toContain('Hi Ana');
    const wording = { show: 'waiting', kind: 'text_reminder', scope: 'party' };
    const wrong = await admin.submit(page(party, '/wording'), { ...wording, text: 'Hello' });
    expect(wrong.statusCode).toBe(422);
    await admin.submit(page(party, '/wording'), { ...wording, text: 'Psst {{invite_link}}' });
    expect((await admin.get(page(party, '?show=waiting'))).body).toContain(`Psst ${ORIGIN}/i/`);
  });

  test('a message can include the link to the photos', async () => {
    const party = await newParty(started);
    const ana = await invite(party, 'Ana');
    await saveTemplate(pool, party.id, 'text_invite', {
      subject: '',
      bodyMd: 'Hi! {{invite_link}}\nPhotos: {{photos_link}}',
    });
    expect((await admin.get(page(party))).body).not.toContain('Photos: http');
    await addGallery(party);
    expect((await admin.get(page(party))).body).toContain(
      `Photos: ${await inviteUrl(party, ana.id)}/photos`,
    );
  });

  test('another party’s invite, a held one and a draft party are refused', async () => {
    const [party, other] = [await newParty(), await newParty()];
    const ana = await invite(party, 'Ana');
    await admin.get(page(other));
    const wrong = await admin.submit(page(other, `/${ana.id}/sent`), { show: 'new' });
    expect(wrong.statusCode).toBe(404);
    expect((await admin.get(page(other, `?invite=${ana.id}`))).statusCode).toBe(404);
    await setPartyStatus(pool, party.id, 'draft');
    expect((await admin.get(page(party))).body).not.toContain(`${ORIGIN}/i/`);
    await holdInvite(pool, ana.id);
    const held = await admin.submit(page(party, `/${ana.id}/sent`), { show: 'new' });
    expect(held.statusCode).toBe(409);
  });

  test('a chat app’s preview does not count as the guest opening the link', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    const url = new URL(await inviteUrl(party, ana.id)).pathname;
    await app.inject({ url, headers: { 'user-agent': 'WhatsApp/2' } });
    expect(await statusOf(party)).toBe('not_sent');
    await app.inject({ url, headers: { 'user-agent': 'Mozilla/5.0 (iPhone) Safari/604.1' } });
    expect(await statusOf(party)).toBe('opened');
  });
});
