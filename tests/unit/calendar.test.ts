import { describe, expect, test } from 'vitest';
import { buildCalendar, type CalendarEvent } from '../../src/parties/calendar.ts';

const event: CalendarEvent = {
  uid: 'summer-party@partyplanning',
  sequence: 3,
  title: 'Summer party',
  description: null,
  location: null,
  startsAt: new Date('2027-07-15T23:00:00Z'),
  endsAt: new Date('2027-07-16T02:00:00Z'),
  timezone: 'America/New_York',
  updatedAt: new Date('2027-01-02T03:04:05.678Z'),
};

function unfold(ics: string): string[] {
  return ics.replaceAll('\r\n ', '').split('\r\n');
}

describe('buildCalendar', () => {
  test('describes the event in the party time zone', () => {
    const lines = unfold(buildCalendar(event));
    expect(lines).toEqual(
      expect.arrayContaining([
        'UID:summer-party@partyplanning',
        'SEQUENCE:3',
        'DTSTAMP:20270102T030405Z',
        'DTSTART;TZID=America/New_York:20270715T190000',
        'DTEND;TZID=America/New_York:20270715T220000',
        'SUMMARY:Summer party',
      ]),
    );
    expect(lines[0]).toBe('BEGIN:VCALENDAR');
    expect(lines.slice(-2)).toEqual(['END:VCALENDAR', '']);
  });

  test('is a plain file, not a scheduling message, which would need an organizer', () => {
    expect(buildCalendar(event)).not.toContain('METHOD');
  });

  test('leaves out what the party does not have', () => {
    const ics = buildCalendar({ ...event, endsAt: null });
    expect(ics).not.toMatch(/DTEND|LOCATION|DESCRIPTION/);
  });

  test('defines the zone, with the clock change before the event', () => {
    const ics = buildCalendar(event);
    expect(ics).toContain(
      [
        'BEGIN:DAYLIGHT',
        'DTSTART:20270314T020000',
        'TZOFFSETFROM:-0500',
        'TZOFFSETTO:-0400',
        'END:DAYLIGHT',
      ].join('\r\n'),
    );
    expect(ics.indexOf('BEGIN:VTIMEZONE')).toBeLessThan(ics.indexOf('BEGIN:VEVENT'));
  });

  test('defines a zone without clock changes', () => {
    const ics = buildCalendar({ ...event, timezone: 'Asia/Kolkata' });
    expect(ics).toContain('TZOFFSETTO:+0530');
    expect(ics).not.toContain('DAYLIGHT');
  });

  test('escapes text so it cannot add calendar properties', () => {
    const lines = unfold(
      buildCalendar({ ...event, title: 'A, B; C\\D', description: 'One\r\nATTENDEE:x\nTwo' }),
    );
    expect(lines).toContain('SUMMARY:A\\, B\\; C\\\\D');
    expect(lines).toContain('DESCRIPTION:One\\nATTENDEE:x\\nTwo');
  });

  test('folds long lines at 75 bytes without splitting a character', () => {
    const title = '🎉é'.repeat(60);
    const ics = buildCalendar({ ...event, title });
    for (const line of ics.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(ics).not.toContain('\uFFFD');
    expect(unfold(ics)).toContain(`SUMMARY:${title}`);
  });
});
