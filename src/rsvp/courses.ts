import { cleanLine, type FieldErrors } from '../http/forms.ts';
import type { Party } from '../parties/party.ts';
import { MAX_CHOICE_LENGTH, MAX_CHOICES, type FieldSettings, type RsvpField } from './fields.ts';
import type { Rsvp } from './repository.ts';

const KIDS = ' (kids)';
const MAX_NAME_LENGTH = 200;

export type ParsedCourse = { ok: true; course: FieldSettings } | { ok: false; errors: FieldErrors };

/** Guests are asked only when the admin wants it and there is something to choose between. */
export function courseIsAsked({ options }: Pick<FieldSettings, 'options'>): boolean {
  return options.ask === true && (options.choices?.length ?? 0) > 1;
}

const lines = (value: unknown) =>
  typeof value === 'string' ? value.split('\n').map(cleanLine).filter(Boolean) : [];

/** Checks the admin's form for a menu course, without its _csrf field. */
export function parseCourse(submitted: Record<string, unknown>): ParsedCourse {
  const errors: FieldErrors = {};
  const { name, choices: typed, kids, ask, required, ...rest } = submitted;
  const boxes = [ask, required].every((box) => box === undefined || box === 'on');
  const texts = [name, typed, kids].every((text) => text === undefined || typeof text === 'string');
  if (Object.keys(rest).length > 0 || !boxes || !texts) {
    errors['form'] = 'The form has fields it should not have.';
  }

  const label = typeof name === 'string' ? cleanLine(name) : '';
  if (label === '') errors['name'] = 'Enter the name of the course.';
  if (label.length > MAX_NAME_LENGTH) errors['name'] = `Use at most ${MAX_NAME_LENGTH} characters.`;

  const kidsChoices = lines(kids).map((choice) =>
    choice.endsWith(KIDS) ? choice : `${choice}${KIDS}`,
  );
  const choices = [...new Set([...lines(typed), ...kidsChoices])];
  if (choices.length > MAX_CHOICES) errors['choices'] = `Use at most ${MAX_CHOICES} options.`;
  for (const [field, list] of [
    ['choices', lines(typed)],
    ['kids', kidsChoices],
  ] as const) {
    if (list.some((choice) => choice.length > MAX_CHOICE_LENGTH)) {
      errors[field] = `Use at most ${MAX_CHOICE_LENGTH} characters for each option.`;
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    course: {
      label,
      helpText: null,
      required: required === 'on',
      options: { choices, ask: ask === 'on' },
    },
  };
}

/** What the form's inputs show for a saved course. */
export function courseValues({ label, required, options }: FieldSettings): Record<string, string> {
  const { choices = [], ask } = options;
  const isKids = (choice: string) => choice.endsWith(KIDS);
  return {
    name: label,
    choices: choices.filter((choice) => !isKids(choice)).join('\n'),
    kids: choices
      .filter(isKids)
      .map((choice) => choice.slice(0, -KIDS.length))
      .join('\n'),
    ...(ask ? { ask: 'on' } : {}),
    ...(required ? { required: 'on' } : {}),
  };
}

export interface CourseTotal {
  name: string;
  options: { name: string; yes: number; maybe: number; offered: boolean }[];
  /** People coming, or maybe coming, who have not chosen. */
  unanswered: number;
}

/** How many of each option to order, for the courses guests choose from. */
export function courseTotals(
  fields: readonly RsvpField[],
  rsvps: readonly Pick<Rsvp, 'response' | 'attendees'>[],
): CourseTotal[] {
  return fields
    .filter((field) => field.purpose === 'course' && !field.isHidden)
    .map(({ id, label, options: { choices = [] } }) => {
      const options = new Map(
        choices.map((name) => [name, { name, yes: 0, maybe: 0, offered: true }]),
      );
      let unanswered = 0;
      for (const { response, attendees } of rsvps) {
        if (response === 'no') continue;
        for (const { attending, answers } of attendees) {
          if (!attending) continue;
          const answer = answers[id];
          if (typeof answer !== 'string') {
            unanswered += 1;
            continue;
          }
          const option = options.get(answer) ?? { name: answer, yes: 0, maybe: 0, offered: false };
          option[response] += 1;
          options.set(answer, option);
        }
      }
      return { name: label, options: [...options.values()], unanswered };
    });
}

export interface Dish {
  text: string;
  /** Who is bringing it, or null when guests may not know. */
  by: string | null;
}

export interface FoodView {
  serving: string | null;
  menu: { name: string; options: string[] }[];
  dishes: Dish[];
}

const SERVING_TEXTS: Record<NonNullable<Party['servingStyle']>, string> = {
  plated: 'A plated meal.',
  buffet: 'A buffet.',
  potluck: 'A potluck.',
  mixed: 'Some food is served, and guests bring some too.',
};

/** What the party page says about food, or null when there is nothing to say. */
export function foodView(
  party: Pick<Party, 'servingStyle'>,
  fields: readonly RsvpField[],
  dishes: Dish[] = [],
): FoodView | null {
  const serving = party.servingStyle && SERVING_TEXTS[party.servingStyle];
  const menu = fields
    .filter(({ purpose }) => purpose === 'course')
    .map(({ label, options }) => ({ name: label, options: options.choices ?? [] }))
    .filter(({ options }) => options.length > 0);
  if (serving === null && menu.length === 0 && dishes.length === 0) return null;
  return { serving, menu, dishes };
}
