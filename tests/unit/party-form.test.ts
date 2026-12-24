import { describe, expect, test } from 'vitest';
import { parsePartyForm, partyFormValues } from '../../src/parties/party-form.ts';

const minimal = {
  title: ' Summer party ',
  startsAt: '2027-07-15T19:00',
  timezone: 'America/New_York',
  defaultPlusOnes: '0',
  plusOneNames: 'optional',
  guestListVisibility: 'hidden',
};

function errorsFor(changes: Record<string, unknown>) {
  const result = parsePartyForm({ ...minimal, ...changes });
  return result.ok ? {} : result.errors;
}

function detailsFor(changes: Record<string, unknown>) {
  const result = parsePartyForm({ ...minimal, ...changes });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.details;
}

describe('parsePartyForm', () => {
  test('reads the smallest valid form; blank fields and unticked boxes count as empty', () => {
    expect(detailsFor({ endsAt: '', venueName: '  ', mapUrlOverride: '' })).toEqual({
      title: 'Summer party',
      descriptionMd: null,
      startsAt: new Date('2027-07-15T23:00:00Z'),
      endsAt: null,
      timezone: 'America/New_York',
      venueName: null,
      address: null,
      mapUrlOverride: null,
      rsvpDeadlineAt: null,
      rsvpLocked: false,
      addressAfterYes: false,
      offerMaybe: false,
      yesLabel: null,
      maybeLabel: null,
      noLabel: null,
      allowRsvpEdits: false,
      maxHeadcount: null,
      defaultPlusOnes: 0,
      plusOneNames: 'optional',
      guestListVisibility: 'hidden',
    });
  });

  test('reads the reply options and trims their wording', () => {
    const details = detailsFor({ offerMaybe: 'on', yesLabel: ' Count   me in ', noLabel: ' ' });
    expect(details).toMatchObject({ offerMaybe: true, yesLabel: 'Count me in', noLabel: null });
    expect(partyFormValues(details)).toMatchObject({ offerMaybe: 'on', yesLabel: 'Count me in' });
    expect(errorsFor({ maybeLabel: 'x'.repeat(61) })).toHaveProperty('maybeLabel');
  });

  test.each(['0', '10001', '-1', '2.5', 'many'])('refuses %s as a maximum headcount', (value) => {
    expect(errorsFor({ maxHeadcount: value })).toHaveProperty('maxHeadcount');
  });

  test('reads a maximum headcount', () => {
    const details = detailsFor({ maxHeadcount: ' 40 ' });
    expect(details.maxHeadcount).toBe(40);
    expect(partyFormValues(details)['maxHeadcount']).toBe('40');
  });

  test('reads every time in the party time zone', () => {
    const details = detailsFor({
      timezone: 'Europe/Paris',
      endsAt: '2027-07-15T23:00',
      rsvpDeadlineAt: '2027-07-01T12:00',
      allowRsvpEdits: 'on',
    });
    expect(details.startsAt).toEqual(new Date('2027-07-15T17:00:00Z'));
    expect(details.endsAt).toEqual(new Date('2027-07-15T21:00:00Z'));
    expect(details.rsvpDeadlineAt).toEqual(new Date('2027-07-01T10:00:00Z'));
    expect(details.allowRsvpEdits).toBe(true);
  });

  test.each([
    ['title', ''],
    ['title', 'x'.repeat(201)],
    ['startsAt', ''],
    ['startsAt', '2027-03-14T02:30'],
    ['endsAt', '2027-07-15T19:00'],
    ['endsAt', 'soon'],
    ['timezone', 'Mars/Olympus'],
    ['mapUrlOverride', 'javascript:alert(1)'],
    ['mapUrlOverride', 'not a link'],
    ['defaultPlusOnes', '-1'],
    ['defaultPlusOnes', '21'],
    ['defaultPlusOnes', '1.5'],
    ['plusOneNames', 'whatever'],
    ['guestListVisibility', ''],
    ['descriptionMd', 'x'.repeat(10_001)],
  ])('reports %s = %j next to that field', (field, value) => {
    expect(Object.keys(errorsFor({ [field]: value }))).toEqual([field]);
  });

  test('reports several problems at once', () => {
    expect(Object.keys(errorsFor({ title: '', startsAt: '', timezone: 'x' })).sort()).toEqual([
      'startsAt',
      'timezone',
      'title',
    ]);
  });

  test('rejects fields that are not on the form, and repeated ones', () => {
    expect(errorsFor({ status: 'active' })).toHaveProperty('form');
    expect(errorsFor({ title: ['a', 'b'] })).toHaveProperty('title');
  });
});

test('partyFormValues turns a party back into the same form', () => {
  const details = detailsFor({
    endsAt: '2027-07-15T23:00',
    rsvpDeadlineAt: '2027-07-01T12:00',
    allowRsvpEdits: 'on',
    venueName: 'Home',
  });
  expect(parsePartyForm(partyFormValues(details))).toEqual({ ok: true, details });
});
