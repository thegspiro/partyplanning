import { describe, expect, test } from 'vitest';
import {
  formatAnswer,
  parseAnswer,
  parseFieldSettings,
  parseNewField,
  type FieldOptions,
  type FieldType,
  type RsvpField,
} from '../../src/rsvp/fields.ts';

function ask(type: FieldType, submitted: unknown, options: FieldOptions = {}, required = false) {
  const field: RsvpField = {
    id: 1,
    key: 'k',
    label: 'Question',
    helpText: null,
    type,
    options,
    required,
    scope: 'invite',
    purpose: 'question',
    isBuiltin: false,
    isHidden: false,
  };
  return parseAnswer(field, submitted);
}

const choices = { choices: ['Beef', 'Tofu'] };

describe('parseAnswer', () => {
  test.each<[FieldType, unknown, FieldOptions, unknown]>([
    ['text', ' a  b ', {}, 'a b'],
    ['textarea', 'a\r\nb ', {}, 'a\nb'],
    ['text', '', {}, null],
    ['select', 'Tofu', choices, 'Tofu'],
    ['multiselect', 'Tofu', choices, ['Tofu']],
    ['multiselect', ['Beef', 'Tofu', 'Beef'], choices, ['Beef', 'Tofu']],
    ['multiselect', undefined, choices, null],
    ['checkbox', 'on', {}, true],
    ['checkbox', undefined, {}, false],
    ['number', ' 2.5 ', { min: 0, max: 3 }, 2.5],
    ['yes_no', 'no', {}, false],
    ['yes_no', undefined, {}, null],
  ])('%s %j', (type, submitted, options, value) => {
    expect(ask(type, submitted, options)).toEqual({ value });
  });

  test.each<[FieldType, unknown, FieldOptions]>([
    ['text', 'a'.repeat(501), {}],
    ['textarea', 'a'.repeat(2001), {}],
    ['text', ['a', 'b'], {}],
    ['select', 'Fish', choices],
    ['multiselect', ['Beef', 'Fish'], choices],
    ['checkbox', 'yes', {}],
    ['number', '1e5', {}],
    ['number', '4', { max: 3 }],
    ['number', '-1', { min: 0 }],
    ['yes_no', 'maybe', {}],
  ])('refuses %s %j', (type, submitted, options) => {
    expect(ask(type, submitted, options)).toHaveProperty('error');
  });

  test('a required question needs an answer, and no counts as one', () => {
    expect(ask('text', ' ', {}, true)).toHaveProperty('error');
    expect(ask('checkbox', undefined, {}, true)).toHaveProperty('error');
    expect(ask('yes_no', 'no', {}, true)).toEqual({ value: false });
  });
});

test('formatAnswer', () => {
  expect([true, ['a', 'b'], 0, 'x'].map(formatAnswer)).toEqual(['Yes', 'a, b', '0', 'x']);
});

describe('question forms', () => {
  const base = { label: 'Meal', type: 'select', scope: 'each_attendee' };

  test('reads choices from lines', () => {
    expect(parseNewField({ ...base, choices: 'Beef\r\n\r\n Tofu \nBeef', required: 'on' })).toEqual(
      {
        ok: true,
        field: {
          label: 'Meal',
          helpText: null,
          required: true,
          type: 'select',
          scope: 'each_attendee',
          options: { choices: ['Beef', 'Tofu'] },
        },
      },
    );
  });

  test('ignores options of other kinds', () => {
    expect(parseFieldSettings('text', { label: 'Song', choices: 'a\nb', min: '1' })).toMatchObject({
      field: { options: {} },
    });
  });

  test.each([
    [{ ...base, choices: 'Only one' }, 'choices'],
    [{ ...base, label: ' ' }, 'label'],
    [{ ...base, type: 'date' }, 'type'],
    [{ ...base, type: 'number', min: '5', max: '1' }, 'max'],
    [{ ...base, type: 'number', min: 'x' }, 'min'],
    [{ ...base, extra: '1' }, 'form'],
  ])('%j is refused at %s', (submitted, name) => {
    const parsed = parseNewField(submitted);
    expect(parsed.ok ? {} : parsed.errors).toHaveProperty(name);
  });
});
