import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import { cleanText, type FieldErrors } from '../http/forms.ts';

type Database = Pool | Connection;

/** Every optional detail, in the order guests see them. Keep in step with migration 0102. */
export const EXTRA_DETAILS = [
  { kind: 'dress_code', title: 'Dress code', hint: 'For example "Garden party casual".' },
  { kind: 'schedule', title: 'Schedule', hint: 'One line for each time works well.' },
  { kind: 'parking', title: 'Parking', hint: null },
  { kind: 'hotels', title: 'Where to stay', hint: 'Hotels nearby, with links.' },
  {
    kind: 'kids',
    title: 'Kids',
    hint: 'Whether children are welcome, and what there is for them.',
  },
  { kind: 'gift_registry', title: 'Gifts', hint: 'A registry link, or "No gifts, please".' },
  { kind: 'rain_plan', title: 'If it rains', hint: null },
  { kind: 'host_contact', title: 'Contact the host', hint: 'A phone number or email address.' },
] as const;
export type ExtraDetailKind = (typeof EXTRA_DETAILS)[number]['kind'];

export interface ExtraDetail {
  kind: ExtraDetailKind;
  bodyMd: string;
  /** Shown only to guests who said yes. */
  afterYes: boolean;
}

export const MAX_EXTRA_DETAIL_LENGTH = 5000;

/** Input name of a detail's visibility box. Its text uses the kind itself. */
export const afterYesName = (kind: ExtraDetailKind) => `${kind}_after_yes`;

export type ParsedExtraDetails =
  { ok: true; details: ExtraDetail[] } | { ok: false; errors: FieldErrors };

/** Checks the submitted details, without the form's _csrf and updatedAt fields. */
export function parseExtraDetails(submitted: Record<string, unknown>): ParsedExtraDetails {
  const errors: FieldErrors = {};
  const details: ExtraDetail[] = [];
  const known = new Set<string>();
  for (const { kind } of EXTRA_DETAILS) {
    const box = afterYesName(kind);
    known.add(kind).add(box);
    const text = submitted[kind] ?? '';
    const ticked = submitted[box];
    if (typeof text !== 'string' || (ticked !== undefined && ticked !== 'on')) {
      errors[kind] = 'Enter one value';
      continue;
    }
    const bodyMd = cleanText(text);
    if (bodyMd.length > MAX_EXTRA_DETAIL_LENGTH) {
      errors[kind] = `Use at most ${MAX_EXTRA_DETAIL_LENGTH.toLocaleString('en-US')} characters`;
    }
    if (bodyMd !== '') details.push({ kind, bodyMd, afterYes: ticked === 'on' });
  }
  if (Object.keys(submitted).some((name) => !known.has(name))) {
    errors['form'] = 'The form has fields it should not have';
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, details };
}

/** What the form's inputs show for saved details. */
export function extraDetailValues(details: readonly ExtraDetail[]): Record<string, string> {
  return Object.fromEntries(
    details.flatMap(({ kind, bodyMd, afterYes }) => [
      [kind, bodyMd],
      ...(afterYes ? [[afterYesName(kind), 'on']] : []),
    ]),
  ) as Record<string, string>;
}

/** The details a party has, in the order guests see them. */
export async function listExtraDetails(
  database: Database,
  partyId: number,
): Promise<ExtraDetail[]> {
  // MySQL sorts an ENUM by its position in the list.
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT kind, body_md AS bodyMd, after_yes AS afterYes
       FROM party_details WHERE party_id = ? ORDER BY kind`,
    [partyId],
  );
  return rows.map((row) => ({
    ...(row as unknown as ExtraDetail),
    afterYes: Boolean(row['afterYes']),
  }));
}

/** Replaces all of a party's details. Run it in a transaction. */
export async function saveExtraDetails(
  connection: Connection,
  partyId: number,
  details: readonly ExtraDetail[],
): Promise<void> {
  await connection.execute('DELETE FROM party_details WHERE party_id = ?', [partyId]);
  for (const { kind, bodyMd, afterYes } of details) {
    await connection.execute(
      'INSERT INTO party_details (party_id, kind, body_md, after_yes) VALUES (?, ?, ?, ?)',
      [partyId, kind, bodyMd, afterYes],
    );
  }
}

export async function copyExtraDetails(
  database: Database,
  fromPartyId: number,
  toPartyId: number,
): Promise<void> {
  await database.execute(
    `INSERT INTO party_details (party_id, kind, body_md, after_yes)
     SELECT ?, kind, body_md, after_yes FROM party_details WHERE party_id = ?`,
    [toPartyId, fromPartyId],
  );
}
