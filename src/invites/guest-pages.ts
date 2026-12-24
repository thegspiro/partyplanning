import formbody from '@fastify/formbody';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { findAddresses, isMailable } from '../contacts/address.ts';
import { queueConfirmation } from '../email/confirmation.ts';
import type { EmailOutbox } from '../email/outbox.ts';
import { DATE_ANSWERS, voteField } from '../dates/poll.ts';
import { findDateVotes, listDateOptions } from '../dates/repository.ts';
import { submitVotes } from '../dates/service.ts';
import { renderEndedPage, renderPartyPage, themeView, type DateVoteView } from '../guest/pages.ts';
import { clientIpResolver } from '../http/client-ip.ts';
import { RequestError } from '../http/errors.ts';
import type { FieldErrors } from '../http/forms.ts';
import { rateLimit, type RateLimit } from '../http/rate-limit.ts';
import { securityHeaders } from '../http/security-headers.ts';
import { renderView } from '../http/views.ts';
import { listExtraDetails } from '../parties/extra-details.ts';
import { partyCalendar, type Party } from '../parties/party.ts';
import { findPartyById } from '../parties/repository.ts';
import { momentText, whenText } from '../party-time.ts';
import type { PhotoGalleries } from '../photos/galleries.ts';
import { foodView } from '../rsvp/courses.ts';
import { replyLabels, rsvpClosed, rsvpFormValues, type FormValues } from '../rsvp/form.ts';
import { rsvpFormView } from '../rsvp/form-view.ts';
import { findRsvp, listFields, listRsvps } from '../rsvp/repository.ts';
import { readableRsvp, replyText, rsvpFormSpec, submitRsvp } from '../rsvp/service.ts';
import { csrfToken, csrfTokenMatches, randomToken } from '../security/tokens.ts';
import { sendThemeFile } from '../themes/files.ts';
import { themeImages } from '../themes/images.ts';
import { giveAddress } from './guest-address.ts';
import { guestList, potluckDishes } from './guest-list.ts';
import { placesFor, placesText } from './headcount.ts';
import { qrSvg } from './qr.ts';
import {
  findInviteByToken,
  inviteName,
  isHeld,
  listInvites,
  recordEvent,
  recordView,
  type Invite,
} from './repository.ts';
import { isLinkPreview } from './link-preview.ts';
import { hashToken, isToken } from './token.ts';

const GUEST_COOKIE = '__Host-party_guest';
const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
  maxAge: 180 * 24 * 60 * 60,
} as const;
/** Set on a guest's own pages once they opened the invitation, so it plays only the first time. */
const OPENED_COOKIE = '__Secure-party_opened';
const MINUTE_MS = 60_000;

export interface InviteGuestOptions {
  pool: Pool;
  baseUrl: URL;
  secretKey: Buffer;
  trustedProxies: readonly string[];
  uploadDir: string;
  /** For confirming replies. */
  outbox: EmailOutbox;
  /** Null while photo galleries are not set up. */
  photos: PhotoGalleries | null;
}

interface GuestRoute {
  Params: { token: string };
}
interface ThemeFileRoute {
  Params: { token: string; file: string };
}

/** What a guest can save, as named in the party page's address right after they do. */
const SAVED = ['rsvp', 'votes', 'address'] as const;
type Saved = (typeof SAVED)[number];

/** The invite a request's link belongs to, with a party that is on or has ended. */
interface Visit {
  invite: Invite;
  party: Party;
  /** The address of this guest's pages. */
  path: string;
}

class NoInviteError extends RequestError {
  constructor() {
    super(404, 'This invitation link does not work. Ask your host for a new one.');
  }
}

/** Every page guests reach through their personal link, /i/:token. */
export function inviteGuestPages(options: InviteGuestOptions) {
  const { pool, baseUrl, secretKey, outbox, photos } = options;
  const resolveIp = clientIpResolver(options.trustedProxies);
  const images = themeImages(options.uploadDir);
  const pageLimit = rateLimit(60, MINUTE_MS);
  /** For what a page loads by itself, which should not use up the guest's pages. */
  const pagePartLimit = rateLimit(240, MINUTE_MS);
  const unknownLinkLimit = rateLimit(20, MINUTE_MS);
  const submitLimit = rateLimit(10, MINUTE_MS);

  /** Also finds a party that has ended, so every page has to check hasEnded(). */
  async function visitOf(
    request: FastifyRequest<GuestRoute>,
    limit: RateLimit = pageLimit,
  ): Promise<Visit> {
    const { token } = request.params;
    const { ip } = resolveIp(request.ip, request.headers['cf-connecting-ip']);
    if (unknownLinkLimit.exceeded(ip) || !limit.use(ip)) {
      throw new RequestError(429, 'Too many tries. Wait a minute, then open this page again.');
    }
    const invite = isToken(token) ? await findInviteByToken(pool, hashToken(token)) : null;
    const party = invite && (await findPartyById(pool, invite.partyId));
    if (!invite || !party) {
      unknownLinkLimit.use(ip);
      throw new NoInviteError();
    }
    if (party.status === 'draft' || isHeld(invite)) throw new NoInviteError();
    return { invite, party, path: `/i/${token}` };
  }

  /** Link checkers in mail and chat apps send HEAD or fetch a preview. That is no guest looking. */
  async function recordLook(
    request: FastifyRequest,
    { invite }: Visit,
    type: 'link_opened' | 'gallery_link_clicked',
  ): Promise<void> {
    const userAgent = request.headers['user-agent'];
    if (request.method === 'GET' && !isLinkPreview(userAgent)) {
      await recordEvent(pool, invite.id, type, userAgent);
    }
  }

  /** Ties a form to both this browser and this invite. */
  function csrfSeed({ params }: FastifyRequest<GuestRoute>, browser: string): string {
    return `guest:${browser}:${hashToken(params.token).toString('hex')}`;
  }

  function guestCookie(request: FastifyRequest, reply: FastifyReply): string {
    const existing = request.cookies[GUEST_COOKIE];
    if (existing !== undefined) return existing;
    const created = randomToken();
    reply.setCookie(GUEST_COOKIE, created, COOKIE_OPTIONS);
    return created;
  }

  function checkCsrf(request: FastifyRequest<GuestRoute>): void {
    const browser = request.cookies[GUEST_COOKIE];
    const { _csrf: submitted } = (request.body ?? {}) as Record<string, unknown>;
    if (
      request.headers.origin !== baseUrl.origin ||
      browser === undefined ||
      !csrfTokenMatches(secretKey, csrfSeed(request, browser), submitted)
    ) {
      throw new RequestError(
        403,
        'Your answers were not saved because this page was open too long or cookies are off. Open your invitation link again.',
      );
    }
  }

  const html = (reply: FastifyReply, page: string) =>
    reply.type('text/html; charset=utf-8').send(page);

  const hasEnded = ({ party }: Visit) => party.status === 'ended';

  /** Where this guest finds the photos, or null before they open. */
  async function photosPath({ party, path }: Visit): Promise<string | null> {
    return (await photos?.isOpenToGuests(pool, party)) ? `${path}/photos` : null;
  }

  /** What every address except the photos shows once the party has ended. */
  const endedPage = async (reply: FastifyReply, visit: Visit) =>
    html(reply, renderEndedPage(await photosPath(visit)));

  function formToken(request: FastifyRequest<GuestRoute>, reply: FastifyReply): string {
    return csrfToken(secretKey, csrfSeed(request, guestCookie(request, reply)));
  }

  const themePath = (visit: Visit) => `${visit.path}/theme`;

  /** Which members of an invite have a mailing address. Guests never get the address itself. */
  async function membersWithAddress({ members }: Invite) {
    const addresses = await findAddresses(
      pool,
      members.map(({ contactId }) => contactId),
    );
    return members.filter(({ contactId }) => {
      const address = addresses.get(contactId);
      return address !== undefined && isMailable(address);
    });
  }

  /** What this guest voted, or null when there is no vote going on. */
  async function dateVote(
    { invite, party }: Visit,
    justSaved: boolean,
  ): Promise<DateVoteView | null> {
    if (!party.dateVoteOpen) return null;
    const options = await listDateOptions(pool, party.id);
    const saved = await findDateVotes(pool, invite.id);
    const votes = options.flatMap(({ id, startsAt, endsAt }) => {
      const answer = saved.get(id);
      if (answer === undefined) return [];
      return [{ when: whenText(startsAt, endsAt, party.timezone), answer: DATE_ANSWERS[answer] }];
    });
    const incomplete = votes.length < options.length;
    return { votes, incomplete, justSaved: justSaved && !incomplete };
  }

  async function datesPage(
    request: FastifyRequest<GuestRoute>,
    reply: FastifyReply,
    visit: Visit,
    submitted?: { values: Record<string, unknown>; errors: Record<string, string> },
  ): Promise<FastifyReply> {
    const { invite, party, path } = visit;
    const saved = await findDateVotes(pool, invite.id);
    const options = await listDateOptions(pool, party.id);
    return html(
      reply,
      renderView('guest/dates', {
        title: party.title,
        theme: themeView(party, themePath(visit)),
        path,
        name: inviteName(invite),
        csrfToken: formToken(request, reply),
        answers: DATE_ANSWERS,
        dates: options.map((option) => ({
          field: voteField(option),
          when: whenText(option.startsAt, option.endsAt, party.timezone),
          answer: submitted ? submitted.values[voteField(option)] : saved.get(option.id),
        })),
        errors: submitted?.errors ?? {},
      }),
    );
  }

  async function partyPage(
    visit: Visit,
    page: { justSaved?: Saved | null; opening?: boolean; viewedToken?: string },
  ): Promise<string> {
    const { invite, party, path } = visit;
    const { justSaved = null, opening = false, viewedToken } = page;
    const rsvp = await findRsvp(pool, invite.id);
    const saidYes = rsvp?.response === 'yes';
    const fields = await listFields(pool, party.id);
    const showsOthers = party.guestListVisibility !== 'hidden' || party.showPotluck;
    const invites = showsOthers ? await listInvites(pool, party.id) : [];
    const rsvps = showsOthers ? await listRsvps(pool, party.id) : [];
    return renderPartyPage(party, {
      extraDetails: await listExtraDetails(pool, party.id),
      saidYes,
      food: foodView(party, fields, potluckDishes(party, fields, invites, rsvps)),
      calendarUrl: `${path}/calendar.ics`,
      themePath: themePath(visit),
      opening: opening ? { guestName: inviteName(invite), partyUrl: `${path}/party` } : null,
      viewed: viewedToken === undefined ? null : { url: `${path}/viewed`, csrfToken: viewedToken },
      guest: {
        path,
        name: inviteName(invite),
        personalMessage: invite.personalMessage,
        justSaved: justSaved === 'rsvp' && rsvp !== null,
        reply: rsvp && replyText(rsvp, replyLabels(party)),
        deadline: party.rsvpDeadlineAt && momentText(party.rsvpDeadlineAt, party.timezone),
        closed: rsvpClosed(party, rsvp !== null, new Date()) !== null,
        dateVote: await dateVote(visit, justSaved === 'votes'),
        photosPath: await photosPath(visit),
        guestList: guestList(party.guestListVisibility, invites, rsvps),
        mailingAddress: party.askMailingAddress
          ? {
              given: (await membersWithAddress(invite)).length === invite.members.length,
              justSaved: justSaved === 'address',
            }
          : null,
      },
    });
  }

  async function rsvpPage(
    request: FastifyRequest<GuestRoute>,
    reply: FastifyReply,
    visit: Visit,
    submitted?: { values?: FormValues; errors: Record<string, string> },
  ): Promise<FastifyReply> {
    const { invite, party, path } = visit;
    const rsvp = await findRsvp(pool, invite.id);
    const fields = await listFields(pool, party.id);
    const spec = rsvpFormSpec(party, invite, fields);
    const places = placesFor(party, await listRsvps(pool, party.id), invite.id);
    const people = spec.members.length + spec.plusOnes;
    const saved = rsvp ? rsvpFormValues(spec, rsvp) : {};
    return html(
      reply,
      renderView('guest/rsvp', {
        title: party.title,
        theme: themeView(party, themePath(visit)),
        path,
        name: inviteName(invite),
        csrfToken: formToken(request, reply),
        closed: rsvpClosed(party, rsvp !== null, new Date()),
        replyLabels: replyLabels(party),
        saved: rsvp && readableRsvp(invite, spec.fields, rsvp),
        deadline: party.rsvpDeadlineAt && momentText(party.rsvpDeadlineAt, party.timezone),
        // Only worth saying when it limits this guest.
        places: places !== null && places < people ? placesText(places) : null,
        ...rsvpFormView(spec, {
          version: rsvp?.version ?? 0,
          values: submitted?.values ?? saved,
          errors: submitted?.errors ?? {},
        }),
      }),
    );
  }

  async function addressPage(
    request: FastifyRequest<GuestRoute>,
    reply: FastifyReply,
    visit: Visit,
    submitted?: { values: Record<string, unknown>; errors: FieldErrors },
  ): Promise<FastifyReply> {
    const { invite, party, path } = visit;
    const { members } = invite;
    const saved = await membersWithAddress(invite);
    const without = members.filter((member) => !saved.includes(member));
    const ticked = submitted
      ? [submitted.values['contact_ids'] ?? []].flat().map(Number)
      : (without.length > 0 ? without : members).map(({ contactId }) => contactId);
    return html(
      reply,
      renderView('guest/address', {
        title: party.title,
        theme: themeView(party, themePath(visit)),
        path,
        name: inviteName(invite),
        csrfToken: formToken(request, reply),
        members: members.map(({ contactId, name }) => ({ contactId, name })),
        savedNames: new Intl.ListFormat('en-US').format(saved.map(({ name }) => name)),
        ticked,
        values: submitted?.values ?? {},
        errors: submitted?.errors ?? {},
      }),
    );
  }

  return async (app: FastifyInstance): Promise<void> => {
    app.addHook('onRequest', securityHeaders);
    app.addHook('onRequest', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
    });
    app.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.statusCode ?? 500;
      if (status >= 500) request.log.error({ err: error }, 'guest request failed');
      return html(
        reply.code(status),
        renderView('guest/error', {
          title: status >= 500 ? 'Something went wrong' : 'That did not work',
          message:
            status >= 500 ? 'The server could not finish this. Please try again.' : error.message,
        }),
      );
    });
    await app.register(formbody);

    app.get<GuestRoute>('/i/:token', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      await recordLook(request, visit, 'link_opened');
      guestCookie(request, reply);
      const plays =
        visit.party.theme.template !== null && request.cookies[OPENED_COOKIE] === undefined;
      return reply.redirect(`${visit.path}/${plays ? 'invite' : 'party'}`, 303);
    });

    app.get<GuestRoute>('/i/:token/invite', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      if (visit.party.theme.template === null) return reply.redirect(`${visit.path}/party`, 303);
      const viewedToken = formToken(request, reply);
      return html(reply, await partyPage(visit, { opening: true, viewedToken }));
    });

    app.post<GuestRoute>('/i/:token/viewed', async (request, reply) => {
      const visit = await visitOf(request, pagePartLimit);
      if (hasEnded(visit)) return reply.code(204).send();
      checkCsrf(request);
      await recordView(pool, visit.invite.id, request.headers['user-agent']);
      if (visit.party.theme.template !== null) {
        reply.setCookie(OPENED_COOKIE, '1', { ...COOKIE_OPTIONS, path: visit.path });
      }
      return reply.code(204).send();
    });

    app.get<ThemeFileRoute>('/i/:token/theme/:file', async (request, reply) => {
      const visit = await visitOf(request, pagePartLimit);
      if (hasEnded(visit)) throw new NoInviteError();
      return sendThemeFile(reply, images, {
        theme: visit.party.theme,
        file: request.params.file,
        path: themePath(visit),
      });
    });

    app.get<GuestRoute & { Querystring: Partial<Record<Saved, string>> }>(
      '/i/:token/party',
      async (request, reply) => {
        const visit = await visitOf(request);
        if (hasEnded(visit)) return endedPage(reply, visit);
        const justSaved = SAVED.find((part) => request.query[part] === 'saved') ?? null;
        // With a theme, seeing the invitation means opening it.
        const plain = visit.party.theme.template === null;
        return html(
          reply,
          await partyPage(visit, {
            justSaved,
            ...(plain ? { viewedToken: formToken(request, reply) } : {}),
          }),
        );
      },
    );

    app.get<GuestRoute>('/i/:token/dates', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      // An old link or a page left open leads to the date that was picked.
      if (!visit.party.dateVoteOpen) return reply.redirect(`${visit.path}/party`, 303);
      return datesPage(request, reply, visit);
    });

    app.post<GuestRoute>('/i/:token/dates', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      if (!submitLimit.use(String(visit.invite.id))) {
        throw new RequestError(429, 'Too many tries. Wait a minute, then send it again.');
      }
      checkCsrf(request);
      const values = request.body as Record<string, unknown>;
      const result = await submitVotes(pool, visit.invite, values);
      switch (result.outcome) {
        case 'saved':
          return reply.redirect(`${visit.path}/party?votes=saved`, 303);
        case 'gone':
          throw new NoInviteError();
        case 'closed':
          throw new RequestError(
            409,
            'Voting is over, so your votes were not saved. Open your invitation link again to see the date.',
          );
        case 'invalid':
          return datesPage(request, reply.code(422), visit, { values, errors: result.errors });
      }
    });

    app.get<GuestRoute>('/i/:token/rsvp', async (request, reply) => {
      const visit = await visitOf(request);
      return hasEnded(visit) ? endedPage(reply, visit) : rsvpPage(request, reply, visit);
    });

    app.post<GuestRoute>('/i/:token/rsvp', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      if (!submitLimit.use(String(visit.invite.id))) {
        throw new RequestError(429, 'Too many tries. Wait a minute, then send it again.');
      }
      checkCsrf(request);
      const values = request.body as FormValues;
      const result = await submitRsvp(pool, visit.invite, values, {
        userAgent: request.headers['user-agent'],
        confirm: (connection, party, invite) =>
          queueConfirmation(connection, outbox, party, invite),
      });
      switch (result.outcome) {
        case 'saved':
          return reply.redirect(`${visit.path}/party?rsvp=saved`, 303);
        case 'gone':
          throw new NoInviteError();
        case 'closed':
          return rsvpPage(request, reply.code(409), visit);
        case 'changed':
          return rsvpPage(request, reply.code(409), visit, {
            errors: {
              form: 'This RSVP or its questions changed while you had the page open, so your answers were not saved. Here is the latest version.',
            },
          });
        case 'invalid':
          return rsvpPage(request, reply.code(422), visit, { values, errors: result.errors });
      }
    });

    app.get<GuestRoute>('/i/:token/address', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      if (!visit.party.askMailingAddress) return reply.redirect(`${visit.path}/party`, 303);
      return addressPage(request, reply, visit);
    });

    app.post<GuestRoute>('/i/:token/address', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      if (!submitLimit.use(String(visit.invite.id))) {
        throw new RequestError(429, 'Too many tries. Wait a minute, then send it again.');
      }
      checkCsrf(request);
      const values = request.body as Record<string, unknown>;
      const result = await giveAddress(pool, visit.invite, values);
      switch (result.outcome) {
        case 'saved':
          request.log.info(
            { inviteId: visit.invite.id, contacts: result.contacts },
            'guest sent a mailing address',
          );
          return reply.redirect(`${visit.path}/party?address=saved`, 303);
        case 'gone':
          throw new NoInviteError();
        case 'not_asked':
          throw new RequestError(
            409,
            'Your host no longer asks for addresses, so yours was not saved.',
          );
        case 'invalid':
          return addressPage(request, reply.code(422), visit, { values, errors: result.errors });
      }
    });

    app.get<GuestRoute>('/i/:token/calendar.ics', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      if (visit.party.dateVoteOpen) throw new RequestError(404, 'The date is not set yet.');
      const rsvp = await findRsvp(pool, visit.invite.id);
      return reply
        .type('text/calendar; charset=utf-8')
        .header('content-disposition', `attachment; filename="${visit.party.slug}.ics"`)
        .send(partyCalendar(visit.party, rsvp?.response === 'yes'));
    });

    // Also after the party has ended, which is when most photos are there.
    app.get<GuestRoute>('/i/:token/photos', async (request, reply) => {
      const visit = await visitOf(request);
      const isOpen = await photos?.isOpenToGuests(pool, visit.party);
      const gallery = isOpen ? await photos?.guestUrl(pool, visit.party.id) : null;
      if (!gallery) throw new RequestError(404, 'There are no photos to see yet.');
      await recordLook(request, visit, 'gallery_link_clicked');
      return reply.redirect(gallery, 303);
    });

    app.get<GuestRoute>('/i/:token/qr.svg', async (request, reply) => {
      const visit = await visitOf(request);
      if (hasEnded(visit)) return endedPage(reply, visit);
      return reply.type('image/svg+xml').send(await qrSvg(new URL(visit.path, baseUrl).href));
    });
  };
}
