import { describe, expect, test } from 'vitest';
import {
  formatPartyTime,
  isTimeZone,
  localToUtc,
  utcToLocal,
  utcOffsetMinutes,
} from '../../src/party-time.ts';

const NEW_YORK = 'America/New_York';

describe('isTimeZone', () => {
  test.each([NEW_YORK, 'UTC', 'Asia/Kolkata', 'US/Eastern'])('accepts %s', (zone) => {
    expect(isTimeZone(zone)).toBe(true);
  });

  test.each(['', 'Mars/Olympus', '+05:00', '-0500', "America/New_York'"])('rejects %j', (zone) => {
    expect(isTimeZone(zone)).toBe(false);
  });
});

describe('localToUtc', () => {
  test('uses the offset in force on that date', () => {
    expect(localToUtc('2027-01-15T19:00', NEW_YORK)?.toISOString()).toBe(
      '2027-01-16T00:00:00.000Z',
    );
    expect(localToUtc('2027-07-15T19:00', NEW_YORK)?.toISOString()).toBe(
      '2027-07-15T23:00:00.000Z',
    );
  });

  test('handles half-hour zones', () => {
    expect(localToUtc('2027-01-15T19:00', 'Asia/Kolkata')?.toISOString()).toBe(
      '2027-01-15T13:30:00.000Z',
    );
  });

  test('returns null for a time skipped when clocks go forward', () => {
    expect(localToUtc('2027-03-14T02:30', NEW_YORK)).toBeNull();
    expect(localToUtc('2027-03-14T03:00', NEW_YORK)?.toISOString()).toBe(
      '2027-03-14T07:00:00.000Z',
    );
  });

  test('takes the first of two when clocks go back', () => {
    expect(localToUtc('2027-11-07T01:30', NEW_YORK)?.toISOString()).toBe(
      '2027-11-07T05:30:00.000Z',
    );
  });

  test.each(['', '2027-02-30T10:00', '2027-01-15', '2027-01-15T25:00', '12027-01-15T10:00'])(
    'returns null for %j',
    (value) => {
      expect(localToUtc(value, NEW_YORK)).toBeNull();
    },
  );
});

test('utcToLocal reverses localToUtc', () => {
  for (const local of ['2027-01-15T00:00', '2027-07-15T23:59', '2027-03-14T03:00']) {
    const utc = localToUtc(local, NEW_YORK);
    if (utc === null) throw new Error('expected a valid time');
    expect(utcToLocal(utc, NEW_YORK)).toBe(local);
  }
});

test('utcOffsetMinutes is signed and zero for UTC', () => {
  const winter = new Date('2027-01-15T12:00:00Z');
  expect(utcOffsetMinutes(winter, NEW_YORK)).toBe(-300);
  expect(utcOffsetMinutes(winter, 'Asia/Kolkata')).toBe(330);
  expect(utcOffsetMinutes(winter, 'UTC')).toBe(0);
});

describe('formatPartyTime', () => {
  const start = new Date('2027-07-15T23:00:00Z');

  test('shows the date and start time in the party zone', () => {
    expect(formatPartyTime(start, null, NEW_YORK)).toEqual({
      date: 'Thursday, July 15, 2027',
      time: '7:00 PM EDT',
    });
  });

  test('shows a range that ends the same day', () => {
    expect(formatPartyTime(start, new Date('2027-07-16T02:00:00Z'), NEW_YORK).time).toBe(
      '7:00 PM to 10:00 PM EDT',
    );
  });

  test('names the end date when it is another day', () => {
    expect(formatPartyTime(start, new Date('2027-07-16T05:00:00Z'), NEW_YORK).time).toBe(
      '7:00 PM to Friday, July 16, 2027, 1:00 AM EDT',
    );
  });
});
