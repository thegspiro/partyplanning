import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { inTransaction } from '../../src/db/transaction.ts';
import {
  listExtraDetails,
  saveExtraDetails,
  type ExtraDetail,
} from '../../src/parties/extra-details.ts';
import type { Party, PartyDetails } from '../../src/parties/party.ts';
import {
  addNote,
  createParty,
  deleteNote,
  duplicateParty,
  findParty,
  listNotes,
  listParties,
  listUpcomingParties,
  setPartyArchived,
  setPartyStatus,
  updateNote,
  updateParty,
} from '../../src/parties/repository.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

const ADMIN = 1;
const details: PartyDetails = {
  title: 'Summer party',
  descriptionMd: 'Bring *snacks* 🎉',
  startsAt: new Date('2027-07-15T23:00:00Z'),
  endsAt: new Date('2027-07-16T02:00:00Z'),
  timezone: 'America/New_York',
  venueName: 'Our garden',
  address: '1 Main St',
  mapUrlOverride: null,
  rsvpDeadlineAt: new Date('2027-07-01T16:00:00Z'),
  rsvpLocked: true,
  addressAfterYes: true,
  offerMaybe: false,
  yesLabel: 'Joyfully accept',
  maybeLabel: null,
  noLabel: 'Sadly decline',
  allowRsvpEdits: false,
  maxHeadcount: 40,
  defaultPlusOnes: 2,
  plusOneNames: 'required',
  guestListVisibility: 'count_only',
};

let database: TestDatabase;
let pool: Pool;

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  await connection.end();
  pool = createPool(database.config);
});

afterAll(async () => {
  await pool.end();
  await database.drop();
});

async function get(slug: string): Promise<Party> {
  const party = await findParty(pool, slug);
  if (!party) throw new Error(`no party ${slug}`);
  return party;
}

async function create(changes: Partial<PartyDetails> = {}): Promise<Party> {
  return get(await createParty(pool, { ...details, ...changes }, ADMIN));
}

describe('parties', () => {
  test('a new party is a draft and keeps everything that was entered', async () => {
    const party = await create({ title: 'Everything' });
    expect(party).toMatchObject({ ...details, title: 'Everything' });
    expect(party).toMatchObject({
      slug: 'everything',
      status: 'draft',
      icsSequence: 0,
      archivedAt: null,
    });
  });

  test('parties with the same title get different slugs, even when made at once', async () => {
    const slugs = await Promise.all(
      [1, 2, 3].map(() => createParty(pool, { ...details, title: 'Twins' }, ADMIN)),
    );
    expect(slugs.sort()).toEqual(['twins', 'twins-2', 'twins-3']);
  });

  test('upcoming parties are the next first, without what is over, ended or archived', async () => {
    const now = new Date('2050-06-15T12:00:00Z');
    const at = (startsAt: string, endsAt: string | null = null) => ({
      startsAt: new Date(startsAt),
      endsAt: endsAt === null ? null : new Date(endsAt),
    });
    const later = await create({ title: 'Later', ...at('2050-08-01T18:00:00Z') });
    const running = await create({ title: 'Running', ...at('2050-06-15T01:00:00Z') });
    await create({ title: 'Over', ...at('2050-06-15T01:00:00Z', '2050-06-15T05:00:00Z') });
    await create({ title: 'Long over', ...at('2050-06-13T01:00:00Z') });
    const vote = await create({ title: 'Voting', ...at('2050-06-01T01:00:00Z') });
    await pool.execute('UPDATE parties SET date_vote_open = TRUE WHERE id = ?', [vote.id]);
    const ended = await create({ title: 'Ended', ...at('2050-07-01T18:00:00Z') });
    await setPartyStatus(pool, ended.id, 'ended');
    const archived = await create({ title: 'Archived', ...at('2050-07-01T18:00:00Z') });
    await setPartyArchived(pool, archived.id, true);

    const upcoming = await listUpcomingParties(pool, now);
    expect(upcoming.map(({ party, coming }) => [party.slug, coming])).toEqual([
      [vote.slug, 0],
      [running.slug, 0],
      [later.slug, 0],
    ]);
  });

  test('findParty is null for an unknown slug', async () => {
    expect(await findParty(pool, 'nope')).toBeNull();
  });

  test('changing what a calendar shows raises the sequence; other changes do not', async () => {
    const party = await create({ title: 'Sequence' });
    expect(
      await updateParty(pool, party, { ...details, title: 'Sequence', rsvpLocked: false }),
    ).toBe(true);
    const unlocked = await get(party.slug);
    expect(unlocked).toMatchObject({ rsvpLocked: false, icsSequence: 0 });

    await updateParty(pool, unlocked, { ...unlocked, venueName: 'The hall' });
    expect(await get(party.slug)).toMatchObject({
      venueName: 'The hall',
      icsUid: party.icsUid,
      icsSequence: 1,
      slug: 'sequence',
    });
  });

  test('refuses to overwrite a change made since the party was read', async () => {
    const party = await create({ title: 'Conflict' });
    expect(await updateParty(pool, party, { ...details, title: 'First' })).toBe(true);
    expect(await updateParty(pool, party, { ...details, title: 'Second' })).toBe(false);
    expect((await get(party.slug)).title).toBe('First');
  });

  test('can be switched on, ended and switched on again', async () => {
    const party = await create({ title: 'Switch' });
    for (const status of ['active', 'ended', 'active', 'draft'] as const) {
      expect(await setPartyStatus(pool, party.id, status)).toBe(true);
      expect((await get(party.slug)).status).toBe(status);
    }
  });

  test('an archived party leaves the list and can come back; an active one cannot be archived', async () => {
    const party = await create({ title: 'Archive' });
    const listed = async (archived: boolean) =>
      (await listParties(pool, { archived })).some(({ slug }) => slug === party.slug);

    await setPartyStatus(pool, party.id, 'active');
    expect(await setPartyArchived(pool, party.id, true)).toBe(false);
    expect(await listed(false)).toBe(true);

    await setPartyStatus(pool, party.id, 'ended');
    expect(await setPartyArchived(pool, party.id, true)).toBe(true);
    expect([await listed(false), await listed(true)]).toEqual([false, true]);
    expect(await setPartyStatus(pool, party.id, 'active')).toBe(false);

    expect(await setPartyArchived(pool, party.id, false)).toBe(true);
    expect([await listed(false), await listed(true)]).toEqual([true, false]);
  });

  test('a copy is an open draft with the same settings, and leaves notes behind', async () => {
    const party = await create({ title: 'Original' });
    await setPartyStatus(pool, party.id, 'ended');
    await addNote(pool, party.id, ADMIN, 'Ran out of ice');
    const extras: ExtraDetail[] = [{ kind: 'parking', bodyMd: 'On the street', afterYes: true }];
    await inTransaction(pool, (connection) => saveExtraDetails(connection, party.id, extras));

    const copy = await get(await duplicateParty(pool, party, ADMIN));
    expect(copy).toMatchObject({
      ...details,
      title: 'Original (copy)',
      slug: 'original-copy',
      status: 'draft',
      icsSequence: 0,
      rsvpDeadlineAt: null,
      rsvpLocked: false,
    });
    expect(await listExtraDetails(pool, copy.id)).toEqual(extras);
    expect(await listNotes(pool, copy.id)).toEqual([]);
    // Sharing one would make the copy replace the original in guests' calendars.
    expect(copy.icsUid).not.toBe(party.icsUid);
  });

  test('a copy of a party with the longest title still fits', async () => {
    const party = await create({ title: 'x'.repeat(200) });
    const copy = await get(await duplicateParty(pool, party, ADMIN));
    expect(copy.title).toBe(`${'x'.repeat(193)} (copy)`);

    const emoji = await create({ title: `${'x'.repeat(192)}🎉` });
    const emojiCopy = await get(await duplicateParty(pool, emoji, ADMIN));
    expect(emojiCopy.title).toBe(`${'x'.repeat(192)} (copy)`);
  });
});

test('a party saved by the previous release keeps the calendar UID it had', async () => {
  const older = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(older.config));
  try {
    const migrations = await loadMigrations(MIGRATIONS_DIR);
    await migrate(
      connection,
      migrations.filter(({ version }) => version < 22),
    );
    await connection.query(
      `INSERT INTO parties (slug, title, starts_at, timezone, created_by, created_at, updated_at)
       VALUES ('older', 'Older', NOW(), 'UTC', 1, NOW(), NOW())`,
    );
    await migrate(connection, migrations);
    expect((await findParty(connection, 'older'))?.icsUid).toBe('older@partyplanning');
  } finally {
    await connection.end();
    await older.drop();
  }
});

test('notes can be added, edited and deleted, only through their own party', async () => {
  const party = await create({ title: 'Notes' });
  const other = await create({ title: 'Other notes' });
  await addNote(pool, party.id, ADMIN, 'First');
  await addNote(pool, party.id, ADMIN, 'Second');
  const [newest, oldest] = await listNotes(pool, party.id);
  if (!newest || !oldest) throw new Error('expected two notes');
  expect([newest.body, oldest.body]).toEqual(['Second', 'First']);

  expect(await updateNote(pool, other.id, newest.id, 'Hijacked')).toBe(false);
  expect(await deleteNote(pool, other.id, newest.id)).toBe(false);
  expect(await updateNote(pool, party.id, newest.id, 'Edited')).toBe(true);
  expect(await deleteNote(pool, party.id, oldest.id)).toBe(true);
  expect((await listNotes(pool, party.id)).map((note) => note.body)).toEqual(['Edited']);
});
