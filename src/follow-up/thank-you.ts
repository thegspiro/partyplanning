import { createHash } from 'node:crypto';
import type { Connection, Pool } from 'mysql2/promise';
import type { AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { listEmails, type EmailMessage } from '../email/messages.ts';
import type { EmailOutbox } from '../email/outbox.ts';
import type { EmailTemplate } from '../email/render.ts';
import { findTemplate } from '../email/templates.ts';
import { lockGuestList, type InviteMember } from '../invites/repository.ts';
import type { Party } from '../parties/party.ts';
import { expected, listGuests, type Guest } from './attendance.ts';
import { listNotes } from './notes.ts';

type Database = Pool | Connection;

/** Whether an invite's guests were there, as far as anyone recorded. */
export type Presence = 'came' | 'said_yes' | 'unmarked' | 'absent';

export interface Recipient extends InviteMember {
  /** Their household replied that others are coming but this person is not. */
  notComing: boolean;
}

export interface ThankYou extends Guest {
  presence: Presence;
  /** Whether it has a message of its own instead of the party's. */
  personal: boolean;
  subject: string;
  bodyMd: string;
  /** Newest first. */
  emails: EmailMessage[];
  /** Members with an email address who have no thank-you on its way or delivered. */
  recipients: Recipient[];
}

export interface ThankYous {
  template: EmailTemplate;
  guests: ThankYou[];
}

/** An email that failed or was dropped may be sent again. Any other may not. */
function counts({ status }: EmailMessage): boolean {
  return status !== 'failed' && status !== 'cancelled';
}

function presence(guest: Guest): Presence {
  if (guest.came === null) return expected(guest) > 0 ? 'said_yes' : 'unmarked';
  return guest.came > 0 ? 'came' : 'absent';
}

/**
 * Members the reply says stayed home while others of the invite came. When it says that of
 * everyone, it tells nobody apart, so nobody is in here.
 */
function notComing({ rsvp }: Guest): Set<number | null> {
  const attendees = rsvp?.attendees ?? [];
  if (!attendees.some(({ attending }) => attending)) return new Set();
  return new Set(attendees.filter(({ attending }) => !attending).map(({ contactId }) => contactId));
}

/** The thank-you message of every invite, and who still has to get it. */
export async function listThankYous(database: Database, partyId: number): Promise<ThankYous> {
  const template = await findTemplate(database, partyId, 'thank_you');
  const notes = await listNotes(database, partyId);
  const emails = await listEmails(database, { partyId, kind: 'thank_you' });
  const guests = await listGuests(database, partyId);
  return {
    template,
    guests: guests.map((guest) => {
      const note = notes.get(guest.invite.id);
      const own = emails.filter(({ inviteId }) => inviteId === guest.invite.id);
      const done = new Set(own.filter(counts).map(({ contactId }) => contactId));
      const absent = notComing(guest);
      return {
        ...guest,
        presence: presence(guest),
        personal: note !== undefined,
        subject: template.subject,
        bodyMd: note ?? template.bodyMd,
        emails: own,
        recipients: guest.invite.members
          .filter(({ contactId, email }) => email !== null && !done.has(contactId))
          .map((member) => ({ ...member, notComing: absent.has(member.contactId) })),
      };
    }),
  };
}

/** The chosen invites that still have someone to thank. */
export function chosenThankYous({ guests }: ThankYous, inviteIds: readonly number[]): ThankYou[] {
  return guests.filter(
    ({ invite, recipients }) => recipients.length > 0 && inviteIds.includes(invite.id),
  );
}

/** Who gets an email unless the admin chooses otherwise. */
export function usualRecipients(chosen: readonly ThankYou[]): number[] {
  return chosen.flatMap(({ recipients }) =>
    recipients.filter((member) => !member.notComing).map(({ contactId }) => contactId),
  );
}

/** Stands for exactly these messages to these people, so only what was reviewed is sent. */
export function reviewFingerprint(chosen: readonly ThankYou[]): string {
  const messages = chosen.map(({ invite, subject, bodyMd, recipients }) => [
    invite.id,
    subject,
    bodyMd,
    recipients.map(({ contactId, name, email }) => [contactId, name, email]),
  ]);
  return createHash('sha256').update(JSON.stringify(messages)).digest('base64url');
}

/** Guests are thanked for a party that has at least begun. */
export function canThank(party: Pick<Party, 'startsAt'>, now: Date): boolean {
  return party.startsAt <= now;
}

/**
 * Queues the reviewed messages for the people the admin left ticked, one email each. Returns how many, or null if anything
 * changed since the review. Sending the same review twice finds nobody left to thank.
 */
export function sendThankYous(
  pool: Pool,
  outbox: Pick<EmailOutbox, 'queueToGuest'>,
  recordAudit: AdminAuth['recordAudit'],
  {
    adminId,
    party,
    inviteIds,
    contactIds,
    fingerprint,
  }: {
    adminId: number;
    party: Party;
    inviteIds: readonly number[];
    contactIds: readonly number[];
    fingerprint: string;
  },
): Promise<number | null> {
  return inTransaction(pool, async (connection) => {
    // Makes two admins who send at once take turns, so nobody is thanked twice.
    await lockGuestList(connection, party.id);
    const thankYous = await listThankYous(connection, party.id);
    const chosen = chosenThankYous(thankYous, inviteIds);
    if (chosen.length === 0 || reviewFingerprint(chosen) !== fingerprint) return null;

    let queued = 0;
    for (const { invite, subject, bodyMd, recipients } of chosen) {
      for (const { contactId } of recipients) {
        if (!contactIds.includes(contactId)) continue;
        const message = { partyId: party.id, inviteId: invite.id, contactId, subject, bodyMd };
        const id = await outbox.queueToGuest(connection, { ...message, kind: 'thank_you' });
        if (id !== null) queued += 1;
      }
    }
    await recordAudit(connection, {
      adminId,
      action: 'thank_you.send',
      entityType: 'party',
      entityId: party.id,
      details: { slug: party.slug, invites: chosen.map(({ invite }) => invite.id), queued },
    });
    return queued;
  });
}
