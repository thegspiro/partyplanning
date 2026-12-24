import { markdownToText } from '../http/markdown.ts';
import type { Theme } from '../themes/theme.ts';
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

export const SERVING_STYLES = ['plated', 'buffet', 'potluck', 'mixed'] as const;

/** What the Food page sets, apart from the menu itself. */
export interface FoodSettings {
  /** Null when the party page does not mention it. */
  servingStyle: (typeof SERVING_STYLES)[number] | null;
  /** Whether guests see what others are bringing. */
  showPotluck: boolean;
}

/** What an admin fills in on the party form. Every Date is UTC. */
export interface PartyDetails {
  title: string;
  descriptionMd: string | null;
  startsAt: Date;
  endsAt: Date | null;
  timezone: string;
  venueName: string | null;
  address: string | null;
  mapUrlOverride: string | null;
  /** Hides the address and map link until a guest says yes. */
  addressAfterYes: boolean;
  rsvpDeadlineAt: Date | null;
  rsvpLocked: boolean;
  allowRsvpEdits: boolean;
  offerMaybe: boolean;
  /** What guests read instead of Yes, Maybe and No. Null means the usual word. */
  yesLabel: string | null;
  maybeLabel: string | null;
  noLabel: string | null;
  /** The most people who can say yes, or null for no maximum. */
  maxHeadcount: number | null;
  defaultPlusOnes: number;
  plusOneNames: (typeof PLUS_ONE_NAMES)[number];
  guestListVisibility: (typeof GUEST_LIST_VISIBILITIES)[number];
}

export interface Party extends PartyDetails, FoodSettings {
  id: number;
  /** Set on the Addresses page. */
  askMailingAddress: boolean;
  /** Set once from the title. Names the party in admin URLs. */
  slug: string;
  status: PartyStatus;
  /** Guests are voting on the date. Until one is picked, startsAt and endsAt are placeholders. */
  dateVoteOpen: boolean;
  /** Random, so it is unique across installations too. Never changes. */
  icsUid: string;
  icsSequence: number;
  theme: Theme;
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

/** The party as one guest may see it: without its address until they say yes, if it is hidden. */
export function partyForGuest(party: Party, saidYes: boolean): Party {
  if (!party.addressAfterYes || saidYes) return party;
  return { ...party, address: null, mapUrlOverride: null };
}

/**
 * A guest who said yes gets a higher sequence number, so calendars that hold the event without
 * its hidden address take the new version. Doubling keeps every later change higher still.
 */
export function partyCalendar(party: Party, saidYes = false): string {
  const { title, startsAt, endsAt, timezone, updatedAt } = party;
  return buildCalendar({
    uid: party.icsUid,
    sequence: party.icsSequence * 2 + (saidYes ? 1 : 0),
    title,
    description: party.descriptionMd === null ? null : markdownToText(party.descriptionMd),
    location:
      [party.venueName, partyForGuest(party, saidYes).address]
        .filter((part) => part !== null)
        .join(', ') || null,
    startsAt,
    endsAt,
    timezone,
    updatedAt,
  });
}

export function hasStarted({
  startsAt,
  dateVoteOpen,
}: Pick<Party, 'startsAt' | 'dateVoteOpen'>): boolean {
  return !dateVoteOpen && startsAt.getTime() <= Date.now();
}
