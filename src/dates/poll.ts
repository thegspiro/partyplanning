import { localToUtc, whenText } from '../party-time.ts';
import type { FieldErrors } from '../http/forms.ts';

export const DATE_ANSWERS = { yes: 'Yes', if_needed: 'If needed', no: 'No' } as const;
export type DateAnswer = keyof typeof DATE_ANSWERS;

export const MIN_DATES = 2;
export const MAX_DATES = 10;

/** A date guests can vote on, in UTC. */
export interface DateOption {
  id: number;
  startsAt: Date;
  endsAt: Date | null;
}

export interface DateVote {
  inviteId: number;
  optionId: number;
  answer: DateAnswer;
}

export type NewDate = Pick<DateOption, 'startsAt' | 'endsAt'>;

/** Reads the form that suggests a date. Its times are in the party's zone. */
export function parseDate(
  { startsAt: start, endsAt: end = '' }: Record<string, unknown>,
  zone: string,
  existing: readonly NewDate[],
  now: Date,
): { ok: true; date: NewDate } | { ok: false; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const read = (field: string, value: unknown) => {
    const time = typeof value === 'string' ? localToUtc(value, zone) : null;
    if (time === null) errors[field] = 'Enter a date and time that exists in this time zone.';
    return time;
  };
  const startsAt = read('startsAt', start);
  const endsAt = end === '' ? null : read('endsAt', end);
  if (startsAt && startsAt <= now) errors['startsAt'] = 'Choose a date that is still to come.';
  if (startsAt && endsAt && endsAt <= startsAt) {
    errors['endsAt'] = 'The end must be after the start.';
  }
  if (
    existing.some(
      (date) =>
        date.startsAt.getTime() === startsAt?.getTime() &&
        date.endsAt?.getTime() === endsAt?.getTime(),
    )
  ) {
    errors['startsAt'] ??= 'This date is already on the list.';
  }
  if (startsAt === null || Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, date: { startsAt, endsAt } };
}

export const voteField = ({ id }: Pick<DateOption, 'id'>) => `date_${id}`;

/** Reads a guest's votes. Every date on the list now needs one; dates taken off it are ignored. */
export function parseVotes(
  options: readonly DateOption[],
  body: Record<string, unknown>,
): { ok: true; votes: Map<number, DateAnswer> } | { ok: false; errors: Record<string, string> } {
  const votes = new Map<number, DateAnswer>();
  const errors: Record<string, string> = {};
  for (const option of options) {
    const answer = body[voteField(option)];
    if (typeof answer === 'string' && Object.hasOwn(DATE_ANSWERS, answer)) {
      votes.set(option.id, answer as DateAnswer);
    } else {
      errors[voteField(option)] = 'Choose one of these.';
    }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, votes };
}

export interface DateResult {
  id: number;
  when: string;
  isPast: boolean;
  /** Names of the invites that gave each answer. */
  names: Record<DateAnswer, string[]>;
  /** Suits the most guests, or shares that place. */
  isBest: boolean;
}

/** How each date is doing among these invites, in date order. */
export function dateResults(
  options: readonly DateOption[],
  votes: readonly DateVote[],
  invites: readonly { id: number; name: string }[],
  zone: string,
  now: Date,
): DateResult[] {
  const names = new Map(invites.map(({ id, name }) => [id, name]));
  const results = options.map((option) => {
    const by: DateResult['names'] = { yes: [], if_needed: [], no: [] };
    for (const { optionId, inviteId, answer } of votes) {
      const name = names.get(inviteId);
      if (optionId === option.id && name !== undefined) by[answer].push(name);
    }
    return {
      id: option.id,
      when: whenText(option.startsAt, option.endsAt, zone),
      isPast: option.startsAt <= now,
      names: by,
      // Who can come counts first, then who can come easily.
      score: (by.yes.length + by.if_needed.length) * (invites.length + 1) + by.yes.length,
    };
  });
  const best = Math.max(0, ...results.map(({ score }) => score));
  return results.map(({ score, ...result }) => ({
    ...result,
    isBest: score > 0 && score === best,
  }));
}
