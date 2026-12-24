import { createHash } from 'node:crypto';
import { cleanLine, cleanText } from '../http/forms.ts';
import type { Party } from '../parties/party.ts';
import { parseAnswer, type AnswerValue, type RsvpField } from './fields.ts';

export const RESPONSES = ['yes', 'no', 'maybe'] as const;
export type RsvpResponse = (typeof RESPONSES)[number];

type ReplySettings = Pick<Party, 'offerMaybe' | 'yesLabel' | 'maybeLabel' | 'noLabel'>;

/** What this party's guests read for each reply. */
export function replyLabels(party: ReplySettings): Record<RsvpResponse, string> {
  return {
    yes: party.yesLabel ?? 'Yes',
    maybe: party.maybeLabel ?? 'Maybe',
    no: party.noLabel ?? 'No',
  };
}

/** The replies a guest can choose from, in the order the form shows them. */
export function offeredReplies(party: ReplySettings): RsvpFormSpec['replies'] {
  const labels = replyLabels(party);
  const values: RsvpResponse[] = party.offerMaybe ? ['yes', 'maybe', 'no'] : ['yes', 'no'];
  return values.map((value) => ({ value, label: labels[value] }));
}

const MAX_NAME_LENGTH = 200;
export const MAX_MESSAGE_LENGTH = 2000;

/** Answers by the id of their question. */
export type Answers = Record<string, AnswerValue>;

export interface Attendee {
  /** Set for the people invited, null for plus-ones. */
  contactId: number | null;
  /** What a plus-one is called, if known. Members are named by their contact. */
  name: string | null;
  attending: boolean;
  answers: Answers;
}

export interface RsvpContent {
  response: RsvpResponse;
  /** Whether the guest agreed to be named on the guest list. */
  announce: boolean;
  message: string | null;
  /** Every invite member first, then the plus-ones who are coming. */
  attendees: Attendee[];
  /** Answers to questions asked once per invite. */
  answers: Answers;
}

/** Everything that decides what one invite's form asks. */
export interface RsvpFormSpec {
  members: { contactId: number; name: string }[];
  replies: { value: RsvpResponse; label: string }[];
  plusOnes: number;
  plusOneNames: Party['plusOneNames'];
  guestListVisibility: Party['guestListVisibility'];
  /** Visible questions only, in order. */
  fields: RsvpField[];
}

/** Someone the form can cover. The slot names their inputs without revealing database ids. */
export interface FormPerson {
  slot: string;
  contactId: number | null;
  /** How the form addresses them. */
  title: string;
}

export function formPeople(spec: RsvpFormSpec): { members: FormPerson[]; plusOnes: FormPerson[] } {
  return {
    members: spec.members.map(({ contactId, name }, index) => ({
      slot: `m${index + 1}`,
      contactId,
      title: name,
    })),
    plusOnes: Array.from({ length: spec.plusOnes }, (_, index) => ({
      slot: `g${index + 1}`,
      contactId: null,
      title: plusOneTitle(spec.members.length, index),
    })),
  };
}

/** Plus-ones are numbered after the people invited, so the first one of a couple is Guest 3. */
export function plusOneTitle(members: number, index: number): string {
  return `Guest ${members + index + 1}`;
}

/**
 * Changes whenever the form would ask something else. A form opened before the change is then
 * shown again instead of being read with the wrong people or questions.
 */
export function formFingerprint(spec: RsvpFormSpec): string {
  const content = JSON.stringify([
    spec.members.map(({ contactId }) => contactId),
    spec.replies,
    spec.plusOnes,
    spec.plusOneNames,
    spec.guestListVisibility === 'opted_in_names',
    spec.fields.map(({ id, required, options }) => [id, required, options]),
  ]);
  return createHash('sha256').update(content).digest('base64url').slice(0, 22);
}

export type FormValues = Record<string, unknown>;

export type ParsedRsvp =
  { ok: true; content: RsvpContent } | { ok: false; errors: Record<string, string> };

/**
 * Checks a submitted RSVP, without its _csrf, version and fingerprint fields. What the form does
 * not ask is carried over from the previous RSVP: answers to hidden questions, and the choice to
 * be listed while the party does not offer it.
 */
export function parseRsvpForm(
  spec: RsvpFormSpec,
  submitted: FormValues,
  previous: RsvpContent | null = null,
): ParsedRsvp {
  const errors: Record<string, string> = {};
  const people = formPeople(spec);
  const known = new Set(['response', 'announce', 'message', 'plus_ones']);
  const read = (name: string): unknown => {
    known.add(name);
    return submitted[name];
  };
  const ticked = (name: string) => read(name) === 'on';

  const response = spec.replies.find(({ value }) => value === submitted['response'])?.value;
  if (response === undefined) errors['response'] = 'Choose a reply';
  const coming = response === 'yes' || response === 'maybe';

  const asked = new Set(spec.fields.map((field) => String(field.id)));
  const answersTo = (
    scope: RsvpField['scope'],
    suffix: string,
    applies: boolean,
    before: Answers = {},
  ): Answers => {
    const unasked = Object.entries(before).filter(([id]) => !asked.has(id));
    const answers: Answers = applies ? Object.fromEntries(unasked) : {};
    for (const field of spec.fields.filter((candidate) => candidate.scope === scope)) {
      const name = answerName(field, suffix);
      const raw = read(name);
      if (!applies) continue;
      const parsed = parseAnswer(field, raw);
      if ('error' in parsed) errors[name] = parsed.error;
      else if (parsed.value !== null) answers[field.id] = parsed.value;
    }
    return answers;
  };

  // With one person invited, yes or maybe already says that they are coming.
  const alone = people.members.length === 1;
  const members = people.members.map(({ slot, contactId }): Attendee => {
    const chosen = ticked(`coming_${slot}`);
    const attending = coming && (alone || chosen);
    const before = previous?.attendees.find((attendee) => attendee.contactId === contactId);
    return {
      contactId,
      name: null,
      attending,
      answers: answersTo('each_attendee', slot, attending, before?.answers),
    };
  });
  if (coming && !members.some((member) => member.attending)) {
    errors['coming'] = 'Tick who is coming';
  }

  const count = spec.plusOneNames === 'count_only' ? plusOneCount(spec, submitted, errors) : null;
  const guestsBefore = previous?.attendees.filter(({ contactId }) => contactId === null) ?? [];
  const plusOnes = people.plusOnes.map(({ slot }, index): Attendee => {
    const chosen = ticked(`coming_${slot}`);
    const attending = coming && (count === null ? chosen : index < count);
    let name: string | null = null;
    if (count === null) {
      const typed = read(`name_${slot}`) ?? '';
      if (typeof typed === 'string') name = cleanLine(typed) || null;
      if (attending && name === null && spec.plusOneNames === 'required') {
        errors[`name_${slot}`] = 'Enter their name';
      }
      if (attending && (name?.length ?? 0) > MAX_NAME_LENGTH) {
        errors[`name_${slot}`] = `Use at most ${MAX_NAME_LENGTH} characters`;
      }
    }
    // The slot may now hold someone else, whose hidden answers would be another person's.
    const same = guestsBefore[index]?.name === name;
    const before = same ? guestsBefore[index] : undefined;
    return {
      contactId: null,
      name,
      attending,
      answers: answersTo('each_attendee', slot, attending, before?.answers),
    };
  });

  const answers = answersTo('invite', '', coming, previous?.answers);
  const rawMessage = submitted['message'] ?? '';
  const message = typeof rawMessage === 'string' ? cleanText(rawMessage) : '';
  if (typeof rawMessage !== 'string') errors['message'] = 'Give one message';
  if (message.length > MAX_MESSAGE_LENGTH) {
    errors['message'] = `Use at most ${MAX_MESSAGE_LENGTH.toLocaleString('en-US')} characters`;
  }
  if (Object.keys(submitted).some((name) => !known.has(name))) {
    errors['form'] = 'The form has answers that this invitation does not ask for.';
  }

  if (response === undefined || Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    content: {
      response,
      announce:
        spec.guestListVisibility === 'opted_in_names'
          ? submitted['announce'] === 'on'
          : (previous?.announce ?? false),
      message: message === '' ? null : message,
      attendees: [...members, ...plusOnes.filter((guest) => guest.attending)],
      answers,
    },
  };
}

function plusOneCount(
  spec: RsvpFormSpec,
  submitted: FormValues,
  errors: Record<string, string>,
): number {
  const typed = submitted['plus_ones'] ?? '';
  if (typed === '') return 0;
  const count = typeof typed === 'string' && /^\d{1,3}$/.test(typed) ? Number(typed) : Infinity;
  if (count <= spec.plusOnes) return count;
  errors['plus_ones'] = `Enter a number from 0 to ${spec.plusOnes}`;
  return 0;
}

/** The input name of a question: once per invite, or once for each person's slot. */
export function answerName(field: Pick<RsvpField, 'key'>, slot: string): string {
  return slot === '' ? `q_${field.key}` : `q_${field.key}_${slot}`;
}

/** What the form's inputs show for a saved RSVP. */
export function rsvpFormValues(spec: RsvpFormSpec, content: RsvpContent): FormValues {
  const values: FormValues = { response: content.response };
  if (content.announce) values['announce'] = 'on';
  if (content.message !== null) values['message'] = content.message;

  const show = (scope: RsvpField['scope'], suffix: string, answers: Answers) => {
    for (const field of spec.fields.filter((candidate) => candidate.scope === scope)) {
      const value = answers[field.id];
      if (value !== undefined) values[answerName(field, suffix)] = inputValue(field, value);
    }
  };
  show('invite', '', content.answers);
  const people = formPeople(spec);
  for (const { slot, contactId } of people.members) {
    const saved = content.attendees.find((attendee) => attendee.contactId === contactId);
    if (saved?.attending) values[`coming_${slot}`] = 'on';
    show('each_attendee', slot, saved?.answers ?? {});
  }
  const guests = content.attendees.filter((attendee) => attendee.contactId === null);
  people.plusOnes.forEach(({ slot }, index) => {
    const saved = guests[index];
    if (!saved) return;
    values[`coming_${slot}`] = 'on';
    if (saved.name !== null) values[`name_${slot}`] = saved.name;
    show('each_attendee', slot, saved.answers);
  });
  values['plus_ones'] = String(Math.min(guests.length, spec.plusOnes));
  return values;
}

function inputValue(field: RsvpField, value: AnswerValue): unknown {
  if (typeof value !== 'boolean') return typeof value === 'number' ? String(value) : value;
  if (field.type === 'checkbox') return value ? 'on' : undefined;
  return value ? 'yes' : 'no';
}

export type ClosedReason = 'voting' | 'locked' | 'deadline' | 'final';

/** Why a guest cannot answer now, or null when they can. Admins can always make changes. */
export function rsvpClosed(
  party: Pick<Party, 'dateVoteOpen' | 'rsvpLocked' | 'rsvpDeadlineAt' | 'allowRsvpEdits'>,
  hasReplied: boolean,
  now: Date,
): ClosedReason | null {
  if (party.dateVoteOpen) return 'voting';
  if (party.rsvpLocked) return 'locked';
  if (party.rsvpDeadlineAt !== null && now >= party.rsvpDeadlineAt) return 'deadline';
  return hasReplied && !party.allowRsvpEdits ? 'final' : null;
}
