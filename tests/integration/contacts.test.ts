import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdmin } from '../../src/admin/admins.ts';
import { buildApp } from '../../src/app.ts';
import { saveAddress } from '../../src/contacts/address.ts';
import { contactPages } from '../../src/contacts/contact-pages.ts';
import { tagPages } from '../../src/contacts/tag-pages.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { CSRF, fakeAdminAuth, SIGNED_IN, TEST_ADMIN } from '../support/fake-admin-auth.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

let database: TestDatabase;
let pool: Pool;
let app: ReturnType<typeof buildApp>;
let auth: ReturnType<typeof fakeAdminAuth>;

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  // Imports refer to the admin who made them.
  await createAdmin(connection, { ...TEST_ADMIN, passwordHash: null });
  await connection.end();
  pool = createPool(database.config);
});

afterAll(async () => {
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  for (const table of ['contact_imports', 'contacts', 'tags']) {
    await pool.query('DELETE FROM ??', [table]);
  }
  auth = fakeAdminAuth();
  app = buildApp({
    logger: false,
    checkReadiness: () => Promise.resolve({ ready: true }),
    admin: { auth, pages: [contactPages(pool), tagPages(pool)] },
  });
  return () => app.close();
});

const get = (url: string) => app.inject({ url, headers: SIGNED_IN });

function post(url: string, fields: Record<string, string | string[]> = {}, csrf = CSRF) {
  const body = new URLSearchParams({ _csrf: csrf });
  for (const [name, value] of Object.entries(fields)) {
    for (const item of [value].flat()) body.append(name, item);
  }
  return app.inject({
    method: 'POST',
    url,
    headers: { ...SIGNED_IN, 'content-type': 'application/x-www-form-urlencoded' },
    payload: body.toString(),
  });
}

async function postMultipart(url: string, fields: Record<string, string | File>, csrf = CSRF) {
  const form = new FormData();
  form.set('_csrf', csrf);
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  const request = new Request('http://test/', { method: 'POST', body: form });
  return app.inject({
    method: 'POST',
    url,
    headers: { ...SIGNED_IN, 'content-type': request.headers.get('content-type') ?? '' },
    payload: Buffer.from(await request.arrayBuffer()),
  });
}

async function rows(sql: string) {
  const [result] = await pool.query<RowDataPacket[]>(sql);
  return result;
}

async function addContact(fields: Record<string, string | string[]>): Promise<number> {
  const response = await post('/admin/contacts', fields);
  expect(response.statusCode).toBe(303);
  return Number(/contacts\/(\d+)\?/.exec(response.headers.location ?? '')?.[1]);
}

const hidden = (html: string, name: string) =>
  new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';

describe('access', () => {
  test.each([
    '/admin/contacts',
    '/admin/contacts/new',
    '/admin/contacts/1',
    '/admin/contacts/export.csv',
    '/admin/contacts/import',
    '/admin/tags',
  ])('%s needs a session', async (url) => {
    expect((await app.inject(url)).headers.location).toBe('/admin/login');
  });

  test.each([
    '/admin/contacts',
    '/admin/contacts/1',
    '/admin/contacts/1/archive',
    '/admin/contacts/1/restore',
    '/admin/tags',
    '/admin/tags/1',
    '/admin/tags/1/delete',
  ])('POST %s needs a CSRF token', async (url) => {
    expect((await post(url, {}, 'wrong')).statusCode).toBe(403);
  });

  test.each(['', '/preview', '/commit'])('POST import%s needs a CSRF token', async (step) => {
    const response = await postMultipart(`/admin/contacts/import${step}`, {}, 'wrong');
    expect(response.statusCode).toBe(403);
  });

  test.each(['/admin/contacts/999', '/admin/contacts/abc', '/admin/tags/0'])(
    '%s is not found',
    async (url) => {
      expect((await get(url)).statusCode).toBe(404);
    },
  );
});

describe('contacts', () => {
  test('adds, shows and edits a contact with tags and notes', async () => {
    const id = await addContact({
      first_name: ' Zoë ',
      email: 'Zoe@Example.com',
      notes: 'line 1\r\n<script>alert(1)</script>',
      dietary: 'No nuts',
      new_tags: 'Family; Work',
    });
    const page = await get(`/admin/contacts/${id}?done=created`);
    expect(page.body).toContain('Contact added.');
    expect(page.body).toContain('value="zoe@example.com"');
    expect(page.body).toContain('line 1\n&lt;script');
    expect(page.body).not.toContain('<script>');

    const [family] = await rows("SELECT id FROM tags WHERE name = 'Family'");
    const saved = await post(`/admin/contacts/${id}`, {
      first_name: 'Zoë',
      last_name: 'Smith',
      display_name: 'Aunt Zoë',
      tag_ids: String(family?.['id']),
      new_tags: 'family; Book club',
    });
    expect(saved.headers.location).toBe(`/admin/contacts/${id}?done=saved`);
    expect(await rows('SELECT last_name, email, notes, default_dietary FROM contacts')).toEqual([
      { last_name: 'Smith', email: null, notes: null, default_dietary: null },
    ]);
    const list = await get('/admin/contacts');
    expect(list.body).toContain('Aunt Zoë');
    expect(list.body).toContain('Book club');
    expect(
      await rows('SELECT t.name FROM contact_tags JOIN tags t ON t.id = tag_id ORDER BY t.name'),
    ).toEqual([{ name: 'Book club' }, { name: 'Family' }]);
    expect(auth.audit.map((entry) => entry.action)).toEqual(['contact.create', 'contact.update']);
    expect(auth.audit[1]?.details).toEqual({
      changed: ['last_name', 'display_name', 'email', 'notes', 'dietary', 'tags'],
    });
  });

  test('shows mistakes and keeps what was typed', async () => {
    const response = await post('/admin/contacts', { first_name: '', email: 'bad', notes: 'keep' });
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain('Enter a first name.');
    expect(response.body).toContain('Enter a full email address');
    expect(response.body).toContain('keep');
    expect((await post('/admin/contacts', { first_name: 'A', admin: '1' })).statusCode).toBe(422);
    expect(await rows('SELECT id FROM contacts')).toEqual([]);
  });

  test('points to the contact that has the email, even when archived', async () => {
    const id = await addContact({ first_name: 'Ann', email: 'ann@example.com' });
    const other = await addContact({ first_name: 'Bob' });
    await post(`/admin/contacts/${id}/archive`);
    const fields = { first_name: 'Ann', email: 'ANN@example.com', new_tags: 'Lost' };
    for (const url of ['/admin/contacts', `/admin/contacts/${other}`]) {
      const response = await post(url, fields);
      expect(response.statusCode).toBe(409);
      expect(response.body).toContain(`/admin/contacts/${id}"`);
      expect(response.body).toContain('is archived');
    }
    expect(await rows('SELECT id FROM tags')).toEqual([]);
  });

  test('archives and restores', async () => {
    const id = await addContact({ first_name: 'Ann' });
    await post(`/admin/contacts/${id}/archive`);
    await post(`/admin/contacts/${id}/archive`);
    expect((await get('/admin/contacts')).body).toContain('No contacts found.');
    expect((await get('/admin/contacts?archived=1')).body).toContain('Ann');
    await post(`/admin/contacts/${id}/restore`);
    expect((await get('/admin/contacts')).body).toContain('Ann');
    expect(auth.audit.map((entry) => entry.action)).toEqual([
      'contact.create',
      'contact.archive',
      'contact.restore',
    ]);
  });

  test('searches literally and filters by tag', async () => {
    await addContact({ first_name: 'Percy', last_name: '100%', new_tags: 'Family' });
    await addContact({ first_name: 'Paula', last_name: 'Jones', email: 'pj@example.com' });
    const [tag] = await rows('SELECT id FROM tags');
    const names = async (query: string) => {
      const { body } = await get(`/admin/contacts?${query}`);
      return ['Percy', 'Paula'].filter((name) => body.includes(name));
    };
    expect(await names('q=paula+jones')).toEqual(['Paula']);
    expect(await names('q=PJ%40')).toEqual(['Paula']);
    expect(await names('q=%25')).toEqual(['Percy']);
    expect(await names('q=_')).toEqual([]);
    expect(await names(`q=&tag=${String(tag?.['id'])}`)).toEqual(['Percy']);
    expect(await names('q=&tag=')).toEqual(['Percy', 'Paula']);
    expect((await get('/admin/contacts?sort=id')).statusCode).toBe(400);
  });

  test('splits long lists into pages', async () => {
    await pool.query(
      'INSERT INTO contacts (first_name, last_name, created_at, updated_at) VALUES ?',
      [
        Array.from({ length: 101 }, (_, index) => [
          'P',
          `N${String(index).padStart(3, '0')}`,
          new Date(),
          new Date(),
        ]),
      ],
    );
    const first = await get('/admin/contacts?q=P');
    expect(first.body).toContain('Page 1 of 2');
    expect(first.body).not.toContain('N100');
    const second = await get('/admin/contacts?q=P&page=2');
    expect(second.body).toContain('N100');
    expect(second.body).not.toContain('N099');
    expect((await get('/admin/contacts/export.csv')).body.split('\n')).toHaveLength(103);
  });
});

describe('mailing addresses', () => {
  const home = { address_line1: '1 Main St', city: 'Boston', region: 'MA', postal_code: '02139' };
  const version = async (id: number) =>
    hidden((await get(`/admin/contacts/${id}`)).body, 'address_version');
  const saved = () =>
    rows('SELECT address_line1, city, postal_code, country, notes FROM contacts ORDER BY id');

  test('are added, changed and removed on the contact form', async () => {
    const id = await addContact({ first_name: 'Ann', ...home });
    expect((await get(`/admin/contacts/${id}`)).body).toContain('value="02139"');
    const moved = { ...home, address_line1: '2 Oak Ave', address_version: await version(id) };
    expect((await post(`/admin/contacts/${id}`, { first_name: 'Ann', ...moved })).statusCode).toBe(
      303,
    );
    expect(await saved()).toMatchObject([{ address_line1: '2 Oak Ave', postal_code: '02139' }]);
    // The audit log says that it changed, not where the guest lives.
    expect(auth.audit.at(-1)?.details).toEqual({ changed: ['address'] });
    await post(`/admin/contacts/${id}`, { first_name: 'Ann', address_version: await version(id) });
    expect(await saved()).toMatchObject([{ address_line1: null, city: null }]);
  });

  test('that arrive while the form is open are not overwritten', async () => {
    const id = await addContact({ first_name: 'Ann' });
    const opened = await version(id);
    await saveAddress(
      pool,
      id,
      { ...home, address_line2: null, country: null },
      { fromGuest: true },
    );
    const form = { first_name: 'Ann', notes: 'Likes tea', address_version: opened };
    const refused = await post(`/admin/contacts/${id}`, form);
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain('The mailing address was changed');
    expect(refused.body).toContain('value="1 Main St"');
    expect(refused.body).toContain('Likes tea');
    expect(await saved()).toMatchObject([{ address_line1: '1 Main St', notes: null }]);

    const again = { ...form, ...home, address_version: hidden(refused.body, 'address_version') };
    expect((await post(`/admin/contacts/${id}`, again)).statusCode).toBe(303);
    expect(await saved()).toMatchObject([{ address_line1: '1 Main St', notes: 'Likes tea' }]);
    // The admin changed something else, so the address is still the guest's own.
    expect((await get(`/admin/contacts/${id}`)).body).toContain('This guest sent the address');
  });

  test('import as a whole, and blank cells keep the saved one', async () => {
    await addContact({ first_name: 'Ann', email: 'ann@example.com', ...home, country: 'USA' });
    await addContact({ first_name: 'Bob', email: 'bob@example.com', ...home });
    const text = [
      'First Name,Email,Street Address,City,State,ZIP',
      'Ann,ann@example.com,9 Elm Rd,Salem,MA,01970',
      'Bob,bob@example.com,,,,',
      'Cat,cat@example.com,3 Pine St,Lynn,MA,01901',
    ].join('\n');
    const upload = await postMultipart('/admin/contacts/import', {
      file: new File([text], 'guests.csv', { type: 'text/csv' }),
    });
    expect(upload.body).toContain('Street address');
    const fields = {
      ...{ first_name: '0', email: '1', address_line1: '2', city: '3', region: '4' },
      ...{ postal_code: '5', address_line2: '', country: '', last_name: '', tags: '' },
      ...{ notes: '', dietary: '', accessibility: '', on_match: 'update' },
      csv: hidden(upload.body, 'csv'),
      filename: 'guests.csv',
    };
    const { body } = await postMultipart('/admin/contacts/import/preview', fields);
    const committed = await postMultipart('/admin/contacts/import/commit', {
      ...fields,
      import_key: hidden(body, 'import_key'),
      fingerprint: hidden(body, 'fingerprint'),
    });
    expect(committed.statusCode).toBe(303);
    expect(await saved()).toMatchObject([
      { address_line1: '9 Elm Rd', city: 'Salem', postal_code: '01970', country: null },
      { address_line1: '1 Main St', city: 'Boston', postal_code: '02139' },
      { address_line1: '3 Pine St', city: 'Lynn', postal_code: '01901' },
    ]);
  });
});

describe('tags', () => {
  test('adds, renames and deletes without touching contacts', async () => {
    const fields = { name: 'Family', color: '#AABBCC' };
    expect((await post('/admin/tags', fields)).statusCode).toBe(303);
    expect((await post('/admin/tags', { ...fields, name: 'family' })).statusCode).toBe(409);
    expect((await post('/admin/tags', { name: 'a;b', color: 'red' })).statusCode).toBe(422);
    const [tag] = await rows('SELECT id, color FROM tags');
    expect(tag?.['color']).toBe('#aabbcc');
    const id = String(tag?.['id']);
    await addContact({ first_name: 'Ann', tag_ids: id });
    await post(`/admin/tags/${id}`, { name: 'Relatives', color: '#000000' });
    expect((await get('/admin/contacts')).body).toContain('Relatives');
    expect((await post(`/admin/tags/${id}/delete`)).statusCode).toBe(303);
    expect((await get('/admin/contacts')).body).not.toContain('Relatives');
    expect(await rows('SELECT first_name FROM contacts')).toEqual([{ first_name: 'Ann' }]);
    expect((await get('/admin/tags')).body).toContain('No tags yet');
  });
});

describe('CSV import', () => {
  const file = (text: string, name = 'guests.csv') => new File([text], name, { type: 'text/csv' });
  const columns = { first_name: '0', last_name: '1', email: '2', tags: '3', notes: '4' };

  /** Uploads, then previews. Returns the fields the confirm button would send. */
  async function preview(text: string, onMatch = 'update') {
    const upload = await postMultipart('/admin/contacts/import', { file: file(text) });
    expect(upload.statusCode).toBe(200);
    const fields = {
      ...columns,
      csv: hidden(upload.body, 'csv'),
      filename: hidden(upload.body, 'filename'),
      on_match: onMatch,
    };
    const { body } = await postMultipart('/admin/contacts/import/preview', fields);
    return {
      body,
      fields: {
        ...fields,
        import_key: hidden(body, 'import_key'),
        fingerprint: hidden(body, 'fingerprint'),
      },
    };
  }

  const TEXT = [
    'First Name,Last Name,Email,Tags,Notes',
    'Ann,Lee,ann@example.com,Family;New,',
    'Bob,,bob@example.com,family,Hi',
    'Cat,,,,',
    ',,broken@example.com,,',
  ].join('\n');

  test('previews without saving, then saves everything once', async () => {
    const ann = await addContact({
      first_name: 'Annie',
      email: 'ann@example.com',
      notes: 'Saved note',
      new_tags: 'Old',
    });
    const { body, fields } = await preview(TEXT);
    expect(body).toContain('2 to add, 1 to update, 0 to skip and 1 that cannot be imported');
    expect(await rows('SELECT id FROM contacts')).toHaveLength(1);

    const [first, second] = await Promise.all([
      postMultipart('/admin/contacts/import/commit', fields),
      postMultipart('/admin/contacts/import/commit', fields),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([303, 409]);
    expect(await rows('SELECT first_name, last_name, notes FROM contacts ORDER BY id')).toEqual([
      { first_name: 'Ann', last_name: 'Lee', notes: 'Saved note' },
      { first_name: 'Bob', last_name: null, notes: 'Hi' },
      { first_name: 'Cat', last_name: null, notes: null },
    ]);
    expect(await rows('SELECT name FROM tags ORDER BY name')).toEqual([
      { name: 'family' },
      { name: 'New' },
      { name: 'Old' },
    ]);
    expect(await rows(`SELECT 1 FROM contact_tags WHERE contact_id = ${ann}`)).toHaveLength(3);
    expect(
      await rows(
        'SELECT admin_id, filename, row_count, created, updated, skipped, errors FROM contact_imports',
      ),
    ).toEqual([
      {
        admin_id: 1,
        filename: 'guests.csv',
        row_count: 4,
        created: 2,
        updated: 1,
        skipped: 0,
        errors: [{ line: 5, reasons: ['First name: Enter a first name.'] }],
      },
    ]);
    const result = await get((first.statusCode === 303 ? first : second).headers.location ?? '');
    expect(result.body).toContain('2 added, 1 updated');
    expect((await get('/admin/contacts/import')).body).toContain('guests.csv');
  });

  test('previews again when a contact was added or changed since the preview', async () => {
    const { fields } = await preview(TEXT);
    const bob = await addContact({ first_name: 'Robert', email: 'bob@example.com', notes: 'Mine' });
    const response = await postMultipart('/admin/contacts/import/commit', fields);
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain('nothing was imported');
    expect(response.body).toContain('2 to add, 1 to update');
    expect(await rows('SELECT id, notes FROM contacts')).toEqual([{ id: bob, notes: 'Mine' }]);

    const next = { ...fields, fingerprint: hidden(response.body, 'fingerprint') };
    await post(`/admin/contacts/${bob}`, { first_name: 'Robert', email: 'new@example.com' });
    expect((await postMultipart('/admin/contacts/import/commit', next)).statusCode).toBe(409);
    expect(await rows('SELECT email FROM contacts')).toEqual([{ email: 'new@example.com' }]);
  });

  test('waits for an edit in progress and then notices it', async () => {
    const ann = await addContact({ first_name: 'Annie', email: 'ann@example.com' });
    const { fields } = await preview(TEXT);
    const edit = await pool.getConnection();
    await edit.beginTransaction();
    await edit.query('UPDATE contacts SET email = ? WHERE id = ?', ['moved@example.com', ann]);
    const commit = postMultipart('/admin/contacts/import/commit', fields);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await edit.commit();
    edit.release();
    expect((await commit).statusCode).toBe(409);
    expect(await rows('SELECT first_name FROM contacts')).toEqual([{ first_name: 'Annie' }]);
  });

  test('can skip contacts that exist', async () => {
    await addContact({ first_name: 'Annie', email: 'ann@example.com' });
    const { fields } = await preview(TEXT, 'skip');
    await postMultipart('/admin/contacts/import/commit', fields);
    expect(await rows("SELECT first_name FROM contacts WHERE email = 'ann@example.com'")).toEqual([
      { first_name: 'Annie' },
    ]);
  });

  test('saves nothing when any part fails', async () => {
    const { fields } = await preview(TEXT);
    // Recording the import is the last write, so everything before it must be undone.
    await pool.query('RENAME TABLE contact_imports TO contact_imports_away');
    try {
      const failed = await postMultipart('/admin/contacts/import/commit', fields);
      expect(failed.statusCode).toBe(500);
    } finally {
      await pool.query('RENAME TABLE contact_imports_away TO contact_imports');
    }
    expect(await rows('SELECT id FROM contacts')).toEqual([]);
    expect(await rows('SELECT id FROM tags')).toEqual([]);
    expect((await postMultipart('/admin/contacts/import/commit', fields)).statusCode).toBe(303);
  });

  test('explains files and forms it cannot use', async () => {
    const upload = async (fields: Record<string, string | File>) =>
      postMultipart('/admin/contacts/import', fields);
    expect((await upload({})).body).toContain('Choose a CSV file.');
    expect((await upload({ file: file('only a header') })).statusCode).toBe(422);
    const large = await upload({ file: file('a'.repeat(2 * 1024 * 1024 + 1)) });
    expect(large.statusCode).toBe(413);
    expect(large.body).toContain('larger than 2 MB');

    const { fields } = await preview(TEXT);
    const unmapped = await postMultipart('/admin/contacts/import/preview', {
      ...fields,
      first_name: '',
    });
    expect(unmapped.statusCode).toBe(422);
    expect(unmapped.body).toContain('Choose the column that holds first names.');
    const tampered = { ...fields, csv: '%%%' };
    expect((await postMultipart('/admin/contacts/import/commit', tampered)).statusCode).toBe(400);
  });

  test('accepts a file at the size limit through every step', async () => {
    const line = `Ann,Lee,,,${'x'.repeat(4900)}\n`;
    const header = 'First Name,Last Name,Email,Tags,Notes\n';
    const count = Math.floor((2 * 1024 * 1024 - header.length) / line.length);
    const { body, fields } = await preview(header + line.repeat(count));
    expect(body).toContain(`${count} to add`);
    expect((await postMultipart('/admin/contacts/import/commit', fields)).statusCode).toBe(303);
    expect(await rows('SELECT id FROM contacts')).toHaveLength(count);
  });
});

test('exports the filtered list as a download', async () => {
  await addContact({ first_name: '=cmd', new_tags: 'Family; Work', email: 'a@example.com' });
  await addContact({ first_name: 'Other' });
  const response = await get('/admin/contacts/export.csv?q=cmd');
  expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
  expect(response.headers['content-disposition']).toContain('contacts.csv');
  expect(response.body).toBe(
    "\ufefffirst_name,last_name,email,tags,notes,dietary,accessibility,address_line1,address_line2,city,region,postal_code,country\n'=cmd,,a@example.com,Family; Work,,,,,,,,,\n",
  );
});
