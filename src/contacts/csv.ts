import { createHash } from 'node:crypto';
import { CsvError, parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { ADDRESS_LABELS, ADDRESS_PARTS } from './address.ts';
import {
  IMPORT_FIELDS,
  importedContact,
  TAG_SEPARATOR,
  type ImportedContact,
  type ImportField,
} from './fields.ts';
import type { Contact, ContactIndexEntry, ImportError } from './repository.ts';
import { parseForm } from '../http/forms.ts';

export const MAX_CSV_BYTES = 2 * 1024 * 1024;

/** A file that cannot be imported at all. The message is shown to the admin. */
export class CsvFileError extends Error {
  override name = 'CsvFileError';
}

export interface CsvRow {
  /** Line of the file, counting from 1. */
  line: number;
  cells: string[];
}

export interface CsvFile {
  header: string[];
  rows: CsvRow[];
}

export function readCsv(content: Buffer): CsvFile {
  if (content.length > MAX_CSV_BYTES) throw new CsvFileError('The file is larger than 2 MB.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    throw new CsvFileError(
      'This is not a UTF-8 text file. In Excel, save it as "CSV UTF-8 (Comma delimited)".',
    );
  }

  let records: { record: string[]; info: { lines: number } }[];
  try {
    // csv-parse counts CRLF inside quotes as two lines, so line endings are made plain first.
    records = parse(text.replace(/\r\n?/g, '\n'), {
      info: true,
      relax_column_count: true,
      skip_empty_lines: true,
    }) as unknown as typeof records;
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    throw new CsvFileError(`The file is not valid CSV. ${error.message}`);
  }

  // info.lines is where a record ends; one with line breaks inside quotes starts earlier.
  const rows = records.map(({ record, info }) => ({
    line: info.lines - record.join('').split('\n').length + 1,
    cells: record,
  }));
  const header = rows.shift();
  const filled = rows.filter(({ cells }) => cells.some((cell) => cell.trim() !== ''));
  if (!header || filled.length === 0) {
    throw new CsvFileError('The file needs a row of column names and at least one contact.');
  }
  return { header: header.cells.map((name) => name.trim()), rows: filled };
}

/** Column index for each field, or null when the file has no such column. */
export type Mapping = Record<ImportField, number | null>;

const HEADER_NAMES: Record<ImportField, readonly string[]> = {
  first_name: ['firstname', 'givenname', 'first'],
  last_name: ['lastname', 'surname', 'familyname', 'last'],
  email: ['email', 'emailaddress', 'email1value'],
  tags: ['tags', 'tag', 'groups', 'group'],
  notes: ['notes', 'note'],
  dietary: ['dietary', 'dietaryneeds', 'allergies', 'foodallergies'],
  accessibility: ['accessibility', 'accessibilityneeds'],
  address_line1: [
    'addressline1',
    'address1',
    'address',
    'street',
    'streetaddress',
    'mailingaddress',
    'address1street',
  ],
  address_line2: ['addressline2', 'address2', 'street2', 'apartment', 'unit'],
  city: ['city', 'town', 'address1city'],
  region: ['region', 'state', 'province', 'stateorregion', 'address1region'],
  postal_code: ['postalcode', 'zip', 'zipcode', 'postcode', 'zippostalcode', 'address1postalcode'],
  country: ['country', 'address1country'],
};

export function guessMapping(header: readonly string[]): Mapping {
  const names = header.map((name) => name.toLowerCase().replace(/[^a-z0-9]/g, ''));
  return forEachField((field) => {
    const index = names.findIndex((name) => HEADER_NAMES[field].includes(name));
    return index === -1 ? null : index;
  });
}

export function forEachField<T>(value: (field: ImportField) => T): Record<ImportField, T> {
  return Object.fromEntries(IMPORT_FIELDS.map((field) => [field, value(field)])) as Record<
    ImportField,
    T
  >;
}

export type OnMatch = 'update' | 'skip';

interface PlannedRow {
  line: number;
  contact: ImportedContact;
  warnings: string[];
}

export interface ImportPlan {
  rowCount: number;
  create: PlannedRow[];
  update: (PlannedRow & { id: number })[];
  skip: (PlannedRow & { id: number })[];
  invalid: ImportError[];
}

const FIELD_LABELS: Record<ImportField, string> = {
  first_name: 'First name',
  last_name: 'Last name',
  email: 'Email',
  tags: 'Tags',
  notes: 'Notes',
  dietary: 'Dietary needs',
  accessibility: 'Accessibility needs',
  ...ADDRESS_LABELS,
};

/** The columns of exportCsv, now and before contacts had an address. */
const EXPORT_HEADERS = [
  IMPORT_FIELDS,
  IMPORT_FIELDS.filter((field) => !(ADDRESS_PARTS as string[]).includes(field)),
].map((fields) => fields.join());

/** Decides what happens to each row, without changing anything. */
export function planImport(
  file: CsvFile,
  mapping: Mapping,
  onMatch: OnMatch,
  existing: readonly ContactIndexEntry[],
): ImportPlan {
  const exported = EXPORT_HEADERS.includes(file.header.join());
  const byEmail = new Map(existing.map((contact) => [contact.email, contact]));
  const names = new Set(existing.map((contact) => contact.name.toLowerCase()));
  const lineOfEmail = new Map<string, number>();
  const plan: ImportPlan = {
    rowCount: file.rows.length,
    create: [],
    update: [],
    skip: [],
    invalid: [],
  };

  for (const { line, cells } of file.rows) {
    const reject = (...reasons: string[]) => plan.invalid.push({ line, reasons });
    if (cells.slice(file.header.length).some((cell) => cell.trim() !== '')) {
      reject('This row has more cells than there are column names.');
      continue;
    }

    const parsed = parseForm(
      importedContact,
      forEachField((field) => {
        const column = mapping[field];
        const cell = column === null ? '' : (cells[column] ?? '');
        return exported ? unescapeFormula(cell) : cell;
      }),
    );
    if (!parsed.success) {
      reject(
        ...Object.entries(parsed.errors).map(
          ([field, message]) => `${FIELD_LABELS[field as ImportField]}: ${message ?? ''}`,
        ),
      );
      continue;
    }

    const contact = parsed.data;
    const { email } = contact;
    if (email === null) {
      const name = [contact.first_name, contact.last_name].filter((part) => part !== null);
      const warnings = ['No email, so this row cannot be matched to an existing contact.'];
      if (names.has(name.join(' ').toLowerCase())) {
        warnings.push('A contact with this name already exists.');
      }
      plan.create.push({ line, contact, warnings });
      continue;
    }

    const earlier = lineOfEmail.get(email);
    if (earlier !== undefined) {
      reject(`Line ${earlier} has the same email.`);
      continue;
    }
    lineOfEmail.set(email, line);

    const match = byEmail.get(email);
    if (!match) plan.create.push({ line, contact, warnings: [] });
    else if (match.archived) {
      reject(`${match.name} has this email and is archived. Restore that contact first.`);
    } else plan[onMatch].push({ line, contact, warnings: [], id: match.id });
  }
  return plan;
}

/**
 * Identifies what a plan does to which contacts, so a confirmation can be tied to the preview
 * the admin saw.
 */
export function planFingerprint(plan: ImportPlan): string {
  const outcomes = [
    plan.create.map((row) => row.line),
    plan.update.map((row) => [row.line, row.id]),
    plan.skip.map((row) => [row.line, row.id]),
    plan.invalid.map((row) => row.line),
  ];
  return createHash('sha256').update(JSON.stringify(outcomes)).digest('hex');
}

/**
 * A leading quote mark stops spreadsheets from running a cell as a formula. Cells that already
 * start with quote marks get one more, so removing one always gives back the original.
 */
export function escapeFormula(cell: string): string {
  return /^'*[=+\-@\t\r＝＋－＠]/.test(cell) ? `'${cell}` : cell;
}

/** Only for files with the exact columns of exportCsv; elsewhere a quote mark is just text. */
function unescapeFormula(cell: string): string {
  return cell.replace(/^'(?='*[=+\-@\t\r＝＋－＠])/, '');
}

/** Uses the same columns as the import, so an export can be edited and imported again. */
export function exportCsv(contacts: readonly Contact[]): string {
  return stringify(
    contacts.map((contact) => ({
      ...contact,
      tags: contact.tags.map((tag) => tag.name).join(`${TAG_SEPARATOR} `),
    })),
    {
      header: true,
      columns: [...IMPORT_FIELDS],
      // Excel needs the byte order mark to read UTF-8.
      bom: true,
      cast: { string: escapeFormula },
    },
  );
}
