import { describe, expect, test } from 'vitest';
import {
  CsvFileError,
  exportCsv,
  guessMapping,
  planImport,
  readCsv,
  type OnMatch,
} from '../../src/contacts/csv.ts';
import type { Contact, ContactIndexEntry } from '../../src/contacts/repository.ts';

const csv = (text: string) => readCsv(Buffer.from(text));

function plan(text: string, existing: ContactIndexEntry[] = [], onMatch: OnMatch = 'update') {
  const file = csv(text);
  return planImport(file, guessMapping(file.header), onMatch, existing);
}

const noAddress = {
  address_line1: null,
  address_line2: null,
  city: null,
  region: null,
  postal_code: null,
  country: null,
};
const jane = { id: 7, name: 'Jane Doe', email: 'jane@example.com', archived: false };

describe('readCsv', () => {
  test('handles a byte order mark, quotes, blank rows and line breaks in cells', () => {
    const file = csv('\ufeffFirst Name,Notes\r\nAnn,"a ""b"", c"\r\n,\r\n\r\nBob,"x\r\ny"\r\nCy,z');
    expect(file.header).toEqual(['First Name', 'Notes']);
    expect(file.rows).toEqual([
      { line: 2, cells: ['Ann', 'a "b", c'] },
      { line: 5, cells: ['Bob', 'x\ny'] },
      { line: 7, cells: ['Cy', 'z'] },
    ]);
  });

  test.each([
    ['not UTF-8', Buffer.from([0x66, 0xe9, 0x0a, 0x61]), /UTF-8/],
    ['an unclosed quote', Buffer.from('a\n"b'), /not valid CSV/],
    ['no contacts', Buffer.from('first_name\n'), /at least one contact/],
    ['an empty file', Buffer.from(''), /at least one contact/],
    ['too large', Buffer.alloc(2 * 1024 * 1024 + 1, 'a'), /2 MB/],
  ])('refuses %s', (_name, content, message) => {
    expect(() => readCsv(content)).toThrow(CsvFileError);
    expect(() => readCsv(content)).toThrow(message);
  });
});

test('guessMapping recognises common column names', () => {
  expect(guessMapping(['E-mail Address', 'Surname', 'First Name', 'Other'])).toEqual({
    first_name: 2,
    last_name: 1,
    email: 0,
    tags: null,
    notes: null,
    dietary: null,
    accessibility: null,
    ...noAddress,
  });
});

test('guessMapping recognises the address columns of common exports', () => {
  const google = ['Street', 'City', 'Region', 'Postal Code', 'Country'];
  expect(guessMapping(google.map((name) => `Address 1 - ${name}`))).toMatchObject({
    address_line1: 0,
    address_line2: null,
    city: 1,
    region: 2,
    postal_code: 3,
    country: 4,
  });
  expect(guessMapping(['Address', 'City', 'State', 'ZIP'])).toMatchObject({
    address_line1: 0,
    region: 2,
    postal_code: 3,
  });
});

describe('planImport', () => {
  test('adds new contacts and normalises email and tags', () => {
    const { create } = plan('first name,email,tags\n Ann , ANN@Example.com ,Family; Work;;Family');
    expect(create[0]?.contact).toMatchObject({
      first_name: 'Ann',
      email: 'ann@example.com',
      tags: ['Family', 'Work'],
      notes: null,
    });
  });

  test('updates or skips contacts matched by email', () => {
    const text = 'first name,email\nJ,JANE@example.com';
    expect(plan(text, [jane]).update).toMatchObject([{ id: 7, line: 2 }]);
    expect(plan(text, [jane], 'skip').skip).toMatchObject([{ id: 7, line: 2 }]);
  });

  test('explains rows that cannot be imported', () => {
    const { invalid, create } = plan(
      [
        'first name,email',
        ',x@example.com',
        'Ann,nope',
        'Ann,ann@example.com',
        'Ann,ANN@example.com',
        'Jane,jane@example.com',
        'Ann,b@example.com,extra',
        `${'a'.repeat(101)},`,
      ].join('\n'),
      [{ ...jane, archived: true }],
    );
    expect(create.map((row) => row.line)).toEqual([4]);
    expect(invalid).toEqual([
      { line: 2, reasons: ['First name: Enter a first name.'] },
      { line: 3, reasons: ['Email: Enter a full email address, like name@example.com.'] },
      { line: 5, reasons: ['Line 4 has the same email.'] },
      {
        line: 6,
        reasons: ['Jane Doe has this email and is archived. Restore that contact first.'],
      },
      { line: 7, reasons: ['This row has more cells than there are column names.'] },
      { line: 8, reasons: ['First name: Use at most 100 characters.'] },
    ]);
  });

  test('flags contacts without an email, and same names', () => {
    const { create } = plan('first name,last name\nJane,Doe\nNew,Person', [jane]);
    expect(create.map((row) => row.warnings.length)).toEqual([2, 1]);
  });
});

test('keeps literal quote marks in files from elsewhere', () => {
  const { create } = plan("first name,email\nAnn,'+team@example.com");
  expect(create[0]?.contact.email).toBe("'+team@example.com");
});

test('turns line breaks in names and tags into spaces', () => {
  const { create } = plan('first name,tags,notes\n"Mary\nAnn","Book\nClub","a\nb"');
  expect(create[0]?.contact).toMatchObject({
    first_name: 'Mary Ann',
    tags: ['Book Club'],
    notes: 'a\nb',
  });
});

test('exportCsv escapes formulas and reads back unchanged', () => {
  const contact: Contact = {
    id: 1,
    first_name: '=1+1',
    last_name: '@evil',
    display_name: null,
    email: 'a@example.com',
    notes: '-line one\n"two", three',
    dietary: '+nuts',
    accessibility: "'-literal",
    address_line1: '-1 Main St',
    address_line2: null,
    city: 'Boston',
    region: 'MA',
    postal_code: '02139',
    country: null,
    address_from_guest: true,
    address_updated_at: new Date(),
    archived_at: null,
    tags: [
      { id: 1, name: 'Family', color: '#000000' },
      { id: 2, name: 'Work', color: '#000000' },
    ],
  };
  const text = exportCsv([contact]);
  expect(text).toContain("'=1+1,'@evil,a@example.com,Family; Work,");
  expect(plan(text).create[0]?.contact).toEqual({
    first_name: '=1+1',
    last_name: '@evil',
    email: 'a@example.com',
    tags: ['Family', 'Work'],
    notes: '-line one\n"two", three',
    dietary: '+nuts',
    accessibility: "'-literal",
    address_line1: '-1 Main St',
    address_line2: null,
    city: 'Boston',
    region: 'MA',
    postal_code: '02139',
    country: null,
  });
});

test('reads back exports made before contacts had an address', () => {
  const { create } = plan(
    "first_name,last_name,email,tags,notes,dietary,accessibility\n'=Ann,,,,'-note,,",
  );
  expect(create[0]?.contact).toMatchObject({ first_name: '=Ann', notes: '-note', ...noAddress });
});
