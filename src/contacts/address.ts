import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { cleanLine, optionalText } from '../http/forms.ts';

type Database = Connection | Pool;

/** The parts of a mailing address, named as on the contact form and in CSV files. */
export const addressFields = {
  address_line1: optionalText(200, cleanLine),
  address_line2: optionalText(200, cleanLine),
  city: optionalText(100, cleanLine),
  region: optionalText(100, cleanLine),
  postal_code: optionalText(20, cleanLine),
  country: optionalText(100, cleanLine),
};
const address = z.strictObject(addressFields);
export type Address = z.output<typeof address>;

export const ADDRESS_PARTS = address.keyof().options;

export const ADDRESS_LABELS: Record<keyof Address, string> = {
  address_line1: 'Street address',
  address_line2: 'Apartment or unit',
  city: 'City',
  region: 'State or region',
  postal_code: 'ZIP or postal code',
  country: 'Country',
};

const US_NAMES = ['us', 'usa', 'unitedstates', 'unitedstatesofamerica'];

function inUnitedStates({ country }: Address): boolean {
  return country === null || US_NAMES.includes(country.toLowerCase().replace(/[^a-z]/g, ''));
}

/** What a guest must send: enough to post a card to. Not every country has states or codes. */
export const completeAddress = address.superRefine((value, context) => {
  const require = (part: keyof Address, message: string) => {
    if (value[part] === null) context.addIssue({ code: 'custom', path: [part], message });
  };
  require('address_line1', 'Enter your street address.');
  require('city', 'Enter your city.');
  if (inUnitedStates(value)) {
    require('region', 'Enter your state, or fill in the country.');
    require('postal_code', 'Enter your ZIP code, or fill in the country.');
  }
});

export function pickAddress(source: Address): Address {
  return Object.fromEntries(ADDRESS_PARTS.map((part) => [part, source[part]])) as Address;
}

/** Without a street there is nowhere to send a card, whatever else is filled in. */
export function isMailable({ address_line1 }: Address): boolean {
  return address_line1 !== null;
}

export function sameAddress(one: Address, other: Address): boolean {
  return ADDRESS_PARTS.every((part) => one[part] === other[part]);
}

/** The address as written on an envelope. */
export function addressLines(value: Address): string[] {
  const place = [value.city, value.region].filter((part) => part !== null).join(', ');
  const town = [place, value.postal_code].filter((part) => part !== null && part !== '').join(' ');
  return [value.address_line1, value.address_line2, town, value.country].filter(
    (line) => line !== null && line !== '',
  ) as string[];
}

export interface SavedAddress extends Address {
  updatedAt: Date | null;
}

/** The addresses of these contacts, by contact id. */
export async function findAddresses(
  database: Database,
  contactIds: readonly number[],
): Promise<Map<number, Address>> {
  if (contactIds.length === 0) return new Map();
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT id, ${ADDRESS_PARTS.join(', ')} FROM contacts
      WHERE id IN (${contactIds.map(() => '?').join(', ')})`,
    [...contactIds],
  );
  return new Map(rows.map((row) => [row['id'] as number, pickAddress(row as unknown as Address)]));
}

/** Reads one address and keeps it from changing until the transaction ends. */
export async function lockAddress(
  connection: Connection,
  contactId: number,
): Promise<SavedAddress | null> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT ${ADDRESS_PARTS.join(', ')}, address_updated_at AS updatedAt
       FROM contacts WHERE id = ? FOR UPDATE`,
    [contactId],
  );
  return (rows[0] as SavedAddress | undefined) ?? null;
}

/** Replaces the whole address, so parts of two addresses never mix. */
export async function saveAddress(
  database: Database,
  contactId: number,
  value: Address,
  { fromGuest }: { fromGuest: boolean },
): Promise<void> {
  await database.execute(
    `UPDATE contacts
        SET ${ADDRESS_PARTS.map((part) => `${part} = ?`).join(', ')}, address_from_guest = ?,
            address_updated_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
      WHERE id = ?`,
    [...ADDRESS_PARTS.map((part) => value[part]), fromGuest, contactId],
  );
}
