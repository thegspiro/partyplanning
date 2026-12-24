import { z } from 'zod';
import { cleanLine, cleanText, optionalText, type FieldErrors } from '../http/forms.ts';

export const FIELD_TYPES = [
  'text',
  'textarea',
  'select',
  'multiselect',
  'checkbox',
  'number',
  'yes_no',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const FIELD_SCOPES = ['invite', 'each_attendee'] as const;

export interface FieldOptions {
  /** For select and multiselect. */
  choices?: string[];
  /** For number. */
  min?: number;
  max?: number;
  /** For menu courses: whether guests choose, once there are two choices. */
  ask?: boolean;
}

/** What an admin can change about a question later. Its type and scope are fixed. */
export interface FieldSettings {
  label: string;
  helpText: string | null;
  required: boolean;
  options: FieldOptions;
}

export interface NewField extends FieldSettings {
  type: FieldType;
  scope: (typeof FIELD_SCOPES)[number];
}

export interface RsvpField extends NewField {
  id: number;
  /** Names the question's inputs on the form. Never changes. */
  key: string;
  /** Courses and the potluck question are set up on the Food page. */
  purpose: 'course' | 'potluck' | 'question';
  isBuiltin: boolean;
  isHidden: boolean;
}

/** New parties start with these. Keep in step with migration 0033. */
export const BUILTIN_FIELDS = [
  { key: 'dietary', label: 'Food allergies or dietary needs' },
  { key: 'accessibility', label: 'Accessibility needs' },
] as const;

export type AnswerValue = string | string[] | number | boolean;

export function formatAnswer(value: AnswerValue): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return Array.isArray(value) ? value.join(', ') : String(value);
}

const TEXT_LIMITS = { text: 500, textarea: 2000 } as const;
const NUMBER = /^-?\d{1,9}(\.\d{1,2})?$/;

type ParsedAnswer = { value: AnswerValue | null } | { error: string };

/** Checks what was submitted for one question. A null value means it was left blank. */
export function parseAnswer(field: RsvpField, submitted: unknown): ParsedAnswer {
  const result = readAnswer(field, submitted ?? '');
  if ('error' in result || !field.required) return result;
  // A required box has to be ticked, for example to accept the house rules.
  if (field.type === 'checkbox' && result.value !== true) return { error: 'Tick this box' };
  return result.value === null ? { error: 'Answer this question' } : result;
}

function readAnswer(field: RsvpField, submitted: unknown): ParsedAnswer {
  const { type, options } = field;
  if (type === 'multiselect') {
    const chosen = [submitted].flat().filter((choice) => choice !== '');
    if (!chosen.every((choice) => isChoice(options, choice))) return { error: 'Choose again' };
    return { value: chosen.length === 0 ? null : [...new Set(chosen as string[])] };
  }
  if (typeof submitted !== 'string') return { error: 'Give one answer' };
  switch (type) {
    case 'text':
    case 'textarea': {
      const text = type === 'text' ? cleanLine(submitted) : cleanText(submitted);
      const limit = TEXT_LIMITS[type];
      if (text.length > limit) return { error: `Use at most ${limit} characters` };
      return { value: text === '' ? null : text };
    }
    case 'select':
      if (submitted === '') return { value: null };
      return isChoice(options, submitted) ? { value: submitted } : { error: 'Choose again' };
    case 'checkbox':
      if (submitted !== '' && submitted !== 'on') return { error: 'Tick or untick the box' };
      return { value: submitted === 'on' };
    case 'yes_no':
      if (submitted === '') return { value: null };
      if (submitted !== 'yes' && submitted !== 'no') return { error: 'Choose yes or no' };
      return { value: submitted === 'yes' };
    case 'number':
      return readNumber(options, submitted.trim());
  }
}

function isChoice({ choices = [] }: FieldOptions, value: unknown): boolean {
  return typeof value === 'string' && choices.includes(value);
}

function readNumber({ min, max }: FieldOptions, text: string): ParsedAnswer {
  if (text === '') return { value: null };
  if (!NUMBER.test(text)) return { error: 'Enter a number' };
  const value = Number(text);
  if (min !== undefined && value < min) return { error: `Enter ${min} or more` };
  if (max !== undefined && value > max) return { error: `Enter ${max} or less` };
  return { value };
}

export const MAX_CHOICES = 50;
export const MAX_CHOICE_LENGTH = 200;

const optionalNumber = z
  .string()
  .trim()
  .default('')
  .refine((text) => text === '' || NUMBER.test(text), 'Enter a number.')
  .transform((text) => (text === '' ? undefined : Number(text)));

const settings = {
  label: optionalText(200, cleanLine).pipe(z.string({ error: 'Enter the question.' })),
  helpText: optionalText(500, cleanLine),
  required: z
    .literal('on')
    .optional()
    .transform((value) => value === 'on'),
  choices: z
    .string()
    .default('')
    .transform((text) => [...new Set(text.split('\n').map(cleanLine))].filter(Boolean))
    .pipe(
      z
        .array(
          z.string().max(MAX_CHOICE_LENGTH, `Use at most ${MAX_CHOICE_LENGTH} characters each.`),
        )
        .max(MAX_CHOICES, `Use at most ${MAX_CHOICES} choices.`),
    ),
  min: optionalNumber,
  max: optionalNumber,
};
const settingsForm = z.strictObject(settings);
const kindForm = z.object({
  type: z.enum(FIELD_TYPES, { error: 'Choose a kind of answer.' }),
  scope: z.enum(FIELD_SCOPES, { error: 'Choose who answers.' }),
});

type Parsed<T> = { ok: true; field: T } | { ok: false; errors: FieldErrors };

/** Checks the admin's form for a question whose type is already known. */
export function parseFieldSettings(
  type: FieldType,
  submitted: Record<string, unknown>,
): Parsed<FieldSettings> {
  const result = settingsForm.safeParse(submitted);
  const errors: FieldErrors = {};
  for (const { code, path, message } of result.error?.issues ?? []) {
    if (code === 'unrecognized_keys') errors['form'] ??= 'The form has fields it should not have.';
    else errors[String(path[0] ?? 'form')] ??= message;
  }
  if (!result.success) return { ok: false, errors };

  const { choices, min, max, ...rest } = result.data;
  const options: FieldOptions = {};
  if (type === 'select' || type === 'multiselect') {
    if (choices.length < 2) errors['choices'] = 'Enter at least two choices, one on each line.';
    options.choices = choices;
  }
  if (type === 'number') {
    if (min !== undefined && max !== undefined && min > max) {
      errors['max'] = 'The highest number must not be below the lowest.';
    }
    if (min !== undefined) options.min = min;
    if (max !== undefined) options.max = max;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, field: { ...rest, options } };
}

/** Checks the admin's form for a new question. */
export function parseNewField({ type, scope, ...rest }: Record<string, unknown>): Parsed<NewField> {
  const kind = kindForm.safeParse({ type, scope });
  const parsed = parseFieldSettings(kind.data?.type ?? 'text', rest);
  if (kind.success && parsed.ok) return { ok: true, field: { ...parsed.field, ...kind.data } };
  const errors: FieldErrors = parsed.ok ? {} : parsed.errors;
  for (const { path, message } of kind.error?.issues ?? []) errors[String(path[0])] ??= message;
  return { ok: false, errors };
}
