import { buildCalendar } from './calendar.ts';

export const PARTY_STATUSES = ['draft', 'active', 'ended'] as const;
export type PartyStatus = (typeof PARTY_STATUSES)[number];

export const PLUS_ONE_NAMES = ['required', 'optional', 'count_only'] as const;
export const GUEST_LIST_VISIBILITIES = [
  'hidden',
  'count_only',
  'opted_in_names',
  'all_attending_names',
] as const;

/** What an admin fills in. Every Date is UTC. */
export interface PartyDetails {
  title: string;
  descriptionMd: string | null;
  startsAt: Date;
  endsAt: Date | null;
  timezone: string;
  venueName: string | null;
  address: string | null;
  mapUrlOverride: string | null;
  rsvpDeadlineAt: Date | null;
  rsvpLocked: boolean;
  allowRsvpEdits: boolean;
  defaultPlusOnes: number;
  plusOneNames: (typeof PLUS_ONE_NAMES)[number];
  guestListVisibility: (typeof GUEST_LIST_VISIBILITIES)[number];
}

export interface Party extends PartyDetails {
  id: number;
  /** Set once from the title. Names the party in admin URLs and in calendar files. */
  slug: string;
  status: PartyStatus;
  icsSequence: number;
  updatedAt: Date;
  archivedAt: Date | null;
}

const MAX_SLUG_LENGTH = 60;

export function slugify(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replaceAll(/[\p{M}'’]/gu, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_SLUG_LENGTH + 1)
    .replaceAll(/^-+/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replaceAll(/-+$/g, '');
  if (slug === '') return 'party';
  // /admin/parties/new is the page for creating a party.
  return slug === 'new' ? 'new-party' : slug;
}

export function mapUrl(party: Pick<Party, 'address' | 'mapUrlOverride'>): string | null {
  if (party.mapUrlOverride !== null) return party.mapUrlOverride;
  if (party.address === null) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(party.address)}`;
}

export function partyCalendar(party: Party): string {
  const { title, startsAt, endsAt, timezone, updatedAt } = party;
  return buildCalendar({
    // The slug never changes, unlike the public hostname, which is a setting.
    uid: `${party.slug}@partyplanning`,
    sequence: party.icsSequence,
    title,
    description: party.descriptionMd,
    location: [party.venueName, party.address].filter((part) => part !== null).join(', ') || null,
    startsAt,
    endsAt,
    timezone,
    updatedAt,
  });
}
