import type { Pool, PoolConnection } from 'mysql2/promise';
import { inTransaction } from '../db/transaction.ts';
import { placesFor, placesText } from '../invites/headcount.ts';
import {
  inviteName,
  isHeld,
  lockGuestList,
  lockInvite,
  markResponded,
  recordEvent,
  type Invite,
} from '../invites/repository.ts';
import { findPartyById } from '../parties/repository.ts';
import type { Party } from '../parties/party.ts';
import { formatAnswer, type RsvpField } from './fields.ts';
import {
  formFingerprint,
  offeredReplies,
  parseRsvpForm,
  plusOneTitle,
  rsvpClosed,
  type Answers,
  type ClosedReason,
  type FormValues,
  type RsvpContent,
  type RsvpFormSpec,
  type RsvpResponse,
} from './form.ts';
import {
  addHistory,
  findRsvp,
  listRsvps,
  listFields,
  saveRsvp,
  type Rsvp,
  type RsvpSnapshot,
  type SnapshotAnswer,
} from './repository.ts';

export function rsvpFormSpec(party: Party, invite: Invite, fields: RsvpField[]): RsvpFormSpec {
  return {
    members: invite.members,
    replies: offeredReplies(party),
    plusOnes: invite.plusOnesOverride ?? party.defaultPlusOnes,
    plusOneNames: party.plusOneNames,
    guestListVisibility: party.guestListVisibility,
    fields: fields
      .filter((field) => !field.isHidden)
      .map((field) =>
        field.purpose === 'potluck' && party.showPotluck
          ? { ...field, helpText: 'Other guests can see this.' }
          : field,
      ),
  };
}

export type RsvpAuthor =
  | {
      userAgent: string | undefined;
      /** Runs in the same transaction as the save. */
      confirm: (connection: PoolConnection, party: Party, invite: Invite) => Promise<void>;
    }
  | {
      adminId: number;
      /** Runs in the same transaction as the save. */
      audit: (connection: PoolConnection) => Promise<void>;
    };

export type SubmitResult =
  /** overBy is how many people more than the maximum are now coming, for admins. */
  | { outcome: 'saved'; overBy: number }
  | { outcome: 'closed'; reason: ClosedReason }
  /** The invite or party was taken away while the form was open. */
  | { outcome: 'gone' }
  /** The RSVP or the form's questions changed while the form was open. */
  | { outcome: 'changed' }
  | { outcome: 'invalid'; errors: Record<string, string> };

/** Checks and saves a submitted RSVP form. Admins can save after the deadline. */
export function submitRsvp(
  pool: Pool,
  { id, partyId }: Pick<Invite, 'id' | 'partyId'>,
  body: FormValues,
  author: RsvpAuthor,
): Promise<SubmitResult> {
  const { version, form, ...submitted } = body;
  delete submitted['_csrf'];
  const byGuest = 'userAgent' in author;
  return inTransaction(pool, async (connection): Promise<SubmitResult> => {
    // First, as in every change to a guest list or form, so none of them can block each other.
    await lockGuestList(connection, partyId);
    const invite = await lockInvite(connection, partyId, id);
    const party = await findPartyById(connection, partyId);
    if (!invite || !party || invite.revokedAt !== null) return { outcome: 'gone' };
    if (isHeld(invite)) return { outcome: 'gone' };
    if (byGuest && party.status !== 'active') return { outcome: 'gone' };

    const fields = await listFields(connection, partyId);
    const previous = await findRsvp(connection, id);
    const closed = byGuest ? rsvpClosed(party, previous !== null, new Date()) : null;
    if (closed !== null) return { outcome: 'closed', reason: closed };

    const spec = rsvpFormSpec(party, invite, fields);
    if (version !== String(previous?.version ?? 0) || form !== formFingerprint(spec)) {
      return { outcome: 'changed' };
    }
    const parsed = parseRsvpForm(spec, submitted, previous);
    if (!parsed.ok) return { outcome: 'invalid', errors: parsed.errors };

    // The lock on the party makes replies take turns, so two cannot take the last place.
    let overBy = 0;
    const places = placesFor(party, await listRsvps(connection, partyId), id);
    if (places !== null && parsed.content.response === 'yes') {
      const coming = parsed.content.attendees.filter(({ attending }) => attending).length;
      overBy = Math.max(coming - places, 0);
      if (byGuest && overBy > 0) {
        return { outcome: 'invalid', errors: { response: placesText(places) } };
      }
    }

    const rsvpId = await saveRsvp(connection, id, previous, parsed.content);
    await addHistory(
      connection,
      rsvpId,
      readableRsvp(invite, fields, parsed.content),
      byGuest ? null : author.adminId,
    );
    await markResponded(connection, id);
    if (byGuest) {
      const type = previous === null ? 'rsvp_submitted' : 'rsvp_updated';
      await recordEvent(connection, id, type, author.userAgent);
      await author.confirm(connection, party, invite);
    } else {
      await author.audit(connection);
    }
    return { outcome: 'saved', overBy };
  });
}

/** Names for everyone an RSVP covers, in its order. */
export function attendeeNames(
  invite: Invite,
  attendees: readonly RsvpContent['attendees'][number][],
): string[] {
  const contacts = new Map(invite.members.map(({ contactId, name }) => [contactId, name]));
  const members = attendees.filter(({ contactId }) => contactId !== null).length;
  let guests = 0;
  return attendees.map(({ contactId, name }) => {
    if (contactId !== null) return contacts.get(contactId) ?? inviteName(invite);
    const title = plusOneTitle(members, guests++);
    return name ?? title;
  });
}

/** The answers in form order, with the text of their questions. */
function readableAnswers(fields: readonly RsvpField[], answers: Answers): SnapshotAnswer[] {
  return fields.flatMap(({ id, label }) => {
    const answer = answers[id];
    return answer === undefined ? [] : [{ question: label, answer: formatAnswer(answer) }];
  });
}

/** An RSVP as text to show, or to keep in its history. Only the given questions are included. */
export function readableRsvp(
  invite: Invite,
  fields: readonly RsvpField[],
  content: RsvpContent,
): RsvpSnapshot {
  const names = attendeeNames(invite, content.attendees);
  return {
    response: content.response,
    announce: content.announce,
    message: content.message,
    answers: readableAnswers(fields, content.answers),
    attendees: content.attendees.map(({ attending, answers }, index) => ({
      name: names[index] ?? '',
      attending,
      answers: readableAnswers(fields, answers),
    })),
  };
}

const USUAL_LABELS: Record<RsvpResponse, string> = { yes: 'Yes', maybe: 'Maybe', no: 'No' };

/** For example "Yes, 2 people" or "No". Guests get the party's own labels. */
export function replyText(
  { response, attendeeCount }: Pick<Rsvp, 'response' | 'attendeeCount'>,
  labels = USUAL_LABELS,
): string {
  if (response === 'no') return labels.no;
  const people = `${attendeeCount} ${attendeeCount === 1 ? 'person' : 'people'}`;
  return `${labels[response]}, ${people}`;
}
