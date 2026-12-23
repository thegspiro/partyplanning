import { z } from 'zod';
import { addressFields } from './address.ts';
import { cleanLine, idText, optionalText } from '../http/forms.ts';

export const TAG_SEPARATOR = ';';
export const DEFAULT_TAG_COLOR = '#7a2e52';

const REQUIRED_FIRST_NAME = 'Enter a first name.';

/** Stored in lower case, so an address matches however it was typed. */
const email = optionalText(254, cleanLine).pipe(
  z.union([
    z.null(),
    z.string().toLowerCase().pipe(z.email('Enter a full email address, like name@example.com.')),
  ]),
);

const tagName = z
  .string()
  .transform(cleanLine)
  .pipe(z.string().min(1, 'Enter a name.').max(50, 'Use at most 50 characters for a tag.'))
  .refine((name) => !name.includes(TAG_SEPARATOR), 'A tag cannot contain a semicolon.');

/** Several tag names in one text field. */
const tagNames = z
  .string()
  .default('')
  .transform((text) => [
    ...new Set(
      text
        .split(TAG_SEPARATOR)
        .map(cleanLine)
        .filter((name) => name !== ''),
    ),
  ])
  .pipe(z.array(tagName));

/** Fields that a CSV file can fill in. */
export const importedContact = z.strictObject({
  first_name: optionalText(100, cleanLine).pipe(z.string({ error: REQUIRED_FIRST_NAME })),
  last_name: optionalText(100, cleanLine),
  email,
  tags: tagNames,
  notes: optionalText(5000),
  dietary: optionalText(2000),
  accessibility: optionalText(2000),
  ...addressFields,
});
export type ImportedContact = z.output<typeof importedContact>;

export const IMPORT_FIELDS = importedContact.keyof().options;
export type ImportField = (typeof IMPORT_FIELDS)[number];

export const contactForm = importedContact.omit({ tags: true }).extend({
  display_name: optionalText(200, cleanLine),
  // One ticked box arrives as text, several as an array.
  tag_ids: z.union([z.array(idText), idText.transform((id) => [id])]).default([]),
  new_tags: tagNames,
  /** When the address last changed, as the form showed it. */
  address_version: z.string().default(''),
});
export type ContactInput = z.output<typeof contactForm>;

export const tagForm = z.strictObject({
  name: tagName,
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i, 'Choose a color.')
    .toLowerCase(),
});
export type TagInput = z.output<typeof tagForm>;
