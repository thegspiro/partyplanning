import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AdminAuth } from '../admin/auth.ts';
import { isDuplicateKey } from '../db/duplicate-key.ts';
import { inTransaction } from '../db/transaction.ts';
import {
  ADDRESS_PARTS,
  lockAddress,
  pickAddress,
  sameAddress,
  saveAddress,
  type Address,
} from './address.ts';
import {
  planFingerprint,
  planImport,
  type CsvFile,
  type ImportPlan,
  type Mapping,
  type OnMatch,
} from './csv.ts';
import type { ContactInput, TagInput } from './fields.ts';
import * as repository from './repository.ts';

export class EmailInUseError extends Error {
  override name = 'EmailInUseError';
  readonly contact: repository.ContactIndexEntry | undefined;

  constructor(contact: repository.ContactIndexEntry | undefined) {
    super('Another contact has this email');
    this.contact = contact;
  }
}

/** The address was changed, perhaps by the guest, after the form was opened. */
export class AddressChangedError extends Error {
  override name = 'AddressChangedError';
}

export class TagNameInUseError extends Error {
  override name = 'TagNameInUseError';
}

/** The import would no longer do what its preview showed. Nothing was imported. */
export class ImportConflictError extends Error {
  override name = 'ImportConflictError';
}

/** Every change to contacts and tags, each in one transaction with its audit entry. */
export function contactService(pool: Pool, recordAudit: AdminAuth['recordAudit']) {
  async function saveContact(
    email: string | null,
    work: (connection: PoolConnection) => Promise<number>,
  ): Promise<number> {
    try {
      return await inTransaction(pool, work);
    } catch (error) {
      if (email === null || !isDuplicateKey(error)) throw error;
      throw new EmailInUseError(await repository.findByEmail(pool, email));
    }
  }

  async function replaceTags(
    connection: PoolConnection,
    contactId: number,
    { tag_ids, new_tags }: ContactInput,
  ): Promise<void> {
    const tagIds = new Set(tag_ids);
    for (const name of new_tags) tagIds.add(await repository.ensureTag(connection, name));
    await repository.clearContactTags(connection, contactId);
    await repository.addContactTags(connection, contactId, tagIds);
  }

  async function saveTag(work: (connection: PoolConnection) => Promise<void>): Promise<void> {
    try {
      await inTransaction(pool, work);
    } catch (error) {
      if (isDuplicateKey(error)) throw new TagNameInUseError();
      throw error;
    }
  }

  return {
    createContact: (adminId: number, input: ContactInput) =>
      saveContact(input.email, async (connection) => {
        const id = await repository.insertContact(connection, input);
        await saveFilledAddress(connection, id, input);
        await replaceTags(connection, id, input);
        await recordAudit(connection, {
          adminId,
          action: 'contact.create',
          entityType: 'contact',
          entityId: id,
          details: {},
        });
        return id;
      }),

    updateContact: (adminId: number, before: repository.Contact, input: ContactInput) =>
      saveContact(input.email, async (connection) => {
        const saved = await lockAddress(connection, before.id);
        if ((saved?.updatedAt?.toISOString() ?? '') !== input.address_version) {
          throw new AddressChangedError();
        }
        const address = pickAddress(input);
        const moved = saved !== null && !sameAddress(saved, address);
        await repository.updateContact(connection, before.id, input);
        if (moved) await saveAddress(connection, before.id, address, { fromGuest: false });
        await replaceTags(connection, before.id, input);
        await recordAudit(connection, {
          adminId,
          action: 'contact.update',
          entityType: 'contact',
          entityId: before.id,
          // Names of the fields only, so personal details stay out of the audit log.
          details: { changed: [...changedFields(before, input), ...(moved ? ['address'] : [])] },
        });
        return before.id;
      }),

    setArchived: (adminId: number, id: number, archived: boolean) =>
      inTransaction(pool, async (connection) => {
        if (!(await repository.setArchived(connection, id, archived))) return;
        await recordAudit(connection, {
          adminId,
          action: archived ? 'contact.archive' : 'contact.restore',
          entityType: 'contact',
          entityId: id,
          details: {},
        });
      }),

    createTag: (adminId: number, input: TagInput) =>
      saveTag(async (connection) => {
        const id = await repository.insertTag(connection, input);
        await recordAudit(connection, {
          adminId,
          action: 'tag.create',
          entityType: 'tag',
          entityId: id,
          details: { name: input.name },
        });
      }),

    updateTag: (adminId: number, id: number, input: TagInput) =>
      saveTag(async (connection) => {
        await repository.updateTag(connection, id, input);
        await recordAudit(connection, {
          adminId,
          action: 'tag.update',
          entityType: 'tag',
          entityId: id,
          details: { name: input.name },
        });
      }),

    deleteTag: (adminId: number, tag: repository.Tag) =>
      inTransaction(pool, async (connection) => {
        if (!(await repository.deleteTag(connection, tag.id))) return;
        await recordAudit(connection, {
          adminId,
          action: 'tag.delete',
          entityType: 'tag',
          entityId: tag.id,
          details: { name: tag.name },
        });
      }),

    /** Imports every valid row, or nothing if anything fails. Returns the import's id. */
    importContacts: async (
      adminId: number,
      request: {
        filename: string;
        file: CsvFile;
        mapping: Mapping;
        onMatch: OnMatch;
        fingerprint: string;
      },
    ): Promise<number> => {
      return inTransaction(pool, async (connection) => {
        const plan = planImport(
          request.file,
          request.mapping,
          request.onMatch,
          await repository.lockContactIndex(connection),
        );
        if (planFingerprint(plan) !== request.fingerprint) throw new ImportConflictError();
        await applyPlan(connection, plan);
        const counts = {
          row_count: plan.rowCount,
          created: plan.create.length,
          updated: plan.update.length,
          skipped: plan.skip.length,
        };
        const id = await repository.insertImport(connection, adminId, {
          filename: request.filename,
          ...counts,
          errors: plan.invalid,
        });
        await recordAudit(connection, {
          adminId,
          action: 'contact.import',
          entityType: 'contact_import',
          entityId: id,
          details: { ...counts, invalid: plan.invalid.length },
        });
        return id;
      });
    },
  };
}

export type ContactService = ReturnType<typeof contactService>;

async function applyPlan(connection: PoolConnection, plan: ImportPlan): Promise<void> {
  const tagIds = new Map<string, number>();
  const addTags = async (contactId: number, names: string[]) => {
    for (const name of names) {
      const id = tagIds.get(name) ?? (await repository.ensureTag(connection, name));
      tagIds.set(name, id);
      await repository.addContactTags(connection, contactId, [id]);
    }
  };
  for (const { contact } of plan.create) {
    const id = await repository.insertContact(connection, { ...contact, display_name: null });
    await saveFilledAddress(connection, id, contact);
    await addTags(id, contact.tags);
  }
  for (const { id, contact } of plan.update) {
    await repository.mergeContact(connection, id, contact);
    await saveFilledAddress(connection, id, contact);
    await addTags(id, contact.tags);
  }
}

/** Saves an address if there is one and it is new, so a blank never removes a saved address. */
async function saveFilledAddress(
  connection: PoolConnection,
  contactId: number,
  source: Address,
): Promise<void> {
  const address = pickAddress(source);
  if (ADDRESS_PARTS.every((part) => address[part] === null)) return;
  const saved = await lockAddress(connection, contactId);
  if (saved !== null && sameAddress(saved, address)) return;
  await saveAddress(connection, contactId, address, { fromGuest: false });
}

const CONTACT_FIELDS = [
  'first_name',
  'last_name',
  'display_name',
  'email',
  'notes',
  'dietary',
  'accessibility',
] as const satisfies (keyof repository.ContactValues)[];

function changedFields(before: repository.Contact, input: ContactInput): string[] {
  const changed: string[] = CONTACT_FIELDS.filter((field) => before[field] !== input[field]);
  const had = before.tags.map((tag) => tag.id).sort((a, b) => a - b);
  const has = [...input.tag_ids].sort((a, b) => a - b);
  if (input.new_tags.length > 0 || had.join() !== has.join()) changed.push('tags');
  return changed;
}
