import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { RequestError } from '../http/errors.ts';
import { cleanLine, cleanText, idText, parseForm, parseQuery } from '../http/forms.ts';
import { findInvite, inviteName } from '../invites/repository.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import { hasStarted, type Party } from '../parties/party.ts';
import { momentText } from '../party-time.ts';
import type { PhotoGalleries } from '../photos/galleries.ts';
import type { Rsvp } from '../rsvp/repository.ts';
import { renderGuestEmail } from './guest-email.ts';
import {
  cancelQueued,
  countSentToday,
  emailProblems,
  listEmails,
  retryFailed,
} from './messages.ts';
import type { EmailOutbox } from './outbox.ts';
import {
  AUDIENCES,
  findRecipients,
  type Audience,
  type AudienceName,
  type Recipient,
} from './recipients.ts';
import { VARIABLES } from './render.ts';
import { canSend, sendBatch } from './service.ts';
import {
  findTemplate,
  GUEST_EMAILS,
  MAX_BODY_LENGTH,
  MAX_SUBJECT_LENGTH,
  saveTemplate,
  templateErrors,
} from './templates.ts';

/** What can be written here. The other kinds have pages of their own. */
const KINDS = {
  invite: ['new', 'waiting', 'all'],
  reminder: ['waiting'],
  date_poll: ['not_voted', 'all'],
  update: ['all', 'yes', 'maybe', 'waiting'],
  custom: ['all', 'yes', 'maybe', 'waiting'],
  photos: ['yes', 'all'],
  confirmation: ['all'],
} as const satisfies Partial<Record<keyof typeof GUEST_EMAILS, readonly AudienceName[]>>;
type Kind = keyof typeof KINDS;
/** Sent by the app itself, so admins only choose the wording. */
const AUTOMATIC: Kind = 'confirmation';

const kindField = z.enum(Object.keys(KINDS) as [Kind, ...Kind[]]);
const inviteField = z.union([z.literal('').transform(() => null), idText]).default(null);
const newQuery = z.object({ kind: kindField, invite: inviteField });
const composeForm = z.object({
  kind: kindField,
  who: z.enum(Object.keys(AUDIENCES) as [AudienceName, ...AudienceName[]], {
    error: 'Choose who gets this email.',
  }),
  invite: inviteField,
  subject: z.string().default('').transform(cleanLine),
  body: z.string().default('').transform(cleanText),
});
const sendForm = composeForm.extend({
  send_key: z.uuid(),
  expected: z
    .string()
    .regex(/^\d{1,6}$/)
    .transform(Number),
});
const wordingForm = composeForm.extend({ scope: z.enum(['party', 'all']) });

const NOTICES = {
  sent: 'Your emails are on their way. They go out one at a time, a few seconds apart.',
  retry: 'The failed emails will be tried again.',
  stopped: 'Emails that had not gone out yet were stopped.',
  party: 'Wording saved for this party.',
  all: 'Wording saved as the default for every party.',
  test: 'A test email to you is on its way.',
} as const;
const noticeQuery = z.object({
  done: z
    .enum(Object.keys(NOTICES) as [keyof typeof NOTICES, ...(keyof typeof NOTICES)[]])
    .optional()
    .catch(undefined),
});

function notice(request: FastifyRequest): string | undefined {
  const done = noticeQuery.safeParse(request.query).data?.done;
  return done && NOTICES[done];
}

interface PartyRoute {
  Params: { slug: string };
}

export interface EmailPagesOptions {
  pool: Pool;
  outbox: EmailOutbox;
  /** Who emails come from, or null while email is not set up. */
  from: { name: string; address: string } | null;
  dailyLimit: number;
  /** Null while photo galleries are not set up. */
  photos: PhotoGalleries | null;
}

/** A party's emails: writing, previewing and sending them, and what became of them. */
export function partyEmailPages(options: EmailPagesOptions): AdminPages {
  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      registerPartyRoutes(app, auth, options);
    },
  };
}

function registerPartyRoutes(
  app: FastifyInstance,
  auth: AdminAuth,
  { pool, outbox, dailyLimit, photos }: EmailPagesOptions,
): void {
  const kinds = (Object.keys(KINDS) as Kind[]).filter((kind) => kind !== 'photos' || photos);

  /** Why a party's guests cannot be sent to its photos, or null when they can. */
  async function photosProblem(party: Party): Promise<'no_gallery' | 'not_started' | null> {
    if (!(await photos?.isReady(pool, party.id))) return 'no_gallery';
    return hasStarted(party) ? null : 'not_started';
  }

  const emailPath = (party: Party) => `/admin/parties/${party.slug}/email`;

  app.get<PartyRoute>('/:slug/email', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    const emails = await listEmails(pool, { partyId: party.id });
    const names = await contactNames(party);
    const when = (at: Date | null) => at && momentText(at, party.timezone);
    const count = (...statuses: string[]) =>
      emails.filter(({ status }) => statuses.includes(status)).length;
    return reply.adminView('admin/email/party', {
      title: 'Email',
      party,
      notice: notice(request),
      enabled: outbox.enabled,
      kinds: kinds
        // Before the party everything can be written, to be sent later.
        .filter((kind) =>
          canSend(kind, party.status === 'ended' ? party : { ...party, status: 'active' }),
        )
        .map((kind) => ({ kind, label: GUEST_EMAILS[kind].label })),
      totals: {
        sent: count('sent'),
        waiting: count('queued', 'sending'),
        failed: count('failed'),
        opened: emails.filter(({ openedAt }) => openedAt !== null).length,
      },
      emails: emails.map((email) => ({
        ...email,
        name: names.get(email.contactId) ?? email.to,
        label: GUEST_EMAILS[email.kind].label,
        when: when(email.sentAt ?? email.queuedAt),
        opened: when(email.openedAt),
      })),
    });
  });

  async function contactNames(party: Party): Promise<Map<number, string>> {
    const { people, withoutAddress } = await findRecipients(pool, party.id, {
      who: 'all',
      inviteId: null,
    });
    return new Map(
      [...people, ...withoutAddress].map(({ member }) => [member.contactId, member.name]),
    );
  }

  interface Draft {
    kind: Kind;
    who: AudienceName;
    invite: number | null;
    subject: string;
    body: string;
  }

  async function composePage(
    request: FastifyRequest,
    reply: FastifyReply,
    party: Party,
    draft: Draft,
    { preview = false, errors = {} }: { preview?: boolean; errors?: Record<string, string> } = {},
  ) {
    if (!kinds.includes(draft.kind)) {
      throw new RequestError(404, 'Photo galleries are not set up.');
    }
    const invite = draft.invite === null ? null : await findInvite(pool, party.id, draft.invite);
    if (draft.invite !== null && !invite) {
      throw new RequestError(404, 'This invite does not exist.');
    }
    return reply.adminView('admin/email/compose', {
      title: GUEST_EMAILS[draft.kind].label,
      party,
      draft,
      errors,
      notice: notice(request),
      enabled: outbox.enabled,
      automatic: draft.kind === AUTOMATIC,
      sendable: canSend(draft.kind, party),
      photosProblem: draft.kind === 'photos' ? await photosProblem(party) : null,
      inviteName: invite && inviteName(invite),
      audiences: (invite ? ['one'] : KINDS[draft.kind]).map((who) => ({
        who,
        label: AUDIENCES[who as AudienceName],
      })),
      variables: Object.entries(VARIABLES).map(([name, hint]) => ({ name, hint })),
      maxSubject: MAX_SUBJECT_LENGTH,
      maxBody: MAX_BODY_LENGTH,
      preview: preview ? await previewOf(party, draft) : null,
    });
  }

  async function previewOf(party: Party, draft: Draft) {
    const { people, withoutAddress } = await findRecipients(pool, party.id, audienceOf(draft));
    const [first] = people;
    const problem = await photosProblem(party);
    const room = Math.max(dailyLimit - (await countSentToday(pool)), 0);
    return {
      sendKey: randomUUID(),
      people: people.map(({ member }) => ({ name: member.name, email: member.email })),
      withoutAddress: withoutAddress.map(({ member }) => member),
      // The rest waits until the mail account has room again.
      delayed: Math.max(people.length - room, 0),
      dailyLimit,
      firstName: first?.member.name,
      email: first
        ? renderGuestEmail(
            { subject: draft.subject, bodyMd: draft.body },
            {
              party,
              ...first,
              // The photos email can be written before the party, and is sent once it has started.
              hasPhotos: problem === null || (draft.kind === 'photos' && problem === 'not_started'),
              ...(draft.kind === AUTOMATIC && exampleReply(first)),
            },
          )
        : null,
    };
  }

  /** The guest shown may not have replied yet. */
  function exampleReply({ invite }: Recipient): Pick<Recipient, 'saidYes'> & {
    rsvp: Pick<Rsvp, 'response' | 'attendeeCount'>;
  } {
    return { saidYes: true, rsvp: { response: 'yes', attendeeCount: invite.members.length } };
  }

  function audienceOf({ who, invite }: Draft): Audience {
    return { who, inviteId: invite };
  }

  app.get<PartyRoute>('/:slug/email/new', async (request, reply) => {
    const party = await requireOpenParty(pool, request.params.slug);
    const { kind, invite } = parseQuery(newQuery, request.query);
    const { subject, bodyMd } = await findTemplate(pool, party.id, kind);
    const who = invite === null ? KINDS[kind][0] : 'one';
    return composePage(request, reply, party, { kind, who, invite, subject, body: bodyMd });
  });

  /** Reads one of the forms on the writing page. Shows the page again when there is a mistake. */
  async function readForm<T extends typeof composeForm>(
    request: FastifyRequest<PartyRoute>,
    reply: FastifyReply,
    schema: T,
  ): Promise<{ party: Party; data: z.output<T> } | null> {
    const party = await requireOpenParty(pool, request.params.slug);
    const form = parseForm(schema, request.body);
    if (!form.success)
      throw new RequestError(400, 'This form is not valid. Go back and try again.');
    const { data } = form;
    const allowed: readonly AudienceName[] = data.invite === null ? KINDS[data.kind] : ['one'];
    const errors: Record<string, string> = {};
    if (!allowed.includes(data.who)) errors['who'] = 'Choose who gets this email.';
    const { subject, bodyMd } = templateErrors({ subject: data.subject, bodyMd: data.body });
    if (subject !== undefined) errors['subject'] = subject;
    if (bodyMd !== undefined) errors['body'] = bodyMd;
    if (Object.keys(errors).length > 0) {
      await composePage(request, reply.code(422), party, data, { errors });
      return null;
    }
    return { party, data };
  }

  app.post<PartyRoute>('/:slug/email/preview', async (request, reply) => {
    const form = await readForm(request, reply, composeForm);
    if (!form) return reply;
    return composePage(request, reply, form.party, form.data, { preview: true });
  });

  app.post<PartyRoute>('/:slug/email/wording', async (request, reply) => {
    const form = await readForm(request, reply, wordingForm);
    if (!form) return reply;
    const { party, data } = form;
    await change(request, party, 'email.save_wording', async (connection) => {
      const partyId = data.scope === 'party' ? party.id : null;
      const template = { subject: data.subject, bodyMd: data.body };
      await saveTemplate(connection, partyId, data.kind, template);
      return { kind: data.kind, scope: data.scope };
    });
    const invite = data.invite === null ? '' : `&invite=${data.invite}`;
    return reply.redirect(
      `${emailPath(party)}/new?kind=${data.kind}${invite}&done=${data.scope}`,
      303,
    );
  });

  app.post<PartyRoute>('/:slug/email/send', async (request, reply) => {
    if (!outbox.enabled) throw new RequestError(409, 'Email is not set up yet.');
    const form = await readForm(request, reply, sendForm);
    if (!form) return reply;
    const { party, data } = form;
    if (data.kind === AUTOMATIC) {
      throw new RequestError(409, 'This email is sent on its own when a guest replies.');
    }
    const problem = data.kind === 'photos' ? await photosProblem(party) : null;
    if (problem !== null) {
      throw new RequestError(
        409,
        problem === 'no_gallery'
          ? 'This party has no photo gallery yet.'
          : 'Guests can see the photos once the party has started. Send this after that.',
      );
    }
    const result = await sendBatch(
      pool,
      outbox,
      auth.recordAudit,
      currentAdmin(request).id,
      party,
      {
        kind: data.kind,
        audience: audienceOf(data),
        template: { subject: data.subject, bodyMd: data.body },
        sendKey: data.send_key,
        expected: data.expected,
      },
    );
    if (result === 'list_changed') {
      return composePage(request, reply.code(409), party, data, {
        preview: true,
        errors: {
          form: 'Who gets this email changed since you saw the preview, so nothing was sent. Check it again below.',
        },
      });
    }
    return reply.redirect(`${emailPath(party)}?done=sent`, 303);
  });

  /** Runs one change with its audit entry. */
  function change(
    request: FastifyRequest,
    party: Party,
    action: string,
    work: (connection: PoolConnection) => Promise<Record<string, unknown>>,
  ): Promise<void> {
    return inTransaction(pool, async (connection) => {
      const details = await work(connection);
      await auth.recordAudit(connection, {
        adminId: currentAdmin(request).id,
        action,
        entityType: 'party',
        entityId: party.id,
        details: { slug: party.slug, ...details },
      });
    });
  }

  app.post<PartyRoute>('/:slug/email/retry', async (request, reply) => {
    if (!outbox.enabled) throw new RequestError(409, 'Email is not set up yet.');
    const party = await requireOpenParty(pool, request.params.slug);
    await change(request, party, 'email.retry', async (connection) => ({
      people: await retryFailed(connection, party.id),
    }));
    return reply.redirect(`${emailPath(party)}?done=retry`, 303);
  });

  app.post<PartyRoute>('/:slug/email/stop', async (request, reply) => {
    const party = await requireParty(pool, request.params.slug);
    await change(request, party, 'email.stop', async (connection) => ({
      people: await cancelQueued(connection, party.id),
    }));
    return reply.redirect(`${emailPath(party)}?done=stopped`, 303);
  });
}

/** Whether email works at all, for every party. */
export function emailStatusPage({ pool, outbox, from, dailyLimit }: EmailPagesOptions): AdminPages {
  return {
    path: '/email',
    navLabel: 'Email',
    register: (app, auth) => {
      app.get('/', async (request, reply) =>
        reply.adminView('admin/email/status', {
          title: 'Email',
          notice: notice(request),
          from,
          dailyLimit,
          sentToday: await countSentToday(pool),
          problems: await emailProblems(pool),
        }),
      );

      app.post('/test', async (request, reply) => {
        if (!outbox.enabled) throw new RequestError(409, 'Email is not set up yet.');
        const adminId = currentAdmin(request).id;
        await inTransaction(pool, async (connection) => {
          await outbox.queueToAdmin(connection, {
            adminId,
            subject: 'Test from your party site',
            bodyMd: 'If you can read this, sending email works.',
          });
          await auth.recordAudit(connection, {
            adminId,
            action: 'email.test',
            entityType: 'admin',
            entityId: adminId,
            details: {},
          });
        });
        return reply.redirect('/admin/email?done=test', 303);
      });
    },
  };
}
