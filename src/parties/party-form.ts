import { z } from 'zod';
import { cleanLine } from '../http/forms.ts';
import { isTimeZone, localToUtc, utcToLocal } from '../party-time.ts';
import { GUEST_LIST_VISIBILITIES, PLUS_ONE_NAMES, type PartyDetails } from './party.ts';

export const MAX_PLUS_ONES = 20;
export const MAX_HEADCOUNT = 10_000;

/** Field name to message. `form` holds problems that belong to no single field. */
export type FormErrors = Record<string, string>;

export type ParsedPartyForm =
  { ok: true; details: PartyDetails } | { ok: false; errors: FormErrors };

const singleValue = { error: 'Enter one value' };
const optionalText = (max: number) =>
  z
    .string(singleValue)
    .trim()
    .max(max, `Use at most ${max.toLocaleString('en-US')} characters`)
    .default('')
    .transform((value) => (value === '' ? null : value));
const optionalLine = (max: number) =>
  z
    .string(singleValue)
    .default('')
    .transform(cleanLine)
    .pipe(z.string().max(max, `Use at most ${max} characters`))
    .transform((value) => (value === '' ? null : value));
const checkbox = z
  .literal('on', { error: 'Tick or untick the box' })
  .optional()
  .transform((value) => value === 'on');

const schema = z.strictObject({
  title: z
    .string({ error: 'Enter a title' })
    .trim()
    .min(1, 'Enter a title')
    .max(200, 'Use at most 200 characters'),
  descriptionMd: optionalText(10_000),
  startsAt: z.string({ error: 'Enter a start date and time' }),
  endsAt: z.string(singleValue).default(''),
  timezone: z.string({ error: 'Choose a time zone' }).refine(isTimeZone, 'Choose a time zone'),
  venueName: optionalText(200),
  address: optionalText(500),
  mapUrlOverride: optionalText(2000).refine((value) => value === null || isWebLink(value), {
    error: 'Enter a full link that starts with https://',
  }),
  addressAfterYes: checkbox,
  rsvpDeadlineAt: z.string(singleValue).default(''),
  rsvpLocked: checkbox,
  allowRsvpEdits: checkbox,
  offerMaybe: checkbox,
  yesLabel: optionalLine(60),
  maybeLabel: optionalLine(60),
  noLabel: optionalLine(60),
  maxHeadcount: z
    .string(singleValue)
    .trim()
    .regex(/^\d{0,5}$/, 'Enter a whole number')
    .default('')
    .transform((value) => (value === '' ? null : Number(value)))
    .refine(
      (value) => value === null || (value >= 1 && value <= MAX_HEADCOUNT),
      `Enter a number from 1 to ${MAX_HEADCOUNT.toLocaleString('en-US')}`,
    ),
  defaultPlusOnes: z
    .string({ error: 'Enter a number' })
    .regex(/^\d{1,3}$/, 'Enter a whole number')
    .transform(Number)
    .refine((value) => value <= MAX_PLUS_ONES, `Enter a number from 0 to ${MAX_PLUS_ONES}`),
  plusOneNames: z.enum(PLUS_ONE_NAMES, { error: 'Choose one of the options' }),
  guestListVisibility: z.enum(GUEST_LIST_VISIBILITIES, { error: 'Choose one of the options' }),
});

/** Checks a submitted party form, without its _csrf and updatedAt fields. */
export function parsePartyForm(body: unknown): ParsedPartyForm {
  const result = schema.safeParse(body);
  const errors: FormErrors = {};
  for (const issue of result.error?.issues ?? []) {
    const field = issue.code === 'unrecognized_keys' ? 'form' : String(issue.path[0] ?? 'form');
    errors[field] ??= field === 'form' ? 'The form has fields it should not have' : issue.message;
  }

  // Times depend on the zone, so they are read here rather than in the schema. That also
  // means a mistake elsewhere on the form does not hide a mistake in a time.
  const submitted = (typeof body === 'object' && body !== null ? body : {}) as Record<
    string,
    unknown
  >;
  const { timezone } = submitted;
  // With no valid zone, UTC still catches a time that could not exist anywhere.
  const zone = typeof timezone === 'string' && isTimeZone(timezone) ? timezone : 'UTC';
  const readTime = (field: string): Date | null => {
    const value = submitted[field];
    if (typeof value !== 'string' || value === '') return null;
    const time = localToUtc(value, zone);
    if (time === null) errors[field] ??= 'Enter a date and time that exists in this time zone';
    return time;
  };
  if (submitted['startsAt'] === '') errors['startsAt'] = 'Enter a start date and time';
  const startsAt = readTime('startsAt');
  const endsAt = readTime('endsAt');
  const rsvpDeadlineAt = readTime('rsvpDeadlineAt');
  if (startsAt && endsAt && endsAt <= startsAt)
    errors['endsAt'] = 'The end must be after the start';

  if (!result.success || startsAt === null || Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, details: { ...result.data, startsAt, endsAt, rsvpDeadlineAt } };
}

function isWebLink(value: string): boolean {
  return /^https?:\/\//i.test(value) && URL.canParse(value);
}

/** What the form's inputs show for a party. Unticked boxes are left out, as browsers do. */
export function partyFormValues(details: PartyDetails): Record<string, string> {
  const local = (at: Date | null) => (at === null ? '' : utcToLocal(at, details.timezone));
  return {
    title: details.title,
    descriptionMd: details.descriptionMd ?? '',
    startsAt: local(details.startsAt),
    endsAt: local(details.endsAt),
    timezone: details.timezone,
    venueName: details.venueName ?? '',
    address: details.address ?? '',
    mapUrlOverride: details.mapUrlOverride ?? '',
    ...(details.addressAfterYes ? { addressAfterYes: 'on' } : {}),
    rsvpDeadlineAt: local(details.rsvpDeadlineAt),
    ...(details.rsvpLocked ? { rsvpLocked: 'on' } : {}),
    ...(details.allowRsvpEdits ? { allowRsvpEdits: 'on' } : {}),
    ...(details.offerMaybe ? { offerMaybe: 'on' } : {}),
    yesLabel: details.yesLabel ?? '',
    maybeLabel: details.maybeLabel ?? '',
    noLabel: details.noLabel ?? '',
    maxHeadcount: details.maxHeadcount === null ? '' : String(details.maxHeadcount),
    defaultPlusOnes: String(details.defaultPlusOnes),
    plusOneNames: details.plusOneNames,
    guestListVisibility: details.guestListVisibility,
  };
}
