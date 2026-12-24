import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { votedInviteIds } from '../dates/repository.ts';
import { inTransaction } from '../db/transaction.ts';
import { guestValues } from '../email/guest-email.ts';
import { alreadyEmailed } from '../email/messages.ts';
import { fillText, VARIABLES } from '../email/render.ts';
import {
  findTemplate,
  GUEST_TEXTS,
  MAX_TEXT_LENGTH,
  saveTemplate,
  textError,
  type GuestTextKind,
} from '../email/templates.ts';
import { RequestError } from '../http/errors.ts';
import { cleanText, idText, parseForm, parseQuery } from '../http/forms.ts';
import { requireOpenParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { momentText } from '../party-time.ts';
import type { PhotoGalleries } from '../photos/galleries.ts';
import { listRsvps } from '../rsvp/repository.ts';
import { inviteName, isHeld, listInvites, type Invite } from './repository.ts';
import { inviteService } from './service.ts';
import type { InviteLinks } from './token.ts';

const LISTS = { new: 'Not invited yet', waiting: 'No reply yet', all: 'Everyone' } as const;
const list = z.enum(Object.keys(LISTS) as [keyof typeof LISTS, ...(keyof typeof LISTS)[]]);
const kind = z.enum(Object.keys(GUEST_TEXTS) as [GuestTextKind, ...GuestTextKind[]]);

const pageQuery = z.object({
  show: list.default('new'),
  /** Shows only this invite, whatever list it is on. */
  invite: idText.optional(),
  done: z.enum(['party', 'all']).optional().catch(undefined),
});
const backForm = z.object({ show: list, invite: z.union([z.literal(''), idText]).default('') });
const wordingForm = backForm.extend({
  kind,
  scope: z.enum(['party', 'all']),
  text: z.string().default('').transform(cleanText),
});

interface PartyRoute {
  Params: { slug: string };
}
interface InviteRoute {
  Params: { slug: string; id: string };
}

/** Messages with each guest's link, for admins to send from their own phone or chat app. */
export function linkPages(
  pool: Pool,
  links: InviteLinks,
  photos: PhotoGalleries | null,
): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool, links, photos);
    },
  };
}

function registerRoutes(
  app: FastifyInstance,
  auth: AdminAuth,
  pool: Pool,
  links: InviteLinks,
  photos: PhotoGalleries | null,
): void {
  const service = inviteService(pool, links, auth.recordAudit);
  type View = z.output<typeof backForm>;
  const address = (party: Party, { show, invite }: View, extra = '') =>
    `/admin/parties/${party.slug}/links?show=${show}${invite === '' ? '' : `&invite=${invite}`}${extra}`;

  /** Null if the link cannot be read, which means APP_ENCRYPTION_KEY has changed. */
  function linkOf(request: FastifyRequest, invite: Invite): string | null {
    try {
      return links.url(invite.sealedToken);
    } catch (error) {
      request.log.error({ err: error, inviteId: invite.id }, 'cannot decrypt an invite link');
      return null;
    }
  }

  async function page(
    request: FastifyRequest,
    reply: FastifyReply,
    party: Party,
    view: View,
    { draft, notice }: { draft?: { text: string; error: string }; notice?: string } = {},
  ): Promise<FastifyReply> {
    const { show, invite: only } = view;
    const invites = (await listInvites(pool, party.id)).filter(
      (invite) => invite.revokedAt === null && !isHeld(invite),
    );
    const replies = new Map((await listRsvps(pool, party.id)).map((rsvp) => [rsvp.inviteId, rsvp]));
    const emailed = await alreadyEmailed(pool, party.id, 'invite');
    const wasEmailed = ({ members }: Invite) =>
      members.some(({ contactId }) => emailed.has(contactId));
    const voted = await votedInviteIds(pool, party.id);
    const lists = {
      new: invites.filter(
        (invite) => invite.linkSentAt === null && !wasEmailed(invite) && !replies.has(invite.id),
      ),
      waiting: invites.filter(({ id }) => !(party.dateVoteOpen ? voted : replies).has(id)),
      all: invites,
    };
    const shown = only === '' ? lists[show] : invites.filter(({ id }) => id === only);
    if (only !== '' && shown.length === 0) {
      throw new RequestError(404, 'This invite does not exist, or its link does not work.');
    }
    const hasPhotos = (await photos?.isOpenToGuests(pool, party)) ?? false;
    const kind: GuestTextKind = party.dateVoteOpen
      ? 'text_date_poll'
      : show === 'waiting'
        ? 'text_reminder'
        : 'text_invite';
    const { bodyMd: saved } = await findTemplate(pool, party.id, kind);

    return reply.adminView('admin/invites/links', {
      title: 'Send links',
      party,
      notice,
      show,
      only,
      kind,
      lists: Object.entries(LISTS).map(([name, label]) => ({
        name,
        label: party.dateVoteOpen && name === 'waiting' ? 'No vote yet' : label,
        count: lists[name as keyof typeof LISTS].length,
      })),
      text: draft?.text ?? saved,
      textError: draft?.error,
      maxText: MAX_TEXT_LENGTH,
      variables: Object.entries(VARIABLES).map(([name, hint]) => ({ name, hint })),
      guests: shown.map((invite) => {
        const url = linkOf(request, invite);
        return {
          id: invite.id,
          name: inviteName(invite),
          url,
          message:
            url &&
            fillText(
              saved,
              guestValues(
                {
                  party,
                  invite,
                  member: {
                    name: inviteName(invite),
                    firstName: new Intl.ListFormat('en-US').format(
                      invite.members.map(({ firstName }) => firstName),
                    ),
                  },
                  hasPhotos,
                  saidYes: replies.get(invite.id)?.response === 'yes',
                  rsvp: replies.get(invite.id) ?? null,
                },
                url,
              ),
            ),
          emailed: wasEmailed(invite),
          sent: invite.linkSentAt && momentText(invite.linkSentAt, party.timezone),
        };
      }),
    });
  }

  const readBack = (body: unknown): View => {
    const form = parseForm(backForm, body);
    if (!form.success)
      throw new RequestError(400, 'This form is not valid. Go back and try again.');
    return form.data;
  };

  app.get<PartyRoute>('/:slug/links', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const { show, invite = '', done } = parseQuery(pageQuery, request.query);
    const saved = done === 'party' ? 'for this party' : 'as the default for every party';
    return page(
      request,
      reply,
      party,
      { show, invite },
      done ? { notice: `Wording saved ${saved}.` } : {},
    );
  });

  app.post<PartyRoute>('/:slug/links/wording', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(wordingForm, request.body);
    if (!form.success)
      throw new RequestError(400, 'This form is not valid. Go back and try again.');
    const { kind, scope, text, show, invite } = form.data;
    const error = textError(text);
    if (error !== undefined) {
      return page(request, reply.code(422), party, { show, invite }, { draft: { text, error } });
    }
    await inTransaction(pool, async (connection) => {
      const template = { subject: '', bodyMd: text };
      await saveTemplate(connection, scope === 'party' ? party.id : null, kind, template);
      await auth.recordAudit(connection, {
        adminId: currentAdmin(request).id,
        action: 'email.save_wording',
        entityType: 'party',
        entityId: party.id,
        details: { slug: party.slug, kind, scope },
      });
    });
    return reply.redirect(address(party, { show, invite }, `&done=${scope}`), 303);
  });

  for (const [path, sent] of [
    ['sent', true],
    ['not-sent', false],
  ] as const) {
    app.post<InviteRoute>(`/:slug/links/:id/${path}`, async (request, reply) => {
      const party = await requireOpenParty(pool, request.params.slug);
      const id = idText.safeParse(request.params.id).data;
      if (id === undefined) throw new RequestError(404, 'This invite does not exist.');
      const view = readBack(request.body);
      await service.linkSent(currentAdmin(request).id, party, id, sent);
      return reply.redirect(address(party, view), 303);
    });
  }
}
