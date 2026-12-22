import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import type { EmailOutbox } from '../email/outbox.ts';
import { renderGuestEmail } from '../email/guest-email.ts';
import { LINKS, usesVariable, type EmailTemplate } from '../email/render.ts';
import {
  MAX_BODY_LENGTH,
  MAX_SUBJECT_LENGTH,
  saveTemplate,
  templateErrors,
} from '../email/templates.ts';
import { RequestError } from '../http/errors.ts';
import { cleanLine, cleanText, idText, parseForm, type FieldErrors } from '../http/forms.ts';
import { inviteName, lockGuestList, type InviteMember } from '../invites/repository.ts';
import type { InviteLinks } from '../invites/token.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import type { PhotoGalleries } from '../photos/galleries.ts';
import { momentText } from '../party-time.ts';
import { listFields } from '../rsvp/repository.ts';
import { readableRsvp } from '../rsvp/service.ts';
import { deleteNote, saveNote } from './notes.ts';
import {
  canThank,
  chosenThankYous,
  listThankYous,
  reviewFingerprint,
  sendThankYous,
  usualRecipients,
  type Presence,
  type ThankYou,
  type ThankYous,
} from './thank-you.ts';

/** Checkboxes with one name: one ticked box arrives as text, several as an array. */
const idList = z.union([z.array(idText), idText.transform((id) => [id])]).default([]);
const reviewForm = z.strictObject({ invite_ids: idList });
const sendForm = z.strictObject({
  invite_ids: idList,
  contact_ids: idList,
  review: z.string().max(100),
});
/** Only their type is checked here. templateErrors has the rules. */
const templateForm = z.strictObject({
  subject: z.string().transform(cleanLine),
  body: z.string().transform(cleanText),
});
const noteForm = z.strictObject({ body: z.string().transform(cleanText) });

/** Who comes first in the list of guests. */
const ORDER: readonly Presence[] = ['came', 'said_yes', 'unmarked', 'absent'];

const NOTICES = {
  template: 'The message for everyone is saved.',
  note: 'The note is saved.',
  reset: 'This guest gets the message for everyone again.',
} as const;

/** What is wrong with a message, by form field, or null when it can be saved. */
function messageErrors(template: EmailTemplate): FieldErrors | null {
  const { subject, bodyMd } = templateErrors(template);
  if (subject === undefined && bodyMd === undefined) return null;
  return { subject, body: bodyMd };
}

interface PartyRoute {
  Params: { slug: string };
  Querystring: { done?: string; sent?: string };
}
interface NoteRoute extends PartyRoute {
  Params: { slug: string; id: string };
}

/** Where admins write, review and send the thank-you notes of a party. */
export function thankYouPages(
  pool: Pool,
  outbox: EmailOutbox,
  links: InviteLinks,
  photos: PhotoGalleries | null,
): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerRoutes(app, auth, pool, outbox, links, photos);
    },
  };
}

function registerRoutes(
  app: FastifyInstance,
  auth: AdminAuth,
  pool: Pool,
  outbox: EmailOutbox,
  links: InviteLinks,
  photos: PhotoGalleries | null,
): void {
  const hasGallery = async (party: Party) => (await photos?.isOpenToGuests(pool, party)) ?? false;
  const pathOf = (party: Party) => `/admin/parties/${party.slug}/thank-you`;

  function notice(request: FastifyRequest<PartyRoute>): string | undefined {
    const { done = '', sent = '' } = request.query;
    if (/^\d{1,5}$/.test(sent)) {
      return `${sent} thank-you ${sent === '1' ? 'email is' : 'emails are'} on the way. Large batches can take a while.`;
    }
    return Object.hasOwn(NOTICES, done) ? NOTICES[done as keyof typeof NOTICES] : undefined;
  }

  function emailTexts({ emails, invite }: ThankYou, party: Party) {
    const texts = {
      queued: 'Waiting to be sent',
      sending: 'Being sent',
      sent: 'Sent',
      failed: 'Could not be sent',
      cancelled: 'Not sent',
    } as const;
    return emails.map(({ contactId, to, status, sentAt, queuedAt, lastError, openedAt }) => ({
      name: invite.members.find((member) => member.contactId === contactId)?.name ?? to,
      status: openedAt === null ? texts[status] : 'Sent, probably opened',
      when: momentText(sentAt ?? queuedAt, party.timezone),
      error: status === 'failed' || status === 'cancelled' ? lastError : null,
    }));
  }

  /** Why notes cannot be sent right now, or null when they can. */
  function sendBlock(party: Party): string | null {
    if (party.archivedAt !== null) return 'This party is archived. Restore it to send notes.';
    if (!outbox.enabled) return 'Email is not set up on the server yet, so notes cannot be sent.';
    if (!canThank(party, new Date())) {
      return 'You can write notes now and send them once the party has started.';
    }
    return null;
  }

  async function listPage(
    reply: FastifyReply,
    party: Party,
    submitted: {
      notice?: string | undefined;
      error?: string;
      values?: { subject: string; body: string };
      errors?: FieldErrors;
    } = {},
  ) {
    const { template, guests } = await listThankYous(pool, party.id);
    // Once attendance is marked, a yes that nobody confirmed is not enough to pre-select.
    const marked = guests.some(({ came }) => came !== null);
    return reply.adminView('admin/follow-up/thank-you', {
      title: 'Thank-you notes',
      party,
      notice: submitted.notice,
      error: submitted.error,
      errors: submitted.errors ?? {},
      values: submitted.values ?? { subject: template.subject, body: template.bodyMd },
      maxSubject: MAX_SUBJECT_LENGTH,
      maxBody: MAX_BODY_LENGTH,
      sendBlock: sendBlock(party),
      marked,
      guests: guests
        .map((guest) => ({
          id: guest.invite.id,
          name: inviteName(guest.invite),
          presence: guest.presence,
          personal: guest.personal,
          canSend: guest.recipients.length > 0,
          hasEmail: guest.invite.members.some(({ email }) => email !== null),
          emails: emailTexts(guest, party),
          checked:
            usualRecipients([guest]).length > 0 &&
            (guest.presence === 'came' || (!marked && guest.presence === 'said_yes')),
        }))
        .sort((a, b) => ORDER.indexOf(a.presence) - ORDER.indexOf(b.presence)),
    });
  }

  app.get<PartyRoute>('/:slug/thank-you', async (request, reply) =>
    listPage(reply, await requireParty(pool, request.params.slug), { notice: notice(request) }),
  );

  /** Saves a change together with its audit entry. */
  function change(
    request: FastifyRequest,
    party: Party,
    action: string,
    inviteId: number | null,
    work: (connection: PoolConnection) => Promise<void>,
  ): Promise<void> {
    return inTransaction(pool, async (connection) => {
      await lockGuestList(connection, party.id);
      await work(connection);
      await auth.recordAudit(connection, {
        adminId: currentAdmin(request).id,
        action,
        entityType: inviteId === null ? 'party' : 'invite',
        entityId: inviteId ?? party.id,
        details: { slug: party.slug },
      });
    });
  }

  app.post<PartyRoute>('/:slug/thank-you', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(templateForm, request.body);
    if (!form.success) throw new RequestError(400, 'This form is incomplete. Open it again.');
    const { subject, body } = form.data;
    const errors = messageErrors({ subject, bodyMd: body });
    if (errors !== null) return listPage(reply.code(422), party, { values: form.data, errors });
    await change(request, party, 'thank_you.template', null, (connection) =>
      saveTemplate(connection, party.id, 'thank_you', { subject, bodyMd: body }),
    );
    return reply.redirect(`${pathOf(party)}?done=template`, 303);
  });

  async function reviewPage(
    reply: FastifyReply,
    party: Party,
    thankYous: ThankYous,
    inviteIds: readonly number[],
    submitted: { error?: string; contactIds?: readonly number[] } = {},
  ) {
    const chosen = chosenThankYous(thankYous, inviteIds);
    if (chosen.length === 0) {
      return listPage(reply.code(422), party, {
        error: 'Tick at least one guest who has an email address and was not thanked yet.',
      });
    }
    const hasPhotos = await hasGallery(party);
    const ticked = submitted.contactIds ?? usualRecipients(chosen);
    return reply.adminView('admin/follow-up/thank-you-review', {
      title: 'Check your thank-you notes',
      party,
      error: submitted.error,
      review: reviewFingerprint(chosen),
      notes: chosen.map(({ invite, rsvp, subject, bodyMd, recipients, personal }) => ({
        id: invite.id,
        name: inviteName(invite),
        personal,
        emails: recipients.map((member) => ({
          contactId: member.contactId,
          to: `${member.name} (${member.email})`,
          notComing: member.notComing,
          checked: ticked.includes(member.contactId),
          preview: renderGuestEmail(
            { subject, bodyMd },
            { party, invite, member, saidYes: rsvp?.response === 'yes', hasPhotos },
          ),
        })),
      })),
    });
  }

  app.post<PartyRoute>('/:slug/thank-you/review', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const block = sendBlock(party);
    if (block !== null) throw new RequestError(409, block);
    const form = parseForm(reviewForm, request.body);
    const inviteIds = form.success ? form.data.invite_ids : [];
    return reviewPage(reply, party, await listThankYous(pool, party.id), inviteIds);
  });

  app.post<PartyRoute>('/:slug/thank-you/send', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const block = sendBlock(party);
    if (block !== null) throw new RequestError(409, block);
    const form = parseForm(sendForm, request.body);
    if (!form.success) throw new RequestError(400, 'Open the review again and send from there.');
    const { invite_ids: inviteIds, contact_ids: contactIds, review: fingerprint } = form.data;
    if (contactIds.length === 0) {
      const latest = await listThankYous(pool, party.id);
      const error = 'Nothing was sent. Tick at least one person.';
      return reviewPage(reply.code(422), party, latest, inviteIds, { error, contactIds });
    }
    const queued = await sendThankYous(pool, outbox, auth.recordAudit, {
      adminId: currentAdmin(request).id,
      party,
      inviteIds,
      contactIds,
      fingerprint,
    });
    if (queued === null) {
      const latest = await listThankYous(pool, party.id);
      return reviewPage(reply.code(409), party, latest, inviteIds, {
        error:
          'Nothing was sent, because a note, a guest or an address changed since you checked. Here is the latest version.',
        contactIds,
      });
    }
    return reply.redirect(`${pathOf(party)}?sent=${queued}`, 303);
  });

  async function requireNote(party: Party, id: string): Promise<ThankYou> {
    const inviteId = idText.safeParse(id).data;
    const { guests } = await listThankYous(pool, party.id);
    const found = guests.find(({ invite }) => invite.id === inviteId);
    if (!found) throw new RequestError(404, 'This invite does not exist, or its link is off.');
    return found;
  }

  const isDone = ({ emails, recipients }: ThankYou) => emails.length > 0 && recipients.length === 0;

  async function requireUnsentNote(party: Party, id: string): Promise<ThankYou> {
    const note = await requireNote(party, id);
    if (isDone(note)) throw new RequestError(409, 'This guest was already thanked.');
    return note;
  }

  /**
   * The saved note as text for one person, with their real link if it has one. Null if that
   * link cannot be read, which means APP_ENCRYPTION_KEY has changed.
   */
  function noteText(
    request: FastifyRequest,
    party: Party,
    { invite, rsvp, subject, bodyMd }: ThankYou,
    member: InviteMember,
    hasPhotos: boolean,
  ): string | null {
    let link: string | undefined;
    if ([...LINKS].some((name) => usesVariable(bodyMd, name))) {
      try {
        link = links.url(invite.sealedToken);
      } catch (error) {
        request.log.error({ err: error, inviteId: invite.id }, 'cannot decrypt an invite link');
        return null;
      }
    }
    const saidYes = rsvp?.response === 'yes';
    return renderGuestEmail(
      { subject, bodyMd },
      { party, invite, member, saidYes, hasPhotos },
      link,
    ).text;
  }

  async function notePage(
    request: FastifyRequest,
    reply: FastifyReply,
    party: Party,
    note: ThankYou,
    submitted: { notice?: string | undefined; body?: string; errors?: FieldErrors } = {},
  ) {
    const { invite, rsvp } = note;
    const hasPhotos = await hasGallery(party);
    return reply.adminView('admin/follow-up/thank-you-note', {
      title: `Thank ${inviteName(invite)}`,
      party,
      id: invite.id,
      notice: submitted.notice,
      errors: submitted.errors ?? {},
      note: submitted.body ?? note.bodyMd,
      maxBody: MAX_BODY_LENGTH,
      personal: note.personal,
      withoutEmail: invite.members
        .filter(({ email }) => email === null)
        .map((member) => ({
          contactId: member.contactId,
          name: member.name,
          text: noteText(request, party, note, member, hasPhotos),
        })),
      emails: emailTexts(note, party),
      done: isDone(note),
      rsvp: rsvp && readableRsvp(invite, await listFields(pool, party.id), rsvp),
    });
  }

  app.get<NoteRoute>('/:slug/thank-you/:id', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const note = await requireNote(party, request.params.id);
    return notePage(request, reply, party, note, { notice: notice(request) });
  });

  app.post<NoteRoute>('/:slug/thank-you/:id', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const note = await requireUnsentNote(party, request.params.id);
    const { id } = note.invite;
    const form = parseForm(noteForm, request.body);
    if (!form.success) throw new RequestError(400, 'This form is incomplete. Open it again.');
    const { body } = form.data;
    const errors = messageErrors({ subject: note.subject, bodyMd: body });
    if (errors?.['body'] !== undefined) {
      return notePage(request, reply.code(422), party, note, { body, errors });
    }
    await change(request, party, 'thank_you.note', id, (connection) =>
      saveNote(connection, currentAdmin(request).id, id, body),
    );
    return reply.redirect(`${pathOf(party)}/${id}?done=note`, 303);
  });

  app.post<NoteRoute>('/:slug/thank-you/:id/reset', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const { id } = (await requireUnsentNote(party, request.params.id)).invite;
    await change(request, party, 'thank_you.reset', id, (connection) => deleteNote(connection, id));
    return reply.redirect(`${pathOf(party)}/${id}?done=reset`, 303);
  });
}
