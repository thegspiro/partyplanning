import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { contactName, countContacts, listContacts, listTags } from '../contacts/repository.ts';
import { listEmails } from '../email/messages.ts';
import { GUEST_EMAILS } from '../email/templates.ts';
import { RequestError } from '../http/errors.ts';
import { cleanLine, idText, optionalText, parseForm, parseQuery } from '../http/forms.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import { MAX_PLUS_ONES } from '../parties/party-form.ts';
import type { Party } from '../parties/party.ts';
import { momentText } from '../party-time.ts';
import { rsvpFormView } from '../rsvp/form-view.ts';
import { rsvpFormValues, type FormValues } from '../rsvp/form.ts';
import { findRsvp, listFields, listHistory, listRsvps } from '../rsvp/repository.ts';
import { readableRsvp, replyText, rsvpFormSpec, submitRsvp } from '../rsvp/service.ts';
import { groupInvites } from './guest-groups.ts';
import { estimate, headcount } from './headcount.ts';
import { qrPng, qrSvg } from './qr.ts';
import {
  countOpens,
  firstViews,
  findInvite,
  GUESSES,
  invitedContactIds,
  inviteName,
  isHeld,
  listEvents,
  listInvites,
  type Guess,
  type Invite,
} from './repository.ts';
import { inviteService } from './service.ts';
import type { InviteLinks } from './token.ts';

/** Checkboxes with one name: one ticked box arrives as text, several as an array. */
const idList = z
  .union([z.array(idText), idText.transform((id) => [id])], { error: 'Choose at least one.' })
  .default([]);

const filterQuery = z.strictObject({
  q: z.string().trim().max(200).default(''),
  tag: z.union([z.literal('').transform(() => null), idText]).default(null),
});
const addForm = z.strictObject({
  contact_ids: idList,
  mode: z.enum(['each', 'together'], { error: 'Choose how to invite them.' }),
  household_name: optionalText(200, cleanLine),
  tier: z.enum(['1', '2'], { error: 'Choose when to invite them.' }).default('1').transform(Number),
});
const releaseForm = z.object({
  invite_ids: idList,
  all: z.literal('1').optional(),
});
const groupForm = z.strictObject({
  invite_ids: idList,
  household_name: optionalText(200, cleanLine),
});
const guessText = z
  .enum(['', ...GUESSES], { error: 'Choose one of the guesses.' })
  .transform((guess) => guess || null);
/** `guess_` and a contact id, with the guess the page showed before in `was_` and the same id. */
const guessForm = z
  .record(z.string().regex(/^(guess|was)_[1-9]\d{0,14}$/), guessText)
  .transform((fields) => {
    const chosen = new Map<number, Guess | null>();
    for (const [name, guess] of Object.entries(fields)) {
      const [kind, id] = name.split('_');
      // Another admin may have changed the rest since this page was opened.
      if (kind === 'guess' && guess !== fields[`was_${id}`]) chosen.set(Number(id), guess);
    }
    return chosen;
  });
const settingsForm = z.strictObject({
  household_name: optionalText(200, cleanLine),
  plus_ones: z
    .string()
    .trim()
    .default('')
    .refine(
      (text) => text === '' || (/^\d{1,3}$/.test(text) && Number(text) <= MAX_PLUS_ONES),
      `Enter a number from 0 to ${MAX_PLUS_ONES}, or leave it blank.`,
    )
    .transform((text) => (text === '' ? null : Number(text))),
  personal_message: optionalText(2000),
});

const NOTICES = {
  added: 'Invites added. Open one to copy its link.',
  none: 'Everyone you chose was already invited.',
  saved: 'Changes saved.',
  guesses: 'Guesses saved.',
  grouped: 'These people now share one invite. The links of the other invites stopped working.',
  split: 'Everyone now has their own invite. The first person kept the link.',
  revoked: 'Invite revoked. Its link no longer works.',
  link: 'This invite has a new link. The old one no longer works.',
  rsvp: 'RSVP saved.',
  over: 'RSVP saved. More people are now coming than the maximum headcount.',
  held: 'Invites added to the second tier. Their links work once you release them.',
  released: 'Released. Their links work now, so you can send them.',
  hold: 'Moved to the second tier. The link does not work until you release it.',
} as const;
type Notice = keyof typeof NOTICES;
const noticeQuery = z.object({
  done: z
    .enum(Object.keys(NOTICES) as [Notice, ...Notice[]])
    .optional()
    .catch(undefined),
});

function notice(request: FastifyRequest): string | undefined {
  const done = noticeQuery.safeParse(request.query).data?.done;
  return done && NOTICES[done];
}

const GUESS_LABELS: Record<Guess, string> = {
  likely: 'Likely',
  maybe: 'Maybe',
  unlikely: 'Unlikely',
};

const EVENT_TEXTS = {
  link_opened: 'Opened the link',
  invite_viewed: 'Saw the invitation',
  rsvp_submitted: 'Sent an RSVP',
  rsvp_updated: 'Changed the RSVP',
  email_opened: 'Probably opened an email',
  gallery_link_clicked: 'Opened the photos',
} as const;

interface PartyRoute {
  Params: { slug: string };
}
interface InviteRoute {
  Params: { slug: string; id: string };
}

/** The guest list, invite and tracking pages of a party. */
export function invitePages(pool: Pool, links: InviteLinks): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool, links);
    },
  };
}

function registerRoutes(
  app: FastifyInstance,
  auth: AdminAuth,
  pool: Pool,
  links: InviteLinks,
): void {
  const service = inviteService(pool, links, auth.recordAudit);
  const guestsPath = (party: Party) => `/admin/parties/${party.slug}/guests`;

  /** Null if the link cannot be read, which means APP_ENCRYPTION_KEY has changed. */
  function linkOf(request: FastifyRequest, invite: Invite): string | null {
    try {
      return links.url(invite.sealedToken);
    } catch (error) {
      request.log.error({ err: error, inviteId: invite.id }, 'cannot decrypt an invite link');
      return null;
    }
  }

  function requireLink(request: FastifyRequest, invite: Invite): string {
    const url = invite.revokedAt === null ? linkOf(request, invite) : null;
    if (url === null) throw new RequestError(409, 'This invite needs a new link first.');
    return url;
  }

  async function requireInvite(party: Party, id: string): Promise<Invite> {
    const inviteId = idText.safeParse(id).data;
    const invite = inviteId === undefined ? null : await findInvite(pool, party.id, inviteId);
    if (!invite) throw new RequestError(404, 'This invite does not exist.');
    return invite;
  }

  async function guestsPage(
    request: FastifyRequest,
    reply: FastifyReply,
    party: Party,
    error?: string,
  ) {
    const rsvps = new Map((await listRsvps(pool, party.id)).map((rsvp) => [rsvp.inviteId, rsvp]));
    const invites = await listInvites(pool, party.id);
    const count = headcount(party, invites, [...rsvps.values()]);
    const rows = invites.map((invite) => {
      const rsvp = rsvps.get(invite.id);
      return {
        ...invite,
        name: inviteName(invite),
        held: isHeld(invite),
        response: rsvp?.response ?? null,
        reply: rsvp ? replyText(rsvp) : null,
        plusOnes: invite.plusOnesOverride ?? party.defaultPlusOnes,
      };
    });
    return reply.adminView('admin/invites/list', {
      headcount: count,
      figure: { value: count.coming, label: 'coming' },
      estimate: estimate(party, invites, [...rsvps.values()]),
      guessLabels: GUESS_LABELS,
      title: 'Guests',
      party,
      notice: notice(request),
      error,
      invites: rows,
      groups: groupInvites(rows),
    });
  }

  app.get<PartyRoute>('/:slug/guests', async (request, reply) =>
    guestsPage(request, reply, await requireParty(pool, request.params.slug)),
  );

  async function addPage(
    request: FastifyRequest<PartyRoute>,
    reply: FastifyReply,
    party: Party,
    submitted: { error?: string; checked?: number[]; values?: FormValues } = {},
  ) {
    const { q, tag } =
      request.method === 'POST' ? { q: '', tag: null } : parseQuery(filterQuery, request.query);
    const filter = { search: q, tagId: tag, archived: false };
    const limit = await countContacts(pool, filter);
    const contacts = await listContacts(pool, filter, { limit, offset: 0 });
    const invited = await invitedContactIds(pool, party.id);
    return reply.adminView('admin/invites/add', {
      title: 'Invite people',
      party,
      filter,
      tags: await listTags(pool),
      contactName,
      contacts: contacts.filter((contact) => !invited.has(contact.id)),
      alreadyInvited: contacts.filter((contact) => invited.has(contact.id)).length,
      checked: submitted.checked ?? [],
      values: submitted.values ?? {},
      error: submitted.error,
    });
  }

  app.get<PartyRoute>('/:slug/guests/add', async (request, reply) =>
    addPage(request, reply, await requireOpenParty(pool, request.params.slug)),
  );

  app.post<PartyRoute>('/:slug/guests', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const adminId = currentAdmin(request).id;
    const form = parseForm(addForm, request.body);
    const contactIds = form.success ? form.data.contact_ids : [];
    const problem = !form.success
      ? (Object.values(form.errors)[0] ?? 'Check the form.')
      : contactIds.length === 0
        ? 'Tick at least one person.'
        : form.data.mode === 'together' && contactIds.length < 2
          ? 'Tick at least two people to share an invite.'
          : undefined;
    if (!form.success || problem !== undefined) {
      return addPage(request, reply.code(422), party, {
        ...(problem === undefined ? {} : { error: problem }),
        checked: contactIds,
        values: request.body as FormValues,
      });
    }
    const { tier } = form.data;
    let done: Notice = tier > 1 ? 'held' : 'added';
    if (form.data.mode === 'together') {
      await service.inviteTogether(adminId, party, contactIds, form.data.household_name, tier);
    } else if ((await service.inviteEach(adminId, party, contactIds, tier)) === 0) {
      done = 'none';
    }
    return reply.redirect(`${guestsPath(party)}?done=${done}`, 303);
  });

  app.post<PartyRoute>('/:slug/guests/group', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(groupForm, request.body);
    if (!form.success || form.data.invite_ids.length < 2) {
      return guestsPage(request, reply.code(422), party, 'Tick at least two invites to combine.');
    }
    const { invite_ids, household_name } = form.data;
    const id = await service.group(currentAdmin(request).id, party, invite_ids, household_name);
    return reply.redirect(`${guestsPath(party)}/${id}?done=grouped`, 303);
  });

  app.post<PartyRoute>('/:slug/guests/guesses', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(guessForm, request.body);
    if (!form.success) {
      return guestsPage(request, reply.code(422), party, 'Choose likely, maybe or unlikely.');
    }
    await service.guess(currentAdmin(request).id, party, form.data);
    return reply.redirect(`${guestsPath(party)}?done=guesses`, 303);
  });

  app.post<PartyRoute>('/:slug/guests/release', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(releaseForm, request.body);
    const chosen = form.success ? form.data.invite_ids : [];
    const ids =
      form.success && form.data.all
        ? (await listInvites(pool, party.id)).filter(isHeld).map(({ id }) => id)
        : chosen;
    if ((await service.release(currentAdmin(request).id, party, ids)) === 0) {
      const problem = 'Tick at least one second-tier invite to release.';
      return guestsPage(request, reply.code(422), party, problem);
    }
    return reply.redirect(`${guestsPath(party)}?done=released`, 303);
  });

  app.get<PartyRoute>('/:slug/guests/qr-sheet', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const cards = [];
    for (const invite of await listInvites(pool, party.id)) {
      const usable = invite.revokedAt === null && !isHeld(invite);
      const url = usable ? linkOf(request, invite) : null;
      if (url === null) continue;
      const image = `data:image/svg+xml,${encodeURIComponent(await qrSvg(url))}`;
      cards.push({ name: inviteName(invite), url, image });
    }
    return reply.adminView('admin/invites/qr-sheet', {
      title: `QR codes: ${party.title}`,
      party,
      cards,
    });
  });

  async function invitePage(
    request: FastifyRequest,
    reply: FastifyReply,
    party: Party,
    invite: Invite,
    submitted?: { values: FormValues; errors: Partial<Record<string, string>> },
  ) {
    const rsvp = await findRsvp(pool, invite.id);
    const history = await listHistory(pool, invite.id);
    const when = (at: Date) => momentText(at, party.timezone);
    const emails = await listEmails(pool, { partyId: party.id, inviteId: invite.id });
    const timeline = [
      ...(await listEvents(pool, invite.id)).map(({ type, occurredAt }) => ({
        at: occurredAt,
        text: EVENT_TEXTS[type],
      })),
      ...history
        .filter(({ changedBy }) => changedBy === 'admin')
        .map(({ changedAt, adminName }) => ({
          at: changedAt,
          text: `RSVP entered by ${adminName ?? 'an admin'}`,
        })),
      ...emails.flatMap(({ sentAt, kind, to }) =>
        sentAt ? [{ at: sentAt, text: `Emailed “${GUEST_EMAILS[kind].label}” to ${to}` }] : [],
      ),
      ...(invite.linkSentAt ? [{ at: invite.linkSentAt, text: 'Link sent by an admin' }] : []),
      { at: invite.createdAt, text: 'Invite created' },
      ...(invite.releasedAt ? [{ at: invite.releasedAt, text: 'Invite released' }] : []),
      ...(invite.revokedAt ? [{ at: invite.revokedAt, text: 'Invite revoked' }] : []),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    return reply.adminView('admin/invites/show', {
      title: inviteName(invite),
      party,
      invite,
      held: isHeld(invite),
      // The first email is the invitation. After that, any news.
      emailKind: emails.some(({ sentAt }) => sentAt !== null) ? 'custom' : 'invite',
      url: invite.revokedAt === null ? linkOf(request, invite) : null,
      notice: notice(request),
      values: submitted?.values ?? {
        household_name: invite.householdName,
        plus_ones: invite.plusOnesOverride,
        personal_message: invite.personalMessage,
      },
      errors: submitted?.errors ?? {},
      maxPlusOnes: MAX_PLUS_ONES,
      rsvp: rsvp && readableRsvp(invite, await listFields(pool, party.id), rsvp),
      // The newest version is the RSVP itself.
      earlier: history.slice(1).map(({ snapshot, changedAt, changedBy, adminName }) => ({
        snapshot,
        when: when(changedAt),
        by: changedBy === 'guest' ? 'the guest' : (adminName ?? 'an admin'),
      })),
      timeline: timeline.map(({ at, text }) => ({ when: when(at), text })),
    });
  }

  app.get<InviteRoute>('/:slug/guests/:id', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    return invitePage(request, reply, party, await requireInvite(party, request.params.id));
  });

  app.post<InviteRoute>('/:slug/guests/:id', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const invite = await requireInvite(party, request.params.id);
    const form = parseForm(settingsForm, request.body);
    if (!form.success) {
      const values = request.body as FormValues;
      return invitePage(request, reply.code(422), party, invite, { values, errors: form.errors });
    }
    await service.update(currentAdmin(request).id, party, invite.id, {
      householdName: form.data.household_name,
      plusOnesOverride: form.data.plus_ones,
      personalMessage: form.data.personal_message,
    });
    return reply.redirect(`${guestsPath(party)}/${invite.id}?done=saved`, 303);
  });

  for (const [path, work, done] of [
    ['revoke', service.revoke, 'revoked'],
    ['new-link', service.newLink, 'link'],
    ['split', service.split, 'split'],
    ['hold', service.hold, 'hold'],
    [
      'release',
      (adminId: number, party: Party, id: number) => service.release(adminId, party, [id]),
      'released',
    ],
  ] as const) {
    app.post<InviteRoute>(`/:slug/guests/:id/${path}`, async (request, reply) => {
      const party = await requireOpenParty(pool, request.params.slug);
      const invite = await requireInvite(party, request.params.id);
      await work(currentAdmin(request).id, party, invite.id);
      const next = path === 'split' ? guestsPath(party) : `${guestsPath(party)}/${invite.id}`;
      return reply.redirect(`${next}?done=${done}`, 303);
    });
  }

  for (const [extension, type, draw] of [
    ['svg', 'image/svg+xml', qrSvg],
    ['png', 'image/png', qrPng],
  ] as const) {
    app.get<InviteRoute>(`/:slug/guests/:id/qr.${extension}`, async (request, reply) => {
      const party = await requireParty(pool, request.params.slug);
      const invite = await requireInvite(party, request.params.id);
      const filename = `${party.slug}-${invite.id}.${extension}`;
      return reply
        .type(type)
        .header('content-disposition', `inline; filename="${filename}"`)
        .send(await draw(requireLink(request, invite)));
    });
  }

  async function rsvpPage(
    reply: FastifyReply,
    party: Party,
    invite: Invite,
    submitted?: { values?: FormValues; errors: Record<string, string> },
  ) {
    const rsvp = await findRsvp(pool, invite.id);
    const spec = rsvpFormSpec(party, invite, await listFields(pool, party.id));
    return reply.adminView('admin/invites/rsvp', {
      title: `RSVP for ${inviteName(invite)}`,
      party,
      invite,
      asAdmin: true,
      ...rsvpFormView(spec, {
        version: rsvp?.version ?? 0,
        values: submitted?.values ?? (rsvp ? rsvpFormValues(spec, rsvp) : {}),
        errors: submitted?.errors ?? {},
      }),
    });
  }

  app.get<InviteRoute>('/:slug/guests/:id/rsvp', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    return rsvpPage(reply, party, await requireInvite(party, request.params.id));
  });

  app.post<InviteRoute>('/:slug/guests/:id/rsvp', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const invite = await requireInvite(party, request.params.id);
    const adminId = currentAdmin(request).id;
    const values = (request.body ?? {}) as FormValues;
    const result = await submitRsvp(pool, invite, values, {
      adminId,
      audit: (connection) =>
        auth.recordAudit(connection, {
          adminId,
          action: 'rsvp.save',
          entityType: 'invite',
          entityId: invite.id,
          details: { party: party.slug },
        }),
    });
    switch (result.outcome) {
      case 'saved':
        return reply.redirect(
          `${guestsPath(party)}/${invite.id}?done=${result.overBy > 0 ? 'over' : 'rsvp'}`,
          303,
        );
      case 'invalid':
        return rsvpPage(reply.code(422), party, invite, { values, errors: result.errors });
      case 'changed':
        return rsvpPage(reply.code(409), party, invite, {
          errors: {
            form: 'This RSVP or its questions changed while you had the page open, so nothing was saved. Here is the latest version.',
          },
        });
      case 'closed':
      case 'gone':
        throw new RequestError(
          409,
          'This invite is revoked or not released yet, so nobody can reply to it.',
        );
    }
  });

  app.get<PartyRoute>('/:slug/tracking', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const invites = (await listInvites(pool, party.id)).filter(
      (invite) => !invite.revokedAt && !isHeld(invite),
    );
    const opens = await countOpens(pool, party.id);
    const emails = (await listEmails(pool, { partyId: party.id })).filter(({ sentAt }) => sentAt);
    const views = await firstViews(pool, party.id);
    const rsvps = new Map((await listRsvps(pool, party.id)).map((rsvp) => [rsvp.inviteId, rsvp]));
    const when = (at: Date | undefined) => (at ? momentText(at, party.timezone) : null);
    return reply.adminView('admin/invites/tracking', {
      title: 'Tracking',
      party,
      totals: {
        invites: invites.length,
        sent: invites.filter(
          ({ id, linkSentAt }) =>
            linkSentAt !== null || emails.some(({ inviteId }) => inviteId === id),
        ).length,
        // Someone whose RSVP an admin entered may never have opened the link.
        opened: invites.filter(({ id }) => opens.has(id)).length,
        viewed: invites.filter(({ id }) => views.has(id)).length,
        replied: invites.filter(({ id }) => rsvps.has(id)).length,
      },
      invites: invites.map((invite) => {
        const open = opens.get(invite.id);
        const rsvp = rsvps.get(invite.id);
        const received = emails.filter(({ inviteId }) => inviteId === invite.id);
        return {
          id: invite.id,
          name: inviteName(invite),
          lastEmailed: when(received[0]?.sentAt ?? undefined),
          linkSent: when(invite.linkSentAt ?? undefined),
          emailOpened: received.some(({ openedAt }) => openedAt !== null),
          opens: open?.opens ?? 0,
          firstOpened: when(open?.firstOpenedAt),
          lastOpened: when(open?.lastOpenedAt),
          viewed: when(views.get(invite.id)),
          reply: rsvp ? replyText(rsvp) : null,
          replied: when(rsvp?.firstSubmittedAt),
          changed: rsvp && rsvp.version > 1 ? when(rsvp.updatedAt) : null,
        };
      }),
    });
  });
}
