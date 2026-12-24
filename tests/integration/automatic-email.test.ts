import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin, setDisabled } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { inTransaction } from '../../src/db/transaction.ts';
import { partyEmailPages } from '../../src/email/admin-pages.ts';
import { automaticEmailPages } from '../../src/email/automatic-pages.ts';
import { smtpMailer, type Mailer } from '../../src/email/mailer.ts';
import { listEmails } from '../../src/email/messages.ts';
import { createOutbox } from '../../src/email/outbox.ts';
import { findReminders, saveReminders, sendReminders } from '../../src/email/reminders.ts';
import { saveAlert, sendReplyAlerts, type AlertMode } from '../../src/email/reply-alerts.ts';
import { listScheduled } from '../../src/email/scheduled.ts';
import { sendScheduled } from '../../src/email/scheduled-sending.ts';
import { emailSender } from '../../src/email/sender.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import {
  insertInvite,
  listInvites,
  markLinkSent,
  mergeInvites,
} from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { createJobRunner } from '../../src/jobs/runner.ts';
import type { Party, PartyDetails, PartyStatus } from '../../src/parties/party.ts';
import {
  createParty,
  duplicateParty,
  findParty,
  setDateVoteOpen,
  setPartyArchived,
  setPartyStatus,
} from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { Browser } from '../support/browser.ts';
import { fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { startMailCatcher, type MailCatcher } from '../support/mail-catcher.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const secrets = createSecretBox(Buffer.alloc(32, 7));
const links = inviteLinks(new URL(ORIGIN), secrets);
const outbox = createOutbox({ secrets, enabled: true });
const auth = fakeAdminAuth();
const logger = pino({ level: 'silent' });
const PARTNER = { id: 2, email: 'partner@example.com', displayName: 'Partner' };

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
  await createAdmin(connection, { ...PARTNER, passwordHash: null });
  await connection.end();
  pool = createPool(database.config);
  const options = { pool, outbox, from: null, dailyLimit: 100, photos: null };
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: { auth, pages: [partyEmailPages(options), automaticEmailPages(options)] },
    inviteGuestPages: inviteGuestPages({
      pool,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      trustedProxies: [],
      outbox,
      photos: null,
      uploadDir: '/nonexistent',
    }),
  });
  admin = new Browser(app, ORIGIN, SIGNED_IN);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  for (const table of ['jobs', 'email_messages', 'reply_alerts', 'scheduled_emails']) {
    await pool.query('DELETE FROM ??', [table]);
  }
  await pool.query('DELETE FROM party_reminders');
  auth.audit.length = 0;
  catcher = await startMailCatcher();
  mailer = smtpMailer(catcher.config, { encrypted: false });
});

afterEach(async () => {
  mailer.close();
  await catcher.close();
});

/** Sends what is queued and returns the emails caught so far. */
async function deliver() {
  const sender = emailSender({
    pool,
    mailer,
    links,
    photos: null,
    secrets,
    baseUrl: new URL(ORIGIN),
    secretKey: Buffer.alloc(32, 1),
    dailyLimit: 1000,
    logger,
    spacingMs: 0,
  });
  const handlers = { ...sender.guestJobs, ...sender.adminJobs };
  await createJobRunner({ pool, handlers, logger }).runDue();
  return catcher.emails;
}

const details: PartyDetails = {
  title: 'Garden party',
  descriptionMd: null,
  // 7 PM on July 15 in New York. Replies are due at noon on July 1.
  startsAt: new Date('2099-07-15T23:00:00Z'),
  rsvpDeadlineAt: new Date('2099-07-01T16:00:00Z'),
  endsAt: null,
  timezone: 'America/New_York',
  venueName: 'Our garden',
  address: '1 Main St',
  mapUrlOverride: null,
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

async function newParty(
  changes: Partial<PartyDetails> = {},
  status: PartyStatus = 'active',
): Promise<Party> {
  const slug = await createParty(pool, { ...details, ...changes }, TEST_ADMIN.id);
  const created = await findParty(pool, slug);
  await setPartyStatus(pool, created?.id ?? 0, status);
  const party = await findParty(pool, slug);
  if (!party) throw new Error('no party');
  return party;
}

let contacts = 0;
interface Invited {
  id: number;
  contactIds: number[];
}
async function invite(party: Party, ...firstNames: string[]): Promise<Invited> {
  const contactIds: number[] = [];
  for (const first_name of firstNames) {
    contacts += 1;
    contactIds.push(
      await insertContact(pool, {
        first_name,
        last_name: 'Guest',
        display_name: null,
        email: `${first_name.toLowerCase()}${contacts}@example.com`,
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

/** An invite whose link went out long ago. */
async function invited(party: Party, ...firstNames: string[]): Promise<Invited> {
  const result = await invite(party, ...firstNames);
  await markLinkSent(pool, result.id);
  return result;
}

const inviteUrl = async (party: Party, id: number) => {
  const found = (await listInvites(pool, party.id)).find((entry) => entry.id === id);
  return links.url(found?.sealedToken ?? Buffer.alloc(0));
};

/** Replies through the real page. `coming` says which of the members come. */
async function reply(
  party: Party,
  { id, contactIds }: Invited,
  response: 'yes' | 'no' | 'maybe',
  { coming = contactIds, message = '' }: { coming?: number[]; message?: string } = {},
) {
  const guest = new Browser(app, ORIGIN);
  const url = new URL(await inviteUrl(party, id)).pathname;
  await guest.get(url);
  const { body } = await guest.get(`${url}/rsvp`);
  const value = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(body)?.[1];
  const result = await guest.submit(`${url}/rsvp`, {
    version: value('version') ?? '',
    form: value('form') ?? '',
    response,
    message,
    ...Object.fromEntries(
      contactIds.flatMap((contactId, index) =>
        coming.includes(contactId) ? [[`coming_m${index + 1}`, 'on']] : [],
      ),
    ),
  });
  expect(result.statusCode).toBe(303);
}

const sentTo = async (party: Party, kind: 'reminder' | 'coming') =>
  (await listEmails(pool, { partyId: party.id, kind })).map(({ contactId }) => contactId).reverse();

describe('automatic reminders', () => {
  const remind = (now: string) => sendReminders({ pool, outbox, logger }, new Date(now));

  test('go once to guests who were invited and have not replied, while there is time', async () => {
    const party = await newParty();
    await saveReminders(pool, party.id, { replyDays: 3, comingDays: null });
    const ana = await invited(party, 'Ana');
    const ben = await invited(party, 'Ben');
    await reply(party, ben, 'no');
    await invite(party, 'Never told');

    await remind('2099-06-28T13:59:00Z');
    expect(await sentTo(party, 'reminder')).toEqual([]);
    await remind('2099-06-28T14:00:00Z');
    await remind('2099-06-28T14:01:00Z');
    expect(await sentTo(party, 'reminder')).toEqual(ana.contactIds);
    const reminder = (await deliver()).find(({ subject }) =>
      subject?.startsWith('Can you make it'),
    );
    expect(reminder?.text).toContain('Please let us know by');
    // Neither the next day, nor for somebody added at night, until the morning.
    const cyd = await invited(party, 'Cyd');
    await remind('2099-06-30T03:00:00Z');
    expect(await sentTo(party, 'reminder')).toEqual(ana.contactIds);
    await remind('2099-06-30T14:00:00Z');
    expect(await sentTo(party, 'reminder')).toEqual([...ana.contactIds, ...cyd.contactIds]);
    await invited(party, 'Dan');
    await remind('2099-07-01T16:00:00Z');
    expect(await sentTo(party, 'reminder')).toHaveLength(2);
  });

  test('wait while guests vote on the date', async () => {
    const party = await newParty();
    await saveReminders(pool, party.id, { replyDays: 3, comingDays: 2 });
    const ana = await invited(party, 'Ana');
    const ben = await invited(party, 'Ben');
    await reply(party, ben, 'yes');
    await setDateVoteOpen(pool, party.id, true);
    await remind('2099-06-28T14:00:00Z');
    await remind('2099-07-14T14:00:00Z');
    expect(await sentTo(party, 'reminder')).toEqual([]);
    expect(await sentTo(party, 'coming')).toEqual([]);
    const settings = await admin.get(`/admin/parties/${party.slug}/email/automatic`);
    expect(settings.body).toContain('no reminders are sent until you pick one');

    await setDateVoteOpen(pool, party.id, false);
    await remind('2099-06-28T14:00:00Z');
    await remind('2099-07-13T14:00:00Z');
    expect(await sentTo(party, 'reminder')).toEqual(ana.contactIds);
    expect(await sentTo(party, 'coming')).toEqual(ben.contactIds);
    // Queued before the vote was opened again.
    await setDateVoteOpen(pool, party.id, true);
    await deliver();
    const emails = await listEmails(pool, { partyId: party.id });
    const reminders = emails.filter(({ kind }) => kind !== 'confirmation');
    expect(reminders.map(({ status }) => status)).toEqual(['cancelled', 'cancelled']);
  });

  test('run at the same time still remind once', async () => {
    const party = await newParty();
    await saveReminders(pool, party.id, { replyDays: 3, comingDays: null });
    await invited(party, 'Ana');
    await Promise.all([1, 2, 3].map(() => remind('2099-06-28T14:00:00Z')));
    expect(await sentTo(party, 'reminder')).toHaveLength(1);
  });

  test('leave people alone for two days after they were written to', async () => {
    const now = Date.now();
    // Due since yesterday, whatever time it is now.
    const party = await newParty({
      timezone: 'UTC',
      startsAt: new Date(now + 20 * 24 * HOUR),
      rsvpDeadlineAt: new Date(now + 6 * 24 * HOUR),
    });
    await saveReminders(pool, party.id, { replyDays: 7, comingDays: null });
    const ana = await invited(party, 'Ana');
    const noon = (days: number) =>
      `${new Date(now + days * 24 * HOUR).toISOString().slice(0, 10)}T12:00:00Z`;
    await remind(noon(1));
    expect(await sentTo(party, 'reminder')).toEqual([]);
    await remind(noon(3));
    expect(await sentTo(party, 'reminder')).toEqual(ana.contactIds);
  });

  test('before the party go only to those coming, and again when the date moves', async () => {
    const party = await newParty();
    await saveReminders(pool, party.id, { replyDays: null, comingDays: 2 });
    const [home, maybe] = [await invited(party, 'Ana', 'Ben'), await invited(party, 'Cyd')];
    await invited(party, 'Dan');
    await reply(party, home, 'yes', { coming: home.contactIds.slice(0, 1) });
    await reply(party, maybe, 'maybe');
    await remind('2099-07-13T14:00:00Z');
    expect(await sentTo(party, 'coming')).toEqual(home.contactIds.slice(0, 1));
    const emails = await deliver();
    const reminder = emails.find(({ subject }) => subject === 'Garden party is coming up');
    expect(reminder?.text).toContain('The address is 1 Main St.');
    expect(emails.filter(({ subject }) => subject === 'Garden party is coming up')).toHaveLength(1);

    await pool.query("UPDATE parties SET starts_at = '2099-08-15 23:00:00' WHERE id = ?", [
      party.id,
    ]);
    await remind('2099-07-14T14:00:00Z');
    expect(await sentTo(party, 'coming')).toHaveLength(1);
    await remind('2099-08-13T14:00:00Z');
    expect(await sentTo(party, 'coming')).toHaveLength(2);
  });

  test('are dropped when the guest changes their mind before it is sent', async () => {
    const party = await newParty();
    await saveReminders(pool, party.id, { replyDays: null, comingDays: 2 });
    const ana = await invited(party, 'Ana');
    await reply(party, ana, 'yes');
    await remind('2099-07-13T14:00:00Z');
    await reply(party, ana, 'no');
    await deliver();
    expect(await listEmails(pool, { partyId: party.id, kind: 'coming' })).toMatchObject([
      { status: 'cancelled', lastError: 'They are not coming any more.', isAutomatic: true },
    ]);
  });

  test.each(['draft', 'ended', 'archived'] as const)(
    'do not go out for a %s party',
    async (state) => {
      const party = await newParty({}, state === 'draft' ? 'draft' : 'active');
      await saveReminders(pool, party.id, { replyDays: 3, comingDays: null });
      await invited(party, 'Ana');
      if (state !== 'draft') await setPartyStatus(pool, party.id, 'ended');
      if (state === 'archived') await setPartyArchived(pool, party.id, true);
      await remind('2099-06-28T14:00:00Z');
      expect(await sentTo(party, 'reminder')).toEqual([]);
    },
  );
});

describe('reply alerts', () => {
  const alert = (now: Date) =>
    sendReplyAlerts({ pool, outbox, baseUrl: new URL(ORIGIN), logger }, now);
  const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
  const setAlert = (party: Party, mode: AlertMode | null, adminId = TEST_ADMIN.id) =>
    inTransaction(pool, (connection) => saveAlert(connection, party.id, adminId, mode));
  const toAdmin = async (address = TEST_ADMIN.email) =>
    (await deliver()).filter(({ to }) => !Array.isArray(to) && to?.text === address);

  test('tell only the admins who want them, once, about replies from then on', async () => {
    const party = await newParty();
    const [old, home] = [await invited(party, 'Old'), await invited(party, 'Ana', 'Ben')];
    await reply(party, old, 'yes');
    await setAlert(party, 'each');
    await alert(later(11));
    expect(await toAdmin()).toHaveLength(0);

    await reply(party, home, 'yes', { message: 'Can we bring *cake*?' });
    await Promise.all([alert(later(11)), alert(later(11))]);
    await alert(later(30));
    const [email, ...more] = await toAdmin();
    expect(more).toHaveLength(0);
    expect(await toAdmin(PARTNER.email)).toHaveLength(0);
    expect(email?.subject).toBe('Ana Guest and Ben Guest replied Yes, 2 people: Garden party');
    expect(email?.text).toContain('Can we bring *cake*?');
    expect(email?.text).toContain('So far 3 people are coming, and every invite has a reply.');
  });

  test('collect replies for ten minutes and report only the latest version of each', async () => {
    const party = await newParty();
    const [ana, ben] = [await invited(party, 'Ana'), await invited(party, 'Ben')];
    await setAlert(party, 'each');
    await reply(party, ana, 'maybe');
    await alert(later(11));
    await reply(party, ana, 'no');
    await reply(party, ana, 'yes');
    await reply(party, ben, 'no');
    await alert(later(20));
    expect(await toAdmin()).toHaveLength(1);
    await alert(later(22));
    const emails = await toAdmin();
    expect(emails).toHaveLength(2);
    expect(emails[1]?.subject).toBe('2 replies for Garden party');
    expect(emails[1]?.text).toContain(
      'Ana Guest: Yes, 1 person\nBefore, they said Maybe, 1 person.',
    );
  });

  test('a daily summary comes at 8 the next morning, only with news', async () => {
    const party = await newParty({ timezone: 'UTC' });
    const ana = await invited(party, 'Ana');
    await setAlert(party, 'daily');
    const eight = new Date(`${new Date().toISOString().slice(0, 10)}T08:00:00Z`);
    if (eight <= new Date()) eight.setUTCDate(eight.getUTCDate() + 1);
    const on = (day: number, minutes = 0) =>
      new Date(eight.getTime() + day * 24 * HOUR + minutes * MINUTE);

    await alert(on(0));
    await reply(party, ana, 'yes');
    // The morning without news has passed, so this waits for the next one.
    await alert(on(0, 60));
    expect(await toAdmin()).toHaveLength(0);
    await alert(on(1, -1));
    expect(await toAdmin()).toHaveLength(0);
    await alert(on(1));
    await alert(on(1, 1));
    await alert(on(2));
    expect(await toAdmin()).toHaveLength(1);
  });

  test('stop when they are turned off, or the admin is disabled', async () => {
    const party = await newParty();
    const ana = await invited(party, 'Ana');
    await setAlert(party, 'each');
    await setAlert(party, 'each', PARTNER.id);
    await inTransaction(pool, (connection) => setDisabled(connection, PARTNER.id, true));
    await setAlert(party, null);
    await reply(party, ana, 'yes');
    await alert(later(11));
    await inTransaction(pool, (connection) => setDisabled(connection, PARTNER.id, false));
    expect(await toAdmin()).toHaveLength(0);
    expect(await toAdmin(PARTNER.email)).toHaveLength(0);
  });
});

describe('the page for reminders and alerts', () => {
  const path = (party: Party) => `/admin/parties/${party.slug}/email/automatic`;

  test('saves what is chosen, shows when it starts, and is copied with a party', async () => {
    const party = await newParty();
    await invited(party, 'Ana');
    await admin.get(path(party));
    const response = await admin.submit(path(party), {
      reply_days: '3',
      coming_days: '2',
      alerts_1: 'each',
      alerts_2: 'daily',
    });
    expect(response.headers.location).toBe(`${path(party)}?done=automatic`);
    const { body } = await admin.get(path(party));
    expect(body).toContain('Starts Sunday, June 28, 2099 at 10:00 AM EDT');
    expect(body).toMatch(/<option value="daily" selected>/);
    expect(auth.audit.at(-1)).toMatchObject({
      action: 'email.automatic',
      details: { replyDays: 3, comingDays: 2, alerts: { 1: 'each', 2: 'daily' } },
    });
    const overview = (await admin.get(`/admin/parties/${party.slug}/email`)).body;
    expect(overview).toContain('Reminder before the party: from Monday, July 13, 2099');

    const copy = await findParty(pool, await duplicateParty(pool, party, TEST_ADMIN.id));
    expect(await findReminders(pool, copy?.id ?? 0)).toEqual({ replyDays: 3, comingDays: 2 });
  });

  test('says when there is no deadline to remind about, and refuses made-up values', async () => {
    const party = await newParty({ rsvpDeadlineAt: null });
    expect((await admin.get(path(party))).body).toContain('This party has no date for replies');
    const bad = [
      { reply_days: '99', coming_days: '' },
      { reply_days: '', coming_days: '', alerts_1: 'hourly' },
    ];
    for (const fields of bad) {
      expect((await admin.submit(path(party), fields)).statusCode).toBe(400);
    }
    expect(await findReminders(pool, party.id)).toEqual({ replyDays: null, comingDays: null });
  });
});

describe('scheduled emails', () => {
  const page = (party: Party, suffix = '') => `/admin/parties/${party.slug}/email${suffix}`;
  const send = (now: string) =>
    sendScheduled(
      { pool, outbox, recordAudit: auth.recordAudit, baseUrl: new URL(ORIGIN), logger },
      new Date(now),
    );
  const draft = {
    kind: 'invite',
    who: 'new',
    invite: '',
    subject: 'Come, {{guest_first_name}}',
    body: '[Open]({{invite_link}})',
    scheduled: '',
    send_at: '2099-06-01T09:00',
  };
  const TIME = '2099-06-01T13:00:00Z';
  const hidden = (html: string, name: string) =>
    new RegExp(`type="hidden" name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';

  async function schedule(party: Party, changes: Partial<typeof draft> = {}) {
    const fields = { ...draft, ...changes };
    await admin.get(page(party, '/new?kind=invite'));
    const { body } = await admin.submit(page(party, '/preview'), fields);
    const submit = () =>
      admin.submit(page(party, '/schedule'), { ...fields, send_key: hidden(body, 'send_key') });
    return { response: await submit(), again: submit };
  }
  const waiting = async (party: Party) => (await listScheduled(pool, party.id))[0];

  test('go out once at their time, to whoever is in the group by then', async () => {
    const party = await newParty({}, 'draft');
    const ana = await invited(party, 'Ana');
    const { response, again } = await schedule(party);
    expect(response.headers.location).toBe(page(party, '?done=scheduled'));
    await again();
    expect(await listScheduled(pool, party.id)).toHaveLength(1);
    const ben = await invite(party, 'Ben');
    await setPartyStatus(pool, party.id, 'active');
    expect((await admin.get(page(party))).body).toContain('Monday, June 1, 2099 at 9:00 AM EDT');

    await send('2099-06-01T12:59:59Z');
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(0);
    await Promise.all([send(TIME), send(TIME)]);
    await send(TIME);
    // Ana's link was sent by hand, so she is not in this group.
    expect(ana.id).not.toBe(ben.id);
    expect((await deliver()).map(({ subject }) => subject)).toEqual(['Come, Ben']);
    expect(await listScheduled(pool, party.id)).toHaveLength(0);
    expect(auth.audit.map(({ action }) => action)).toEqual(['email.schedule', 'email.send']);
  });

  test.each([
    ['', 'Choose a date and time that exists'],
    ['2099-02-30T10:00', 'Choose a date and time that exists'],
    ['2020-01-01T10:00', 'still to come'],
    ['2099-07-15T19:00', 'before the party starts'],
  ])('cannot be planned for %j', async (send_at, message) => {
    const party = await newParty();
    await invite(party, 'Ana');
    const { response } = await schedule(party, { send_at });
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain(message);
    expect(await waiting(party)).toBeUndefined();
  });

  test('about the date wait for one, and about the vote need a vote', async () => {
    const party = await newParty();
    await invite(party, 'Ana');
    await schedule(party);
    // The page does not offer these, so they are sent as if it was still open from before.
    const refused = async (kind: string) => {
      const send_key = '00000000-0000-4000-8000-000000000001';
      const fields = { ...draft, kind, who: 'all', send_key };
      const { statusCode } = await admin.submit(page(party, '/schedule'), fields);
      return statusCode === 409;
    };
    expect(await refused('date_poll')).toBe(true);
    // Photos open only once the party has started.
    expect(await refused('photos')).toBe(true);
    await setDateVoteOpen(pool, party.id, true);
    expect(await refused('invite')).toBe(true);
    await send(TIME);
    expect((await listScheduled(pool, party.id))[0]).toMatchObject({
      status: 'failed',
      problem: 'Guests were still voting on the date.',
    });

    // The made-up date of the party does not limit when guests can be asked to vote.
    const { response } = await schedule(party, {
      kind: 'date_poll',
      who: 'all',
      send_at: '2099-08-01T09:00',
    });
    expect(response.statusCode).toBe(303);
    await send('2099-08-01T13:00:00Z');
    const kinds = (await listEmails(pool, { partyId: party.id })).map(({ kind }) => kind);
    expect(kinds).toEqual(['date_poll']);
  });

  test('are dropped when the party has started, because its date moved', async () => {
    const party = await newParty();
    await invite(party, 'Ana');
    await schedule(party);
    await pool.execute("UPDATE parties SET starts_at = '2099-05-31' WHERE id = ?", [party.id]);
    await send(TIME);
    expect((await listScheduled(pool, party.id))[0]).toMatchObject({
      status: 'failed',
      problem: 'The party had already started.',
    });
  });

  test('to one invite follow it when it is combined with another', async () => {
    const party = await newParty();
    const ana = await invite(party, 'Ana');
    const ben = await invite(party, 'Ben');
    await schedule(party, { kind: 'custom', who: 'one', invite: String(ben.id) });
    await inTransaction(pool, (connection) =>
      mergeInvites(connection, { id: ana.id, householdName: null }, [ben.id]),
    );
    expect((await waiting(party))?.audience).toEqual({ who: 'one', inviteId: ana.id });
    await send(TIME);
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(2);
  });

  test('can be changed, sent now instead, or stopped', async () => {
    const party = await newParty();
    await invite(party, 'Ana');
    await schedule(party);
    const id = String((await waiting(party))?.id);
    const shown = (await admin.get(page(party, `/scheduled/${id}`))).body;
    expect(shown).toContain('value="2099-06-01T09:00"');
    expect(shown).toContain('Come, Ana');

    await schedule(party, { scheduled: id, subject: 'Changed', send_at: '2099-06-02T09:00' });
    expect(await listScheduled(pool, party.id)).toMatchObject([
      { template: { subject: 'Changed' }, sendAt: new Date('2099-06-02T13:00:00Z') },
    ]);
    await send(TIME);
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(0);

    const { body } = await admin.submit(page(party, '/preview'), { ...draft, scheduled: id });
    const now = { send_key: hidden(body, 'send_key'), expected: hidden(body, 'expected') };
    await admin.submit(page(party, '/send'), { ...draft, scheduled: id, ...now });
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(1);
    expect(await waiting(party)).toBeUndefined();
    // Somebody else still has the page open.
    expect((await schedule(party, { scheduled: id })).response.statusCode).toBe(409);

    await schedule(party, { kind: 'custom', who: 'all' });
    const other = String((await waiting(party))?.id);
    await admin.submit(page(party, `/scheduled/${other}/stop`));
    expect((await admin.submit(page(party, `/scheduled/${other}/stop`))).statusCode).toBe(409);
    await send(TIME);
    expect(await listEmails(pool, { partyId: party.id })).toHaveLength(1);
  });

  test('are only reached through their own party', async () => {
    const [party, other] = [await newParty(), await newParty()];
    await invite(party, 'Ana');
    await schedule(party);
    const id = String((await waiting(party))?.id);
    expect((await admin.get(page(other, `/scheduled/${id}`))).statusCode).toBe(404);
    expect((await admin.submit(page(other, `/scheduled/${id}/stop`))).statusCode).toBe(409);
    expect((await waiting(party))?.status).toBe('waiting');
  });

  test.each([
    ['the party is still a draft', TIME, 'The party was not on at that time.'],
    ['the app was off for a day', '2099-06-02T13:01:00Z', 'The app was not running'],
  ])('tell the admin when %s', async (reason, now, problem) => {
    const party = await newParty({}, reason.includes('draft') ? 'draft' : 'active');
    await invite(party, 'Ana');
    await schedule(party);
    await send(now);
    await send(now);
    const emails = await deliver();
    expect(emails.map(({ subject }) => subject)).toEqual(['Not sent: Invitation for Garden party']);
    expect(emails[0]?.text).toContain(problem);
    expect((await admin.get(page(party))).body).toContain(problem);
  });

  test('that reach nobody say so', async () => {
    const party = await newParty();
    await schedule(party, { kind: 'custom', who: 'yes' });
    await send(TIME);
    expect((await admin.get(page(party))).body).toContain('Nobody was left to send it to.');
    const [rows] = await pool.query<RowDataPacket[]>('SELECT status FROM scheduled_emails');
    expect(rows).toEqual([{ status: 'sent' }]);
  });
});
