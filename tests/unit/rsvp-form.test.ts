import { describe, expect, test } from 'vitest';
import type { RsvpField } from '../../src/rsvp/fields.ts';
import {
  formFingerprint,
  offeredReplies,
  parseRsvpForm,
  rsvpClosed,
  rsvpFormValues,
  type RsvpContent,
  type RsvpFormSpec,
} from '../../src/rsvp/form.ts';

function field(id: number, key: string, changes: Partial<RsvpField> = {}): RsvpField {
  return {
    id,
    key,
    label: key,
    helpText: null,
    type: 'text',
    options: {},
    required: false,
    scope: 'each_attendee',
    purpose: 'question',
    isBuiltin: false,
    isHidden: false,
    ...changes,
  };
}

const spec: RsvpFormSpec = {
  members: [
    { contactId: 11, name: 'Ana' },
    { contactId: 12, name: 'Ben' },
  ],
  replies: offeredReplies({ offerMaybe: true, yesLabel: null, maybeLabel: null, noLabel: null }),
  plusOnes: 2,
  plusOneNames: 'optional',
  guestListVisibility: 'opted_in_names',
  fields: [field(1, 'diet'), field(2, 'parking', { type: 'yes_no', scope: 'invite' })],
};
const single: RsvpFormSpec = { ...spec, members: spec.members.slice(0, 1) };

function content(form: RsvpFormSpec, values: Record<string, unknown>, before?: RsvpContent) {
  const parsed = parseRsvpForm(form, values, before);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.content;
}

function errors(form: RsvpFormSpec, values: Record<string, unknown>) {
  const parsed = parseRsvpForm(form, values);
  return parsed.ok ? {} : parsed.errors;
}

describe('who is coming', () => {
  test('one invited person comes by saying yes', () => {
    const { attendees } = content(single, { response: 'yes', q_diet_m1: 'Vegan' });
    expect(attendees).toEqual([
      { contactId: 11, name: null, attending: true, answers: { 1: 'Vegan' } },
    ]);
  });

  test('a household says who comes, and answers of the others are dropped', () => {
    const saved = content(spec, {
      response: 'yes',
      coming_m2: 'on',
      q_diet_m1: 'left over',
      q_diet_m2: 'Nuts',
      q_parking: 'no',
    });
    expect(saved.attendees).toEqual([
      { contactId: 11, name: null, attending: false, answers: {} },
      { contactId: 12, name: null, attending: true, answers: { 1: 'Nuts' } },
    ]);
    expect(saved.answers).toEqual({ 2: false });
  });

  test('a household that says yes has to say who', () => {
    expect(errors(spec, { response: 'maybe' })).toHaveProperty('coming');
  });

  test('no means nobody, whatever else was filled in', () => {
    const saved = content(spec, {
      response: 'no',
      coming_m1: 'on',
      coming_g1: 'on',
      q_parking: 'yes',
    });
    expect(saved.attendees.every((attendee) => !attendee.attending)).toBe(true);
    expect(saved.attendees).toHaveLength(2);
    expect(saved.answers).toEqual({});
  });

  test('a reply is needed', () => {
    expect(errors(spec, {})).toHaveProperty('response');
    expect(errors(spec, { response: 'perhaps' })).toHaveProperty('response');
  });
});

describe('plus-ones', () => {
  const yes = { response: 'yes', coming_m1: 'on' };

  test('are saved with their names and answers', () => {
    const { attendees } = content(spec, {
      ...yes,
      coming_g2: 'on',
      name_g2: ' Cy  Li ',
      q_diet_g2: 'x',
    });
    expect(attendees[2]).toEqual({
      contactId: null,
      name: 'Cy Li',
      attending: true,
      answers: { 1: 'x' },
    });
    expect(attendees).toHaveLength(3);
  });

  test('need a name only when the party requires it', () => {
    const guest = { ...yes, coming_g1: 'on' };
    expect(errors(spec, guest)).toEqual({});
    expect(errors({ ...spec, plusOneNames: 'required' }, guest)).toHaveProperty('name_g1');
  });

  test('beyond the allowed number are refused', () => {
    expect(errors(spec, { ...yes, coming_g3: 'on' })).toHaveProperty('form');
    const counted: RsvpFormSpec = { ...spec, plusOneNames: 'count_only' };
    expect(errors(counted, { ...yes, plus_ones: '3' })).toHaveProperty('plus_ones');
    expect(errors(counted, { ...yes, plus_ones: '-1' })).toHaveProperty('plus_ones');
  });

  test('can be only counted, and still answer questions', () => {
    const counted: RsvpFormSpec = { ...spec, plusOneNames: 'count_only' };
    const { attendees } = content(counted, {
      ...yes,
      plus_ones: '1',
      q_diet_g1: 'Milk',
      q_diet_g2: 'no',
    });
    expect(attendees.slice(2)).toEqual([
      { contactId: null, name: null, attending: true, answers: { 1: 'Milk' } },
    ]);
  });
});

test('required questions are asked only of people who are coming', () => {
  const form = { ...spec, fields: [field(1, 'meal', { required: true })] };
  expect(Object.keys(errors(form, { response: 'yes', coming_m1: 'on' }))).toEqual(['q_meal_m1']);
  expect(errors(form, { response: 'no' })).toEqual({});
});

test('repeated and oversized values are refused', () => {
  const yes = { response: 'yes', coming_m1: 'on' };
  expect(errors(spec, { ...yes, message: ['a', 'b'] })).toHaveProperty('message');
  expect(errors(spec, { ...yes, message: 'a'.repeat(2001) })).toHaveProperty('message');
  expect(errors(spec, { ...yes, q_diet_m1: ['a', 'b'] })).toHaveProperty('q_diet_m1');
});

test('a saved RSVP fills the form in with what was sent', () => {
  const values = {
    response: 'maybe',
    announce: 'on',
    message: 'Hi',
    coming_m1: 'on',
    q_diet_m1: 'Vegan',
    coming_g1: 'on',
    name_g1: 'Cy',
    q_parking: 'yes',
    plus_ones: '1',
  };
  expect(rsvpFormValues(spec, content(spec, values))).toEqual(values);
});

describe('what the form does not ask', () => {
  const asked = { ...spec, fields: [...spec.fields, field(3, 'song')] };
  const before = content(asked, {
    response: 'yes',
    announce: 'on',
    coming_m1: 'on',
    q_song_m1: 'Waterloo',
    coming_g1: 'on',
    name_g1: 'Cy',
    q_song_g1: 'Hello',
  });

  test('keeps answers to hidden questions and the choice to be listed', () => {
    const form: RsvpFormSpec = { ...spec, guestListVisibility: 'hidden' };
    const next = { response: 'yes', coming_m1: 'on', coming_g1: 'on', name_g1: 'Cy' };
    const saved = content(form, next, before);
    expect(saved.announce).toBe(true);
    expect(saved.attendees.map(({ answers }) => answers)).toEqual([
      { 3: 'Waterloo' },
      {},
      { 3: 'Hello' },
    ]);
  });

  test('does not give a hidden answer to a different plus-one', () => {
    const next = { response: 'yes', coming_m1: 'on', coming_g1: 'on', name_g1: 'Di' };
    expect(content(spec, next, before).attendees[2]?.answers).toEqual({});
  });
});

test('the fingerprint changes with the people, the limit and the questions, not with labels', () => {
  const original = formFingerprint(spec);
  expect(
    formFingerprint({
      ...spec,
      fields: [field(1, 'diet', { label: 'New' }), ...spec.fields.slice(1)],
    }),
  ).toBe(original);
  expect(formFingerprint(single)).not.toBe(original);
  expect(formFingerprint({ ...spec, plusOnes: 1 })).not.toBe(original);
  expect(formFingerprint({ ...spec, fields: spec.fields.slice(1) })).not.toBe(original);
});

describe('rsvpClosed', () => {
  const deadline = new Date('2027-07-01T16:00:00Z');
  const open = {
    dateVoteOpen: false,
    rsvpLocked: false,
    rsvpDeadlineAt: deadline,
    allowRsvpEdits: true,
  };
  const before = new Date(deadline.getTime() - 1);

  test('closes exactly at the deadline', () => {
    expect(rsvpClosed(open, true, before)).toBeNull();
    expect(rsvpClosed(open, false, deadline)).toBe('deadline');
    expect(rsvpClosed({ ...open, rsvpDeadlineAt: null }, true, deadline)).toBeNull();
  });

  test('a lock closes at once, and without edits the first reply is final', () => {
    expect(rsvpClosed({ ...open, rsvpLocked: true }, false, before)).toBe('locked');
    expect(rsvpClosed({ ...open, dateVoteOpen: true }, false, before)).toBe('voting');
    expect(rsvpClosed({ ...open, allowRsvpEdits: false }, false, before)).toBeNull();
    expect(rsvpClosed({ ...open, allowRsvpEdits: false }, true, before)).toBe('final');
  });
});
