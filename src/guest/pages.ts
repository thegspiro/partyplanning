import type { FastifyInstance } from 'fastify';
import { renderMarkdown } from '../http/markdown.ts';
import { securityHeaders } from '../http/security-headers.ts';
import { renderView } from '../http/views.ts';
import type { GuestList } from '../invites/guest-list.ts';
import { mapUrl, type Party } from '../parties/party.ts';
import { formatPartyTime } from '../party-time.ts';

/** What guests see at any address of a party that is over. */
export function renderEndedPage(): string {
  return renderView('guest/ended', { title: 'This event has ended' });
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
  guestList: GuestList | null;
}

/** The party info page. An ended party gives the ended page instead. */
export function renderPartyPage(
  party: Party,
  { calendarUrl, guest = null }: { calendarUrl: string; guest?: GuestView | null },
): string {
  if (party.status === 'ended') return renderEndedPage();
  return renderView('guest/party', {
    title: party.title,
    when: formatPartyTime(party.startsAt, party.endsAt, party.timezone),
    venueName: party.venueName,
    address: party.address,
    mapUrl: mapUrl(party),
    calendarUrl,
    descriptionHtml: party.descriptionMd === null ? null : renderMarkdown(party.descriptionMd),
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
