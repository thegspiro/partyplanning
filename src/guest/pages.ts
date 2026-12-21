import type { FastifyInstance } from 'fastify';
import { renderMarkdown } from '../http/markdown.ts';
import { securityHeaders } from '../http/security-headers.ts';
import { renderView } from '../http/views.ts';
import { mapUrl, type Party } from '../parties/party.ts';
import { formatPartyTime } from '../party-time.ts';

/** What guests see at any address of a party that is over. */
export function renderEndedPage(): string {
  return renderView('guest/ended', { title: 'This event has ended' });
}

/** The party info page. An ended party gives the ended page instead. */
export function renderPartyPage(party: Party, { calendarUrl }: { calendarUrl: string }): string {
  if (party.status === 'ended') return renderEndedPage();
  return renderView('guest/party', {
    title: party.title,
    when: formatPartyTime(party.startsAt, party.endsAt, party.timezone),
    venueName: party.venueName,
    address: party.address,
    mapUrl: mapUrl(party),
    calendarUrl,
    descriptionHtml: party.descriptionMd === null ? null : renderMarkdown(party.descriptionMd),
  });
}

export function guestPages(app: FastifyInstance, _options: object, done: () => void): void {
  app.addHook('onRequest', securityHeaders);
  app.get('/ended', (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderEndedPage()),
  );
  done();
}
