import { describe, expect, test } from 'vitest';
import { dateResults, parseDate, parseVotes, type DateVote } from '../../src/dates/poll.ts';

const ZONE = 'America/New_York';
const NOW = new Date('2027-01-01T00:00:00Z');
const july = (day: number) => ({
  id: day,
  startsAt: new Date(Date.UTC(2027, 6, day, 23)),
  endsAt: null,
});

describe('parseDate', () => {
  test('reads times in the zone of the party', () => {
    const form = { startsAt: '2027-07-15T19:00', endsAt: '2027-07-15T22:00' };
    expect(parseDate(form, ZONE, [], NOW)).toEqual({
      ok: true,
      date: {
        startsAt: new Date('2027-07-15T23:00:00Z'),
        endsAt: new Date('2027-07-16T02:00:00Z'),
      },
    });
  });

  test.each([
    [{ startsAt: '' }, 'startsAt', 'exists in this time zone'],
    [{ startsAt: ['2027-07-15T19:00'] }, 'startsAt', 'exists in this time zone'],
    // Skipped when the clocks go forward.
    [{ startsAt: '2027-03-14T02:30' }, 'startsAt', 'exists in this time zone'],
    [{ startsAt: '2026-07-15T19:00' }, 'startsAt', 'still to come'],
    [{ startsAt: '2027-07-16T19:00', endsAt: '2027-07-16T19:00' }, 'endsAt', 'after the start'],
    [{ startsAt: '2027-07-16T19:00', endsAt: 'soon' }, 'endsAt', 'exists in this time zone'],
    [{ startsAt: '2027-07-15T19:00' }, 'startsAt', 'already on the list'],
  ])('refuses %j', (form, field, message) => {
    const parsed = parseDate(form, ZONE, [july(15)], NOW);
    const errors = parsed.ok ? {} : parsed.errors;
    expect(Object.keys(errors)).toEqual([field]);
    expect(errors[field]).toContain(message);
  });
});

describe('parseVotes', () => {
  test('needs an answer for every date and ignores dates that are gone', () => {
    const options = [july(15), july(16)];
    expect(parseVotes(options, { date_15: 'yes', date_16: 'if_needed', date_9: 'no' })).toEqual({
      ok: true,
      votes: new Map([
        [15, 'yes'],
        [16, 'if_needed'],
      ]),
    });
    const wrong = parseVotes(options, { date_15: 'toString', date_16: ['yes', 'no'] });
    expect(wrong.ok ? {} : Object.keys(wrong.errors)).toEqual(['date_15', 'date_16']);
  });
});

describe('dateResults', () => {
  const invites = [
    { id: 1, name: 'Ana' },
    { id: 2, name: 'Ben' },
  ];
  const best = (votes: DateVote[]) =>
    dateResults([july(15), july(16)], votes, invites, ZONE, NOW)
      .filter(({ isBest }) => isBest)
      .map(({ id }) => id);

  test('the date most guests can come to is the best, then the one that suits them better', () => {
    expect(best([])).toEqual([]);
    expect(
      best([
        { inviteId: 1, optionId: 15, answer: 'yes' },
        { inviteId: 1, optionId: 16, answer: 'if_needed' },
        { inviteId: 2, optionId: 16, answer: 'if_needed' },
      ]),
    ).toEqual([16]);
    expect(
      best([
        { inviteId: 1, optionId: 15, answer: 'yes' },
        { inviteId: 1, optionId: 16, answer: 'if_needed' },
      ]),
    ).toEqual([15]);
    expect(best([{ inviteId: 1, optionId: 15, answer: 'no' }])).toEqual([]);
  });

  test('leaves out votes of invites that are not in the list', () => {
    const votes: DateVote[] = [
      { inviteId: 1, optionId: 15, answer: 'yes' },
      { inviteId: 3, optionId: 15, answer: 'yes' },
    ];
    expect(dateResults([july(15)], votes, invites, ZONE, NOW)[0]?.names.yes).toEqual(['Ana']);
  });
});
