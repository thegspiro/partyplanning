/** Conversions between UTC, which the database stores, and a party's IANA time zone. */

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

export function isTimeZone(zone: string): boolean {
  // Intl also accepts bare offsets such as +05:00, which calendars cannot use as a zone.
  if (!/^[A-Za-z]/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function utcOffsetMinutes(at: Date, zone: string): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')?.value;
  const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(name ?? '');
  if (!match) throw new Error(`No UTC offset for time zone ${zone}`);
  const minutes = Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return match[1] === '-' ? -minutes : minutes;
}

/**
 * Reads a `YYYY-MM-DDTHH:mm` form value as wall-clock time in the zone. Returns null when it
 * is not a real time, including one skipped by a clock change. A time that happens twice
 * means the first.
 */
export function localToUtc(local: string, zone: string): Date | null {
  if (!LOCAL_TIME.test(local)) return null;
  const wall = new Date(`${local}:00Z`);
  // JavaScript rolls impossible dates such as February 30 over to the next month.
  if (Number.isNaN(wall.getTime()) || wall.toISOString().slice(0, 16) !== local) return null;

  const candidates = [-DAY_MS, DAY_MS]
    .map((shift) => utcOffsetMinutes(new Date(wall.getTime() + shift), zone))
    .map((offset) => new Date(wall.getTime() - offset * MINUTE_MS))
    .filter((utc) => utcToLocal(utc, zone) === local)
    .sort((a, b) => a.getTime() - b.getTime());
  return candidates[0] ?? null;
}

/** The inverse of localToUtc, in the format a datetime-local input expects. */
export function utcToLocal(at: Date, zone: string): string {
  return new Date(at.getTime() + utcOffsetMinutes(at, zone) * MINUTE_MS).toISOString().slice(0, 16);
}

export function formatPartyTime(
  startsAt: Date,
  endsAt: Date | null,
  zone: string,
): { date: string; time: string } {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: zone, dateStyle: 'full' });
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeStyle: 'short' });
  const clockWithZone = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const plain = (text: string) => text.replaceAll('\u202f', ' ');

  const date = day.format(startsAt);
  if (endsAt === null) return { date, time: plain(clockWithZone.format(startsAt)) };
  const endDate = day.format(endsAt);
  const end = clockWithZone.format(endsAt);
  return {
    date,
    time: plain(`${clock.format(startsAt)} to ${endDate === date ? end : `${endDate}, ${end}`}`),
  };
}

/** For example "Thursday, July 1, 2027, 7:00 PM to 10:00 PM EDT". */
export function whenText(startsAt: Date, endsAt: Date | null, zone: string): string {
  const { date, time } = formatPartyTime(startsAt, endsAt, zone);
  return `${date}, ${time}`;
}

/** One moment in the zone, for example "Thursday, July 1, 2027 at 12:00 PM EDT". */
export function momentText(at: Date, zone: string): string {
  const { date, time } = formatPartyTime(at, null, zone);
  return `${date} at ${time}`;
}

/** The date in the zone, as YYYY-MM-DD. */
export function localDay(at: Date, zone: string): string {
  return utcToLocal(at, zone).slice(0, 10);
}

/** A full hour on a YYYY-MM-DD date in the zone, moved by some days. */
export function hourOnDay(day: string, hour: number, zone: string, moveDays = 0): Date {
  const moved = new Date(Date.parse(`${day}T00:00:00Z`) + moveDays * DAY_MS);
  const local = `${moved.toISOString().slice(0, 10)}T${String(hour).padStart(2, '0')}:00`;
  // Hours that a clock change skips are at night, but a zone once skipped a whole day.
  return localToUtc(local, zone) ?? new Date(`${local}:00Z`);
}
