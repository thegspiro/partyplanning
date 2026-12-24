import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { SecretBox } from '../crypto/secret-box.ts';
import { renderView } from '../http/views.ts';
import { findInvite, isHeld } from '../invites/repository.ts';
import { hashToken, type InviteLinks } from '../invites/token.ts';
import { PostponeJob, type JobHandler, type JobHandlers } from '../jobs/runner.ts';
import { hasStarted } from '../parties/party.ts';
import { findPartyById } from '../parties/repository.ts';
import type { PhotoGalleries } from '../photos/galleries.ts';
import { findRsvp } from '../rsvp/repository.ts';
import { renderGuestEmail } from './guest-email.ts';
import { MailError, type Mailer } from './mailer.ts';
import { limitedUntil, type EmailStatus } from './messages.ts';
import { ADMIN_JOB, BODY_CONTEXT, GUEST_JOB } from './outbox.ts';
import { isAttending } from './recipients.ts';
import { renderEmail, type EmailTemplate, type RenderedEmail } from './render.ts';
import { AFTER_THE_PARTY, NEEDS_A_DATE, type GuestEmailKind } from './templates.ts';

/** How long nothing is sent after the mail server turned the whole account away. */
const ACCOUNT_PAUSE_MS = 15 * 60 * 1000;
const DEFAULT_SPACING_MS = 2000;
const APP_ERROR = 'Something went wrong in this app. Its log has the details.';

export interface EmailSenderOptions {
  pool: Pool;
  mailer: Mailer;
  links: InviteLinks;
  /** Null while photo galleries are not set up. */
  photos: PhotoGalleries | null;
  secrets: SecretBox;
  baseUrl: URL;
  /** Makes tokens and message ids that stay the same when a try is repeated. */
  secretKey: Buffer;
  dailyLimit: number;
  logger: Pick<FastifyBaseLogger, 'info' | 'warn'>;
  /** Pause between two emails to guests. */
  spacingMs?: number;
}

export interface EmailSender {
  /** Run these apart from other jobs, because they wait between emails. */
  guestJobs: JobHandlers;
  adminJobs: JobHandlers;
  /**
   * Runs once, at the latest before the first job. An email that was being sent when the app
   * stopped may or may not have arrived, so it is not sent again without an admin's say.
   */
  recover: () => Promise<void>;
}

interface QueuedMessage {
  id: number;
  partyId: number | null;
  inviteId: number | null;
  contactId: number | null;
  kind: GuestEmailKind | 'admin';
  to: string;
  subject: string;
  body: Buffer | null;
  expired: number;
}

/** Filled in, with the address the person has now, which may have been corrected since. */
interface ReadyEmail extends RenderedEmail {
  to: string;
}

const jobPayload = z.object({ messageId: z.number().int().positive() });

/** The message must not be sent any more, for a reason that admins can read. */
class NotNeeded extends Error {}

export function emailSender({
  pool,
  mailer,
  links,
  photos,
  secrets,
  baseUrl,
  secretKey,
  dailyLimit,
  logger,
  spacingMs = DEFAULT_SPACING_MS,
}: EmailSenderOptions): EmailSender {
  let pausedUntil = 0;
  let nextGuestEmailAt = 0;

  let recovered: Promise<void> | null = null;

  const derive = (purpose: string, id: number) =>
    createHmac('sha256', secretKey)
      .update(`email:${purpose}:${id}`)
      .digest()
      .subarray(0, 16)
      .toString('base64url');

  async function load(id: number): Promise<QueuedMessage | null> {
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT id, party_id AS partyId, invite_id AS inviteId, contact_id AS contactId, kind,
              to_address AS \`to\`, subject, body_enc AS body,
              COALESCE(expires_at <= UTC_TIMESTAMP(3), FALSE) AS expired
         FROM email_messages WHERE id = ? AND status = 'queued'`,
      [id],
    );
    return (rows[0] as QueuedMessage | undefined) ?? null;
  }

  /** Moves a message on, unless something else, such as an admin, already did. */
  async function move(
    { id, kind }: QueuedMessage,
    from: EmailStatus,
    to: EmailStatus,
    error: string | null,
  ): Promise<boolean> {
    const erase = kind === 'admin' && to !== 'queued' && to !== 'sending';
    const [result] = await pool.execute<ResultSetHeader>(
      `UPDATE email_messages SET status = ?, last_error = ?${erase ? ', body_enc = NULL' : ''}
        WHERE id = ? AND status = ?`,
      [to, error?.slice(0, 500) ?? null, id, from],
    );
    return result.affectedRows === 1;
  }

  /** Checks that the email still makes sense for this guest and fills it in for them. */
  async function renderForGuest(
    message: QueuedMessage,
    template: EmailTemplate,
  ): Promise<ReadyEmail> {
    const party = await findPartyById(pool, message.partyId ?? 0);
    const invite = party && (await findInvite(pool, party.id, message.inviteId ?? 0));
    if (!party || !invite) throw new NotNeeded('The invite no longer exists.');
    if (party.archivedAt !== null) throw new NotNeeded('The party was archived.');
    if (party.status !== 'active' && !AFTER_THE_PARTY.has(message.kind as GuestEmailKind)) {
      throw new NotNeeded('The party was not turned on.');
    }
    if (party.dateVoteOpen && NEEDS_A_DATE.has(message.kind as GuestEmailKind)) {
      throw new NotNeeded('Guests are voting on the date.');
    }
    if (message.kind === 'date_poll' && !party.dateVoteOpen) {
      throw new NotNeeded('The vote on the date is over.');
    }
    const hasPhotos = (await photos?.isOpenToGuests(pool, party)) ?? false;
    if (message.kind === 'photos') {
      // The link in it does not work while the party is a draft.
      if (party.status === 'draft') throw new NotNeeded('The party was not turned on.');
      if (!hasStarted(party)) {
        throw new NotNeeded('The party has not started, so its photos are not open yet.');
      }
      if (!hasPhotos) throw new NotNeeded('The party has no photo gallery.');
    }
    if (invite.revokedAt !== null) throw new NotNeeded('The invite was revoked.');
    if (isHeld(invite)) throw new NotNeeded('The invite is waiting to be released.');
    const member = invite.members.find(({ contactId }) => contactId === message.contactId);
    if (!member) throw new NotNeeded('This person is no longer on the invite.');
    if (member.email === null) throw new NotNeeded('This person no longer has an email address.');
    const rsvp = await findRsvp(pool, invite.id);
    if (message.kind === 'reminder' && rsvp) throw new NotNeeded('They had already replied.');
    if (message.kind === 'coming' && !isAttending(rsvp, member.contactId)) {
      throw new NotNeeded('They are not coming any more.');
    }
    const email = renderGuestEmail(
      template,
      { party, invite, member, rsvp, hasPhotos, saidYes: rsvp?.response === 'yes' },
      links.url(invite.sealedToken),
    );
    return { ...email, to: member.email };
  }

  async function render(message: QueuedMessage): Promise<ReadyEmail> {
    if (message.expired) throw new NotNeeded('It was not sent in time.');
    if (message.body === null) throw new Error('The text of this email was erased.');
    const template = {
      subject: message.subject,
      bodyMd: secrets.open(message.body, BODY_CONTEXT),
    };
    return message.kind === 'admin'
      ? { ...renderEmail(template, {}), to: message.to }
      : renderForGuest(message, template);
  }

  async function finish(message: QueuedMessage, email: RenderedEmail): Promise<void> {
    await pool.execute(
      `UPDATE email_messages SET status = 'sent', sent_at = UTC_TIMESTAMP(3), last_error = NULL,
              subject = ?${message.kind === 'admin' ? ', body_enc = NULL' : ''}
        WHERE id = ?`,
      [email.subject, message.id],
    );
    if (['invite', 'reminder', 'date_poll'].includes(message.kind)) {
      await pool.execute(
        "UPDATE invites SET status = 'sent' WHERE id = ? AND status = 'not_sent'",
        [message.inviteId],
      );
    }
  }

  async function deliver(id: number, isLastAttempt: boolean): Promise<void> {
    if (Date.now() < pausedUntil) throw new PostponeJob(new Date(pausedUntil));
    const message = await load(id);
    // Already sent, or stopped by an admin.
    if (!message) return;
    const forGuest = message.kind !== 'admin';

    let email: ReadyEmail;
    try {
      email = await render(message);
    } catch (error) {
      if (error instanceof NotNeeded) {
        await move(message, 'queued', 'cancelled', error.message);
        logger.info({ messageId: id, reason: error.message }, 'email cancelled');
        return;
      }
      throw error;
    }

    if (forGuest) {
      const until = await limitedUntil(pool, dailyLimit);
      if (until !== null) throw new PostponeJob(until);
      await sleep(Math.max(nextGuestEmailAt - Date.now(), 0));
    }
    // From here on, a crash leaves the message as 'sending', and recover() deals with it.
    if (!(await move(message, 'queued', 'sending', null))) return;

    const openToken = derive('open', id);
    const messageId = `<${derive('id', id)}@${baseUrl.hostname}>`;
    try {
      await pool.execute(
        'UPDATE email_messages SET to_address = ?, open_token_hash = ?, smtp_message_id = ? WHERE id = ?',
        [email.to, forGuest ? hashToken(openToken) : null, messageId, id],
      );
      await mailer.send({
        to: email.to,
        subject: email.subject,
        text: email.text,
        html: renderView('email/message', {
          ...email,
          openUrl: forGuest ? new URL(`/t/o/${openToken}.gif`, baseUrl).href : null,
        }),
        messageId,
      });
    } catch (error) {
      const problem = error instanceof MailError ? error.problem : 'temporary';
      const reason = error instanceof MailError ? error.message : APP_ERROR;
      if (problem === 'refused') {
        await move(message, 'sending', 'failed', reason);
        logger.warn({ messageId: id, reason }, 'email refused');
        return;
      }
      if (problem === 'account') {
        await move(message, 'sending', 'queued', reason);
        pausedUntil = Date.now() + ACCOUNT_PAUSE_MS;
        logger.warn({ messageId: id, reason }, 'sending email is paused');
        throw new PostponeJob(new Date(pausedUntil));
      }
      await move(message, 'sending', isLastAttempt ? 'failed' : 'queued', reason);
      throw error;
    } finally {
      if (forGuest) nextGuestEmailAt = Date.now() + spacingMs;
    }
    await finish(message, email);
    logger.info({ messageId: id, kind: message.kind }, 'email sent');
  }

  function recover(): Promise<void> {
    recovered ??= failInterrupted().catch((error: unknown) => {
      recovered = null;
      throw error;
    });
    return recovered;
  }

  async function failInterrupted(): Promise<void> {
    const [result] = await pool.execute<ResultSetHeader>(
      `UPDATE email_messages
          SET status = 'failed', body_enc = IF(kind = 'admin', NULL, body_enc),
              last_error = 'The app stopped while sending this, so it may or may not have arrived.'
        WHERE status = 'sending'`,
    );
    if (result.affectedRows > 0) {
      logger.warn({ emails: result.affectedRows }, 'the app stopped while sending email');
    }
  }

  const handler: JobHandler = async (payload, { isLastAttempt }) => {
    const { messageId } = jobPayload.parse(payload);
    await recover();
    try {
      await deliver(messageId, isLastAttempt);
    } catch (error) {
      if (isLastAttempt && !(error instanceof PostponeJob)) {
        const message = await load(messageId);
        if (message) await move(message, 'queued', 'failed', APP_ERROR);
      }
      throw error;
    }
  };

  return {
    guestJobs: { [GUEST_JOB]: handler },
    adminJobs: { [ADMIN_JOB]: handler },
    recover,
  };
}
