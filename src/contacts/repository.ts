import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { containsPattern } from '../db/like.ts';
import { ADDRESS_PARTS, type Address } from './address.ts';
import {
  DEFAULT_TAG_COLOR,
  type ContactInput,
  type ImportedContact,
  type TagInput,
} from './fields.ts';

type Database = Connection | Pool;

export interface Tag {
  id: number;
  name: string;
  color: string;
}

export interface Contact extends Address {
  id: number;
  first_name: string;
  last_name: string | null;
  display_name: string | null;
  email: string | null;
  notes: string | null;
  dietary: string | null;
  accessibility: string | null;
  archived_at: Date | null;
  /** Whether the guest sent the address, rather than an admin. */
  address_from_guest: boolean;
  address_updated_at: Date | null;
  tags: Tag[];
}

/** The name to show for a contact. */
export function contactName(
  contact: Pick<Contact, 'first_name' | 'last_name' | 'display_name'>,
): string {
  return (
    contact.display_name ??
    [contact.first_name, contact.last_name].filter((part) => part !== null).join(' ')
  );
}

export interface ContactFilter {
  search: string;
  tagId: number | null;
  archived: boolean;
}

const SELECT_CONTACT = `
  SELECT c.id, c.first_name, c.last_name, c.display_name, c.email, c.notes,
         c.default_dietary AS dietary, c.default_accessibility AS accessibility, c.archived_at,
         ${ADDRESS_PARTS.map((part) => `c.${part}`).join(', ')}, c.address_from_guest,
         c.address_updated_at,
         (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', t.id, 'name', t.name, 'color', t.color))
            FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id
           WHERE ct.contact_id = c.id) AS tags
    FROM contacts c`;

const MATCHES_FILTER = `
   WHERE (c.archived_at IS NOT NULL) = ?
     AND CONCAT_WS(' ', c.first_name, c.last_name, c.display_name, c.email) LIKE ?
     AND (? = 0 OR EXISTS (SELECT 1 FROM contact_tags ct
                            WHERE ct.contact_id = c.id AND ct.tag_id = ?))`;

function filterValues({ search, tagId, archived }: ContactFilter): (string | number)[] {
  return [archived ? 1 : 0, containsPattern(search), tagId ?? 0, tagId ?? 0];
}

function toContact(row: RowDataPacket): Contact {
  const contact = row as Omit<Contact, 'tags'> & { tags: Tag[] | null };
  const tags = (contact.tags ?? []).sort((a, b) => a.name.localeCompare(b.name));
  return { ...contact, address_from_guest: Boolean(row['address_from_guest']), tags };
}

export async function countContacts(db: Database, filter: ContactFilter): Promise<number> {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS total FROM contacts c ${MATCHES_FILTER}`,
    filterValues(filter),
  );
  return Number(rows[0]?.['total']);
}

export async function listContacts(
  db: Database,
  filter: ContactFilter,
  { limit, offset }: { limit: number; offset: number },
): Promise<Contact[]> {
  const [rows] = await db.execute<RowDataPacket[]>(
    `${SELECT_CONTACT} ${MATCHES_FILTER}
      ORDER BY COALESCE(c.last_name, c.first_name), c.first_name, c.id
      LIMIT ? OFFSET ?`,
    // The server refuses LIMIT values sent as floating point, which is how numbers are sent.
    [...filterValues(filter), String(limit), String(offset)],
  );
  return rows.map(toContact);
}

export async function getContact(db: Database, id: number): Promise<Contact | null> {
  const [rows] = await db.execute<RowDataPacket[]>(`${SELECT_CONTACT} WHERE c.id = ?`, [id]);
  return rows[0] ? toContact(rows[0]) : null;
}

export interface ContactIndexEntry {
  id: number;
  name: string;
  email: string | null;
  archived: boolean;
}

const SELECT_INDEX = 'SELECT id, first_name, last_name, email, archived_at FROM contacts';

function toIndexEntry(row: RowDataPacket): ContactIndexEntry {
  const contact = row as Contact;
  return {
    id: contact.id,
    name: contactName({ ...contact, display_name: null }),
    email: contact.email,
    archived: contact.archived_at !== null,
  };
}

/** Every contact, archived ones included, reduced to what matching needs. */
export async function contactIndex(db: Database): Promise<ContactIndexEntry[]> {
  const [rows] = await db.execute<RowDataPacket[]>(`${SELECT_INDEX} ORDER BY id`);
  return rows.map(toIndexEntry);
}

/**
 * Like contactIndex, but nobody else can add or change contacts until the transaction ends.
 * Reading in id order takes the locks in the same order every time.
 */
export async function lockContactIndex(connection: Connection): Promise<ContactIndexEntry[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `${SELECT_INDEX} ORDER BY id FOR UPDATE`,
  );
  return rows.map(toIndexEntry);
}

export async function findByEmail(
  db: Database,
  email: string,
): Promise<ContactIndexEntry | undefined> {
  const [rows] = await db.execute<RowDataPacket[]>(`${SELECT_INDEX} WHERE email = ?`, [email]);
  return rows.map(toIndexEntry)[0];
}

/** Everything on the form but tags and the address, which are saved on their own. */
export type ContactValues = Omit<
  ContactInput,
  'tag_ids' | 'new_tags' | 'address_version' | keyof Address
>;

export async function insertContact(db: Database, contact: ContactValues): Promise<number> {
  const [result] = await db.execute<ResultSetHeader>(
    `INSERT INTO contacts (first_name, last_name, display_name, email, notes, default_dietary,
                           default_accessibility, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    values(contact),
  );
  return result.insertId;
}

export async function updateContact(
  db: Database,
  id: number,
  contact: ContactValues,
): Promise<void> {
  await db.execute(
    `UPDATE contacts
        SET first_name = ?, last_name = ?, display_name = ?, email = ?, notes = ?,
            default_dietary = ?, default_accessibility = ?, updated_at = UTC_TIMESTAMP(3)
      WHERE id = ?`,
    [...values(contact), id],
  );
}

function values(contact: ContactValues): (string | null)[] {
  return [
    contact.first_name,
    contact.last_name,
    contact.display_name,
    contact.email,
    contact.notes,
    contact.dietary,
    contact.accessibility,
  ];
}

/** Updates a contact from a CSV row. Blank cells keep the saved value. */
export async function mergeContact(
  db: Database,
  id: number,
  contact: ImportedContact,
): Promise<void> {
  await db.execute(
    `UPDATE contacts
        SET first_name = ?, last_name = COALESCE(?, last_name), notes = COALESCE(?, notes),
            default_dietary = COALESCE(?, default_dietary),
            default_accessibility = COALESCE(?, default_accessibility),
            updated_at = UTC_TIMESTAMP(3)
      WHERE id = ?`,
    [
      contact.first_name,
      contact.last_name,
      contact.notes,
      contact.dietary,
      contact.accessibility,
      id,
    ],
  );
}

/** Returns false when the contact is missing or already in that state. */
export async function setArchived(db: Database, id: number, archived: boolean): Promise<boolean> {
  const [result] = await db.execute<ResultSetHeader>(
    archived
      ? `UPDATE contacts SET archived_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
          WHERE id = ? AND archived_at IS NULL`
      : `UPDATE contacts SET archived_at = NULL, updated_at = UTC_TIMESTAMP(3)
          WHERE id = ? AND archived_at IS NOT NULL`,
    [id],
  );
  return result.affectedRows > 0;
}

export async function listTags(db: Database): Promise<(Tag & { contacts: number })[]> {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT t.id, t.name, t.color, COUNT(c.id) AS contacts
       FROM tags t
       LEFT JOIN contact_tags ct ON ct.tag_id = t.id
       LEFT JOIN contacts c ON c.id = ct.contact_id AND c.archived_at IS NULL
      GROUP BY t.id
      ORDER BY t.name`,
  );
  return rows as (Tag & { contacts: number })[];
}

export async function insertTag(db: Database, { name, color }: TagInput): Promise<number> {
  const [result] = await db.execute<ResultSetHeader>(
    'INSERT INTO tags (name, color) VALUES (?, ?)',
    [name, color],
  );
  return result.insertId;
}

export async function updateTag(db: Database, id: number, tag: TagInput): Promise<void> {
  await db.execute('UPDATE tags SET name = ?, color = ? WHERE id = ?', [tag.name, tag.color, id]);
}

export async function deleteTag(db: Database, id: number): Promise<boolean> {
  const [result] = await db.execute<ResultSetHeader>('DELETE FROM tags WHERE id = ?', [id]);
  return result.affectedRows > 0;
}

/** Finds a tag by name, ignoring case and accents as MySQL does, or creates it. */
export async function ensureTag(db: Database, name: string): Promise<number> {
  const [result] = await db.execute<ResultSetHeader>(
    `INSERT INTO tags (name, color) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
    [name, DEFAULT_TAG_COLOR],
  );
  return result.insertId;
}

/** Adds tags to a contact, ignoring ones it has and ones that no longer exist. */
export async function addContactTags(
  db: Database,
  contactId: number,
  tagIds: Iterable<number>,
): Promise<void> {
  for (const tagId of tagIds) {
    await db.execute(
      `INSERT INTO contact_tags (contact_id, tag_id)
       SELECT ?, id FROM tags WHERE id = ?
       ON DUPLICATE KEY UPDATE tag_id = contact_tags.tag_id`,
      [contactId, tagId],
    );
  }
}

export async function clearContactTags(db: Database, contactId: number): Promise<void> {
  await db.execute('DELETE FROM contact_tags WHERE contact_id = ?', [contactId]);
}

export interface ImportError {
  line: number;
  reasons: string[];
}

export interface ImportRecord {
  id: number;
  filename: string;
  row_count: number;
  created: number;
  updated: number;
  skipped: number;
  errors: ImportError[];
  created_at: Date;
}

export async function insertImport(
  db: Database,
  adminId: number,
  record: Omit<ImportRecord, 'id' | 'created_at'>,
): Promise<number> {
  const [result] = await db.execute<ResultSetHeader>(
    `INSERT INTO contact_imports
       (admin_id, filename, row_count, created, updated, skipped, errors, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
    [
      adminId,
      record.filename,
      record.row_count,
      record.created,
      record.updated,
      record.skipped,
      JSON.stringify(record.errors),
    ],
  );
  return result.insertId;
}

const SELECT_IMPORT = `
  SELECT id, filename, row_count, created, updated, skipped, errors, created_at
    FROM contact_imports`;

export async function getImport(db: Database, id: number): Promise<ImportRecord | null> {
  const [rows] = await db.execute<RowDataPacket[]>(`${SELECT_IMPORT} WHERE id = ?`, [id]);
  return (rows[0] as ImportRecord | undefined) ?? null;
}

export async function recentImports(db: Database): Promise<ImportRecord[]> {
  const [rows] = await db.execute<RowDataPacket[]>(`${SELECT_IMPORT} ORDER BY id DESC LIMIT 10`);
  return rows as ImportRecord[];
}
