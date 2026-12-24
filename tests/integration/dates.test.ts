import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { insertContact } from '../../src/contacts/repository.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { datePages } from '../../src/dates/admin-pages.ts';
import { listDateOptions, listDateVotes } from '../../src/dates/repository.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { partyEmailPages } from '../../src/email/admin-pages.ts';
import { listEmails } from '../../src/email/messages.ts';
import { createOutbox } from '../../src/email/outbox.ts';
import { emailSender } from '../../src/email/sender.ts';
import { invitePages } from '../../src/invites/admin-pages.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import { linkPages } from '../../src/invites/link-pages.ts';
import { listInvites, type Invite } from '../../src/invites/repository.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { partyPages } from '../../src/parties/admin-pages.ts';
import { hasStarted, type Party } from '../../src/parties/party.ts';
import { duplicateParty, findParty, setAskMailingAddress } from '../../src/parties/repository.ts';
import { THEME_KEYS } from '../../src/themes/templates.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { Browser } from '../support/browser.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ORIGIN = 'https://party.example.com';
const secrets = createSecretBox(Buffer.alloc(32, 7));
const links = inviteLinks(new URL(ORIGIN), secrets);
const outbox = createOutbox({ secrets, enabled: true });
const auth = fakeAdminAuth();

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
        partyPages(pool, 'America/New_York'),
        datePages(pool),
        invitePages(pool, links),
        linkPages(pool, links, null),
        partyEmailPages({ pool, outbox, from: null, dailyLimit: 400, photos: null }),
      ],
    },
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
  return () => app.close();
});

const admin = (path: string) => app.inject({ url: `/admin/parties/${path}`, headers: SIGNED_IN });

function post(path: string, fields: Record<string, string> = {}, csrf = CSRF) {
  return app.inject({
    method: 'POST',
    url: `/admin/parties/${path}`,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
  });
}

async function reload(slug: string): Promise<Party> {
  const found = await findParty(pool, slug);
  if (!found) throw new Error(`no party ${slug}`);
  return found;
}

const form = {
  title: 'Garden party',
  // Never shown while guests vote.
  startsAt: '2099-12-31T19:00',
  timezone: 'America/New_York',
  rsvpDeadlineAt: '2099-07-01T12:00',
  allowRsvpEdits: 'on',
  offerMaybe: 'on',
  defaultPlusOnes: '0',
  plusOneNames: 'optional',
  guestListVisibility: 'hidden',
};

interface Poll {
  party: Party;
  /** Date ids, earliest first: July 15, then July 16. */
  dates: [number, number];
  invites: Invite[];
}

/** An active party with two suggested dates, and one invite for each name. */
async function poll({ start = true, names = ['Ana', 'Ben'] } = {}): Promise<Poll> {
  const created = await post('', form);
  const slug = String(created.headers.location).split('/').at(-1) ?? '';
  await post(`${slug}/status`, { status: 'active' });
  for (const startsAt of ['2099-07-16T19:00', '2099-07-15T19:00']) {
    expect((await post(`${slug}/dates`, { startsAt, endsAt: '' })).statusCode).toBe(303);
  }
  for (const name of names) {
    const id = await insertContact(pool, {
      first_name: name,
      last_name: null,
      display_name: null,
      email: `${name.toLowerCase()}-${slug}@example.com`,
      notes: null,
      dietary: null,
      accessibility: null,
    });
    await post(`${slug}/guests`, { contact_ids: String(id), mode: 'each' });
  }
  if (start) expect((await post(`${slug}/dates/start`)).statusCode).toBe(303);
  const party = await reload(slug);
  const [first, second] = await listDateOptions(pool, party.id);
  if (!first || !second) throw new Error('two dates expected');
  return { party, dates: [first.id, second.id], invites: await listInvites(pool, party.id) };
}

function pathOf(invite: Invite | undefined): string {
  if (!invite) throw new Error('no invite');
  return new URL(links.url(invite.sealedToken)).pathname;
}

async function vote(path: string, answers: Record<string, string>, browser = guest()) {
  await browser.get(`${path}/dates`);
  return browser.submit(`${path}/dates`, answers);
}
const guest = () => new Browser(app, ORIGIN);

describe('suggesting dates', () => {
  test('the vote starts only with two dates, and every step is audited', async () => {
    const created = await post('', form);
    const slug = String(created.headers.location).split('/').at(-1) ?? '';
    // The party's own date is offered as the first one.
    expect((await admin(`${slug}/dates`)).body).toContain('value="2099-12-31T19:00"');
    await post(`${slug}/dates`, { startsAt: '2099-07-15T19:00' });
    expect(auth.audit.at(-1)).toMatchObject({ action: 'party.date_add' });
    expect((await post(`${slug}/dates/start`)).statusCode).toBe(409);
    expect((await reload(slug)).dateVoteOpen).toBe(false);

    await post(`${slug}/dates`, { startsAt: '2099-07-16T19:00' });
    expect((await post(`${slug}/dates/start`)).headers.location).toContain('done=started');
    expect(auth.audit.at(-1)).toMatchObject({ action: 'party.date_vote_start' });
    expect((await reload(slug)).dateVoteOpen).toBe(true);
  });

  test('a mistake or a missing token adds nothing', async () => {
    const { party } = await poll({ start: false });
    const twice = await post(`${party.slug}/dates`, { startsAt: '2099-07-15T19:00', endsAt: '' });
    expect(twice.statusCode).toBe(422);
    expect(twice.body).toContain('already on the list');
    const forged = await post(`${party.slug}/dates`, { startsAt: '2099-07-17T19:00' }, 'wrong');
    expect(forged.statusCode).toBe(403);
    expect(await listDateOptions(pool, party.id)).toHaveLength(2);
  });

  test('there are at most ten dates, also when two admins add at once', async () => {
    const { party } = await poll({ start: false });
    const added = await Promise.all(
      Array.from({ length: 10 }, (_, day) =>
        post(`${party.slug}/dates`, { startsAt: `2099-08-${10 + day}T19:00` }),
      ),
    );
    expect(added.filter(({ statusCode }) => statusCode === 303)).toHaveLength(8);
    expect(await listDateOptions(pool, party.id)).toHaveLength(10);
  });

  test('a date of another party cannot be picked or removed', async () => {
    const [mine, other] = [await poll(), await poll()];
    for (const action of ['pick', 'remove']) {
      const response = await post(`${mine.party.slug}/dates/${other.dates[0]}/${action}`);
      expect(response.statusCode).toBe(404);
    }
    expect(await listDateOptions(pool, other.party.id)).toHaveLength(2);
  });

  test('a new time zone keeps the time of day of every date', async () => {
    const { party } = await poll();
    await post(party.slug, {
      ...form,
      timezone: 'Europe/Paris',
      updatedAt: party.updatedAt.toISOString(),
    });
    const [first] = await listDateOptions(pool, party.id);
    expect(first?.startsAt.toISOString()).toBe('2099-07-15T17:00:00.000Z');
  });
});

describe('while guests vote', () => {
  test('the made-up date is not shown anywhere, and nobody can reply yet', async () => {
    const { party, invites } = await poll();
    const path = pathOf(invites[0]);
    const pages = [
      (await app.inject(`${path}/party`)).body,
      (await app.inject(`${path}/rsvp`)).body,
      (await admin(`${party.slug}/preview`)).body,
      (await admin(party.slug)).body,
      (await admin(`${party.slug}/links?show=all`)).body,
    ];
    for (const body of pages) expect(body).not.toContain('December 31');
    // The deadline was chosen for the made-up date, so guests do not see it either.
    expect(pages[0]).not.toContain('July 1, 2099');
    expect(pages[0]).toContain('To be decided');
    expect(pages[0]).toContain(`href="${path}/dates"`);
    expect(pages[0]).not.toContain('calendar.ics');
    expect(pages[1]).toContain('You can reply once it is');

    expect((await app.inject(`${path}/calendar.ics`)).statusCode).toBe(404);
    expect((await admin(`${party.slug}/calendar.ics`)).statusCode).toBe(404);
    const browser = guest();
    await browser.get(`${path}/dates`);
    const reply = await browser.submit(`${path}/rsvp`, { response: 'yes' });
    expect(reply.statusCode).toBe(409);
    // Photos and thank-yous wait for the start, which is not known.
    expect(hasStarted({ startsAt: new Date(0), dateVoteOpen: true })).toBe(false);
  });

  test.each([...THEME_KEYS, null])(
    'the invitation opens without a date with theme %s',
    async (template) => {
      const { party, invites } = await poll();
      await pool.execute('UPDATE parties SET theme_template = ? WHERE id = ?', [
        template,
        party.id,
      ]);
      const { body, statusCode } = await guest().get(
        `${pathOf(invites[0])}/${template === null ? 'party' : 'invite'}`,
      );
      expect(statusCode).toBe(200);
      expect(body).not.toContain('December 31');
      if (template !== null) expect(body).toContain('Date to be decided');
    },
  );

  test('guests can still send their mailing address', async () => {
    const { party, invites } = await poll();
    await setAskMailingAddress(pool, party.id, true);
    const path = pathOf(invites[0]);
    expect((await app.inject(`${path}/party`)).body).toContain(`href="${path}/address"`);
  });

  test('every page of a guest has the look of the invitation', async () => {
    const { party, invites } = await poll();
    await setAskMailingAddress(pool, party.id, true);
    const path = pathOf(invites[0]);
    for (const page of ['party', 'dates', 'address', 'rsvp']) {
      const { body } = await app.inject(`${path}/${page}`);
      expect(body).toContain(`href="${path}/theme/theme.css`);
    }
  });

  test('a guest votes, changes it, and the admin sees who can come when', async () => {
    const { party, dates, invites } = await poll();
    const [first, second] = dates.map((id) => `date_${id}`) as [string, string];
    const path = pathOf(invites[0]);
    const browser = guest();

    const incomplete = await vote(path, { [first]: 'yes' }, browser);
    expect(incomplete.statusCode).toBe(422);
    expect(incomplete.body).toMatch(/value="yes" required checked/);
    expect(await listDateVotes(pool, party.id)).toEqual([]);

    const saved = await vote(path, { [first]: 'no', [second]: 'yes' }, browser);
    expect(saved.headers.location).toBe(`${path}/party?votes=saved`);
    expect((await browser.get(`${path}/party?votes=saved`)).body).toContain('votes are saved');
    await vote(path, { [first]: 'if_needed', [second]: 'yes' }, browser);
    await vote(pathOf(invites[1]), { [first]: 'no', [second]: 'if_needed' });

    const votes = await listDateVotes(pool, party.id);
    const forDate = (id: number) =>
      votes.filter(({ optionId }) => optionId === id).map(({ answer }) => answer);
    expect(dates.map(forDate)).toEqual([
      ['if_needed', 'no'],
      ['yes', 'if_needed'],
    ]);
    const page = (await admin(`${party.slug}/dates`)).body;
    expect(page).toContain('Still to vote: 0 of 2');
    expect(page.split('Suits the most guests')).toHaveLength(2);
    expect(page.indexOf('Suits the most guests')).toBeGreaterThan(page.indexOf('July 16, 2099'));
    // Guests never see how others voted.
    expect((await browser.get(`${path}/party`)).body).not.toContain('Ben');
  });

  test('a date that is added later is asked again', async () => {
    const { party, dates, invites } = await poll();
    const path = pathOf(invites[0]);
    await vote(path, { [`date_${dates[0]}`]: 'yes', [`date_${dates[1]}`]: 'no' });
    await post(`${party.slug}/dates`, { startsAt: '2099-07-17T19:00' });
    expect((await app.inject(`${path}/party`)).body).toContain('There is a new date to vote on');
    expect((await admin(`${party.slug}/dates`)).body).toContain('Still to vote: 2 of 2');
  });

  test('a vote needs the form token and an invite that still works', async () => {
    const { party, dates, invites } = await poll();
    const answers = { [`date_${dates[0]}`]: 'yes', [`date_${dates[1]}`]: 'yes' };
    const path = pathOf(invites[0]);
    const forged = await guest().submit(`${path}/dates`, answers);
    expect(forged.statusCode).toBe(403);

    await vote(path, answers);
    await post(`${party.slug}/guests/${invites[0]?.id ?? 0}/revoke`);
    expect((await app.inject(`${path}/dates`)).statusCode).toBe(404);
    // The vote of someone who is no longer invited does not count.
    expect((await admin(`${party.slug}/dates`)).body).not.toContain('Suits the most guests');
  });

  test('combining two invites keeps the vote of the one that stays', async () => {
    const { party, dates, invites } = await poll({ names: ['Ana', 'Ben', 'Cleo'] });
    const both = (answer: string) => ({
      [`date_${dates[0]}`]: answer,
      [`date_${dates[1]}`]: answer,
    });
    const [ana, ben, cleo] = invites;
    await vote(pathOf(ana), both('yes'));
    await vote(pathOf(ben), both('no'));
    const group = (ids: (number | undefined)[]) =>
      app.inject({
        method: 'POST',
        url: `/admin/parties/${party.slug}/guests/group`,
        headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams([
          ['_csrf', CSRF],
          ['household_name', ''],
          ...ids.map((id): [string, string] => ['invite_ids', String(id)]),
        ]).toString(),
      });
    expect((await group([ana?.id, ben?.id, cleo?.id])).statusCode).toBe(303);
    const votes = await listDateVotes(pool, party.id);
    expect(votes.map(({ inviteId, answer }) => [inviteId, answer])).toEqual([
      [ana?.id, 'yes'],
      [ana?.id, 'yes'],
    ]);
  });

  test('dates can be removed, but two always stay', async () => {
    const { party, dates } = await poll();
    expect((await post(`${party.slug}/dates/${dates[0]}/remove`)).statusCode).toBe(409);
    await post(`${party.slug}/dates`, { startsAt: '2099-07-17T19:00' });
    expect((await post(`${party.slug}/dates/${dates[0]}/remove`)).statusCode).toBe(303);
  });
});

describe('ending the vote', () => {
  test('picking a date gives it to the party, opens RSVPs and updates calendars', async () => {
    const { party, dates, invites } = await poll();
    const path = pathOf(invites[0]);
    const browser = guest();
    await browser.get(`${path}/dates`);
    const picked = await post(`${party.slug}/dates/${dates[0]}/pick`);
    expect(picked.headers.location).toContain('done=picked');
    expect(await reload(party.slug)).toMatchObject({
      dateVoteOpen: false,
      startsAt: new Date('2099-07-15T23:00:00Z'),
      icsSequence: party.icsSequence + 1,
    });
    expect((await admin(`${party.slug}/dates`)).body).toContain('This is the party’s date');

    // A page that was still open.
    const late = await browser.submit(`${path}/dates`, { [`date_${dates[0]}`]: 'yes' });
    expect(late.statusCode).toBe(409);
    expect((await browser.get(`${path}/dates`)).headers.location).toBe(`${path}/party`);
    const page = (await browser.get(`${path}/party`)).body;
    expect(page).toContain('Wednesday, July 15, 2099');
    expect(page).toContain('Reply now');
    expect((await app.inject(`${path}/calendar.ics`)).body).toContain('20990715T190000');
  });

  test('warns when the RSVP deadline does not fit the date', async () => {
    const { party, dates } = await poll();
    await post(party.slug, {
      ...form,
      rsvpDeadlineAt: '2099-12-01T12:00',
      updatedAt: party.updatedAt.toISOString(),
    });
    await post(`${party.slug}/dates/${dates[0]}/pick`);
    expect((await admin(`${party.slug}/dates`)).body).toContain('does not fit this date');
  });

  test('stopping keeps the old date and the votes', async () => {
    const { party, dates, invites } = await poll();
    await vote(pathOf(invites[0]), { [`date_${dates[0]}`]: 'yes', [`date_${dates[1]}`]: 'no' });
    await post(`${party.slug}/dates/stop`);
    expect(await reload(party.slug)).toMatchObject({
      dateVoteOpen: false,
      startsAt: party.startsAt,
    });
    expect(await listDateVotes(pool, party.id)).toHaveLength(2);
    expect((await app.inject(`${pathOf(invites[0])}/party`)).body).toContain('December 31, 2099');
  });

  test('a copy of a party starts without a poll', async () => {
    const { party } = await poll();
    const copy = await reload(await duplicateParty(pool, party, TEST_ADMIN.id));
    expect(copy.dateVoteOpen).toBe(false);
    expect(await listDateOptions(pool, copy.id)).toEqual([]);
  });

  test('an archived party shows its poll but cannot change it', async () => {
    const { party, dates } = await poll();
    await post(`${party.slug}/status`, { status: 'ended' });
    await post(`${party.slug}/archive`);
    expect((await admin(`${party.slug}/dates`)).body).not.toContain('Pick this date');
    expect((await post(`${party.slug}/dates/${dates[0]}/pick`)).statusCode).toBe(409);
  });
});

describe('messages', () => {
  const sent: { to: string; subject: string; text: string }[] = [];
  const sender = () =>
    emailSender({
      pool,
      mailer: {
        send: (email) => {
          sent.push(email);
          return Promise.resolve();
        },
        close: () => undefined,
      },
      links,
      photos: null,
      secrets,
      dailyLimit: 400,
      baseUrl: new URL(ORIGIN),
      secretKey: Buffer.alloc(32, 1),
      logger: app.log,
      spacingMs: 0,
    });

  async function send(party: Party, kind: string, who: string, expected: number) {
    return post(`${party.slug}/email/send`, {
      kind,
      who,
      subject: '{{party_title}}',
      body: 'Vote: {{invite_link}}\n\nIt is on {{party_date}}.\n\nReply by {{rsvp_deadline}}.',
      send_key: crypto.randomUUID(),
      expected: String(expected),
    });
  }

  async function deliverAll(party: Party) {
    sent.length = 0;
    for (const { id, status } of await listEmails(pool, { partyId: party.id })) {
      if (status !== 'queued') continue;
      for (const handler of Object.values(sender().guestJobs)) {
        await handler({ messageId: id }, { isLastAttempt: true });
      }
    }
  }

  test('guests who have not voted can be asked, without a made-up date', async () => {
    const { party, dates, invites } = await poll();
    await vote(pathOf(invites[0]), { [`date_${dates[0]}`]: 'yes', [`date_${dates[1]}`]: 'no' });
    const overview = (await admin(`${party.slug}/email`)).body;
    expect(overview).toContain('kind=date_poll');
    expect(overview).not.toContain('kind=invite"');
    expect((await send(party, 'invite', 'all', 2)).statusCode).toBe(409);

    expect((await send(party, 'date_poll', 'not_voted', 1)).statusCode).toBe(303);
    await deliverAll(party);
    expect(sent.map(({ to }) => to)).toEqual([`ben-${party.slug}@example.com`]);
    expect(sent[0]?.text).toContain('Vote:');
    expect(sent[0]?.text).not.toContain('It is on');
    expect(sent[0]?.text).not.toContain('Reply by');
    const [, ben] = await listInvites(pool, party.id);
    expect(ben?.status).toBe('sent');
  });

  test('messages for the vote and for the party cancel when they no longer apply', async () => {
    const { party, dates } = await poll({ start: false });
    expect((await send(party, 'date_poll', 'all', 2)).statusCode).toBe(409);
    await send(party, 'invite', 'all', 2);
    await post(`${party.slug}/dates/start`);
    await deliverAll(party);
    await send(party, 'date_poll', 'all', 2);
    await post(`${party.slug}/dates/${dates[0]}/pick`);
    await deliverAll(party);
    expect(sent).toEqual([]);
    const emails = await listEmails(pool, { partyId: party.id });
    expect(emails.map(({ status }) => status)).toEqual(Array(4).fill('cancelled'));
    // So the invitation can still be sent to everyone once there is a date.
    expect((await send(party, 'invite', 'new', 2)).statusCode).toBe(303);
  });

  test('the message to copy asks for a vote, and lists who has not voted', async () => {
    const { party, dates, invites } = await poll();
    await vote(pathOf(invites[0]), { [`date_${dates[0]}`]: 'yes', [`date_${dates[1]}`]: 'no' });
    const page = (await admin(`${party.slug}/links?show=waiting`)).body;
    expect(page).toContain('No vote yet (1)');
    expect(page).toContain('Which dates work for you?');
    expect(page).toContain('Hi Ben!');
    expect(page).not.toContain('Hi Ana!');
    const saved = await post(`${party.slug}/links/wording`, {
      kind: 'text_date_poll',
      scope: 'party',
      show: 'waiting',
      text: 'Pick one: {{invite_link}}',
    });
    expect(saved.statusCode).toBe(303);
    expect((await admin(`${party.slug}/links?show=waiting`)).body).toContain('Pick one: https');
  });
});
