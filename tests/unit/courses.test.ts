import { describe, expect, test } from 'vitest';
import {
  courseIsAsked,
  courseTotals,
  courseValues,
  foodView,
  parseCourse,
} from '../../src/rsvp/courses.ts';
import type { FieldOptions, RsvpField } from '../../src/rsvp/fields.ts';
import type { Attendee, RsvpResponse } from '../../src/rsvp/form.ts';

function course(id: number, label: string, options: FieldOptions): RsvpField {
  return {
    id,
    key: `c${id}`,
    label,
    helpText: null,
    type: 'select',
    options,
    required: true,
    scope: 'each_attendee',
    purpose: 'course',
    isBuiltin: false,
    isHidden: !courseIsAsked({ options }),
  };
}

function parsed(submitted: Record<string, unknown>) {
  const result = parseCourse(submitted);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.course;
}

describe('parseCourse', () => {
  test('reads options and kids’ options, and shows them the same way again', () => {
    const form = {
      name: ' Main ',
      choices: 'Salmon\r\n\r\nMushroom  pie\nSalmon',
      kids: 'Pasta\nToast (kids)',
      ask: 'on',
      required: 'on',
    };
    const saved = parsed(form);
    expect(saved).toEqual({
      label: 'Main',
      helpText: null,
      required: true,
      options: {
        choices: ['Salmon', 'Mushroom pie', 'Pasta (kids)', 'Toast (kids)'],
        ask: true,
      },
    });
    expect(courseValues(saved)).toEqual({
      name: 'Main',
      choices: 'Salmon\nMushroom pie',
      kids: 'Pasta\nToast',
      ask: 'on',
      required: 'on',
    });
  });

  test.each([
    ['name', { name: ' ' }],
    ['name', { name: 'x'.repeat(201) }],
    ['choices', { name: 'Main', choices: 'x'.repeat(201) }],
    ['kids', { name: 'Main', kids: 'x'.repeat(195) }],
    [
      'choices',
      { name: 'Main', choices: Array.from({ length: 51 }, (_, i) => `n${i}`).join('\n') },
    ],
    ['form', { name: 'Main', other: 'x' }],
    ['form', { name: 'Main', choices: ['a', 'b'] }],
  ])('refuses a bad %s', (field, submitted) => {
    const result = parseCourse(submitted);
    expect(result.ok ? {} : result.errors).toHaveProperty(field);
  });
});

test.each([
  [true, ['A', 'B'], true],
  [true, ['A'], false],
  [true, [], false],
  [false, ['A', 'B'], false],
])('a course set to ask=%j with options %j is asked: %j', (ask, choices, asked) => {
  expect(courseIsAsked({ options: { ask, choices } })).toBe(asked);
});

describe('courseTotals', () => {
  const main = course(1, 'Main', { choices: ['Salmon', 'Pie'], ask: true });
  const reply = (response: RsvpResponse, ...answers: (string | null)[]) => ({
    response,
    attendees: answers.map((answer): Attendee => ({
      contactId: null,
      name: null,
      attending: response !== 'no',
      answers: answer === null ? {} : { 1: answer },
    })),
  });

  test('counts each option, renamed ones too, and who has not chosen', () => {
    const replies = [
      reply('yes', 'Salmon', 'Salmon', null),
      reply('maybe', 'Pie'),
      reply('yes', 'Beef'),
      reply('no', 'Salmon'),
    ];
    expect(courseTotals([main], replies)).toEqual([
      {
        name: 'Main',
        options: [
          { name: 'Salmon', yes: 2, maybe: 0, offered: true },
          { name: 'Pie', yes: 0, maybe: 1, offered: true },
          { name: 'Beef', yes: 1, maybe: 0, offered: false },
        ],
        unanswered: 1,
      },
    ]);
  });

  test('leaves out courses nobody is asked about', () => {
    expect(courseTotals([course(2, 'Dessert', { choices: ['Cake'], ask: true })], [])).toEqual([]);
  });
});

test('foodView lists courses with options, and is null with nothing to say', () => {
  const empty = course(1, 'Starter', { choices: [], ask: true });
  const cake = course(2, 'Dessert', { choices: ['Cake'], ask: true });
  expect(foodView({ servingStyle: null }, [empty])).toBeNull();
  expect(foodView({ servingStyle: 'plated' }, [empty, cake])).toEqual({
    serving: 'A plated meal.',
    menu: [{ name: 'Dessert', options: ['Cake'] }],
    dishes: [],
  });
});
