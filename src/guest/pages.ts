import type { FastifyInstance } from 'fastify';
import { renderMarkdown } from '../http/markdown.ts';
import { securityHeaders } from '../http/security-headers.ts';
import { renderView } from '../http/views.ts';
import type { GuestList } from '../invites/guest-list.ts';
import { EXTRA_DETAILS, type ExtraDetail } from '../parties/extra-details.ts';
import { mapUrl, partyForGuest, type Party } from '../parties/party.ts';
import type { FoodView } from '../rsvp/courses.ts';
import { formatPartyTime } from '../party-time.ts';
import { THEME_STYLESHEET } from '../themes/files.ts';
import { darkPage } from '../themes/colors.ts';
import { THEME_TEMPLATES, type ThemeKey } from '../themes/templates.ts';
import { themeValues } from '../themes/theme.ts';

/**
 * What guests see at any address of a party that is over. Guests with an invite can still go to
 * the photos from here.
 */
export function renderEndedPage(photosPath: string | null = null): string {
  return renderView('guest/ended', { title: 'This event has ended', photosPath });
}

/** What the party page shows only to a guest with an invite. */
export interface GuestView {
  /** The address of the guest's own pages, without a final slash. */
  path: string;
  name: string;
  personalMessage: string | null;
  /** Set right after the guest sent their RSVP. */
  justSaved: boolean;
  /** The reply so far, for example "Yes, 2 people". */
  reply: string | null;
  deadline: string | null;
  closed: boolean;
  /** Set while guests vote on the date. */
  dateVote: DateVoteView | null;
  /** Null before the party starts and while there is no photo gallery. */
  photosPath: string | null;
  guestList: GuestList | null;
  /** Null when the host does not ask. Never holds the address, which only admins see. */
  mailingAddress: { given: boolean; justSaved: boolean } | null;
}

export interface DateVoteView {
  /** This guest's votes so far, for dates still on the list. */
  votes: { when: string; answer: string }[];
  /** Whether a date is still without a vote from this guest. */
  incomplete: boolean;
  /** Set right after the guest voted. */
  justSaved: boolean;
}

export interface PartyPageOptions {
  calendarUrl: string;
  /** Everything the party has. What this guest may not see yet is left out here. */
  extraDetails: readonly ExtraDetail[];
  saidYes: boolean;
  food: FoodView | null;
  /** The address the theme's stylesheet and pictures are under. */
  themePath: string;
  guest?: GuestView | null;
  /** Puts the theme's opening, such as the envelope, in front of the page. */
  opening?: Opening | null;
  /** Lets the page report that the guest has seen it. */
  viewed?: ViewedReport | null;
}

export interface Opening {
  /** Who the invitation is addressed to. */
  guestName: string;
  /** Where the browser says it is once the page is open, so that Back does not play it again. */
  partyUrl: string | null;
}

export interface ViewedReport {
  url: string;
  csrfToken: string;
}

/** What the views need to show a party's theme. */
export interface ThemeView {
  key: ThemeKey;
  stylesheet: string;
  /** The address its pictures are under. */
  picturePath: string;
  /** The color behind the card, which phones also give their address bar. */
  pageColor: { light: string; dark: string };
  /** Every setting, by the keys in templates.ts. */
  values: Record<string, string>;
}

/** Null for a party with the plain page. */
export function themeView({ theme }: Party, themePath: string): ThemeView | null {
  if (theme.template === null) return null;
  const values = themeValues(theme);
  const pageColor = values[THEME_TEMPLATES[theme.template].page.surface] ?? '';
  return {
    key: theme.template,
    stylesheet: `${themePath}/${THEME_STYLESHEET}`,
    picturePath: themePath,
    pageColor: { light: pageColor, dark: darkPage(pageColor) },
    values,
  };
}

/** The party info page. An ended party gives the ended page instead. */
export function renderPartyPage(
  party: Party,
  {
    calendarUrl,
    extraDetails,
    saidYes,
    food,
    themePath,
    guest = null,
    opening = null,
    viewed = null,
  }: PartyPageOptions,
): string {
  if (party.status === 'ended') return renderEndedPage();
  const { address, mapUrlOverride } = partyForGuest(party, saidYes);
  const shown = extraDetails.filter(({ afterYes }) => saidYes || !afterYes);
  const map = mapUrl({ address, mapUrlOverride });
  const theme = themeView(party, themePath);
  return renderView('guest/party', {
    title: party.title,
    theme,
    opening: theme && opening,
    viewed,
    // Null while guests vote on the date.
    when: party.dateVoteOpen ? null : formatPartyTime(party.startsAt, party.endsAt, party.timezone),
    venueName: party.venueName,
    address,
    mapUrl: map,
    addressHidden: map === null && mapUrl(party) !== null,
    addressRevealed: party.addressAfterYes && map !== null,
    calendarUrl,
    descriptionHtml: party.descriptionMd === null ? null : renderMarkdown(party.descriptionMd),
    food,
    extras: shown.map(({ kind, bodyMd }) => ({
      kind,
      title: EXTRA_DETAILS.find((detail) => detail.kind === kind)?.title,
      html: renderMarkdown(bodyMd),
    })),
    moreAfterYes: shown.length < extraDetails.length,
    guest,
  });
}

export function guestPages(app: FastifyInstance, _options: object, done: () => void): void {
  app.addHook('onRequest', securityHeaders);
  app.get('/ended', (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderEndedPage()),
  );
  done();
}
