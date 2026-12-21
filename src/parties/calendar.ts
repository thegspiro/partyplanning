import { utcOffsetMinutes, utcToLocal } from '../party-time.ts';

export interface CalendarEvent {
  /** Must never change for a party, or calendars add a second copy instead of updating. */
  uid: string;
  sequence: number;
  title: string;
  description: string | null;
  location: string | null;
  startsAt: Date;
  endsAt: Date | null;
  timezone: string;
  updatedAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LINE_BYTES = 75;

/** An iCalendar (RFC 5545) file with one event. */
export function buildCalendar(event: CalendarEvent): string {
  const { timezone } = event;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//partyplanning//Party invitations//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...timezoneLines(timezone, event.startsAt, event.endsAt ?? event.startsAt),
    'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTAMP:${utcStamp(event.updatedAt)}`,
    `SEQUENCE:${event.sequence}`,
    `DTSTART;TZID=${timezone}:${localStamp(event.startsAt, timezone)}`,
  ];
  if (event.endsAt) lines.push(`DTEND;TZID=${timezone}:${localStamp(event.endsAt, timezone)}`);
  lines.push(`SUMMARY:${escapeText(event.title)}`);
  if (event.location) lines.push(`LOCATION:${escapeText(event.location)}`);
  if (event.description) lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map((line) => `${fold(line)}\r\n`).join('');
}

/** Defines the zone from a year before the event, so every clock change that matters is in it. */
function timezoneLines(zone: string, startsAt: Date, endsAt: Date): string[] {
  const from = new Date(startsAt.getTime() - 366 * DAY_MS);
  const changes = clockChanges(zone, from, endsAt);
  const initial = utcOffsetMinutes(from, zone);
  const standard = Math.min(initial, ...changes.map((change) => change.after));

  const observance = (start: string, before: number, after: number) => {
    const kind = after > standard ? 'DAYLIGHT' : 'STANDARD';
    return [
      `BEGIN:${kind}`,
      `DTSTART:${start}`,
      `TZOFFSETFROM:${offset(before)}`,
      `TZOFFSETTO:${offset(after)}`,
      `END:${kind}`,
    ];
  };
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${zone}`,
    ...observance(localStamp(from, zone), initial, initial),
    ...changes.flatMap(({ at, before, after }) =>
      // The start is written in the wall-clock time that was in force just before the change.
      observance(compact(new Date(at.getTime() + before * 60_000).toISOString()), before, after),
    ),
    'END:VTIMEZONE',
  ];
}

interface ClockChange {
  at: Date;
  before: number;
  after: number;
}

function clockChanges(zone: string, from: Date, to: Date): ClockChange[] {
  const changes: ClockChange[] = [];
  let day = from.getTime();
  while (day < to.getTime()) {
    const next = day + DAY_MS;
    const before = utcOffsetMinutes(new Date(day), zone);
    const after = utcOffsetMinutes(new Date(next), zone);
    if (before !== after) {
      let low = day;
      let high = next;
      while (high - low > 1000) {
        const middle = Math.floor((low + high) / 2);
        if (utcOffsetMinutes(new Date(middle), zone) === before) low = middle;
        else high = middle;
      }
      changes.push({ at: new Date(Math.floor(high / 1000) * 1000), before, after });
    }
    day = next;
  }
  return changes;
}

function offset(minutes: number): string {
  const absolute = Math.abs(minutes);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(absolute / 60))}${pad(absolute % 60)}`;
}

/** 2027-07-15T19:00:00.000Z becomes 20270715T190000. */
function compact(iso: string): string {
  return iso.slice(0, 19).replaceAll(/[-:]/g, '');
}

function utcStamp(at: Date): string {
  return `${compact(at.toISOString())}Z`;
}

function localStamp(at: Date, zone: string): string {
  return compact(`${utcToLocal(at, zone)}:00`);
}

function escapeText(text: string): string {
  return text
    .replaceAll(/[\\;,]/g, (char) => `\\${char}`)
    .replaceAll(/\r\n|\r|\n/g, '\\n')
    .replaceAll(/\p{Cc}/gu, '');
}

function fold(line: string): string {
  let folded = '';
  let bytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > MAX_LINE_BYTES) {
      folded += '\r\n ';
      bytes = 1;
    }
    folded += char;
    bytes += size;
  }
  return folded;
}
