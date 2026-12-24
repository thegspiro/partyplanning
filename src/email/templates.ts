import type { Connection, Pool, RowDataPacket } from 'mysql2/promise';
import { LINKS, VARIABLES, unknownVariables, usesVariable, type EmailTemplate } from './render.ts';

type Database = Pool | Connection;

/**
 * Emails to guests, with the wording they start from. Keep in step with migrations 0067 and
 * 0111.
 */
export const GUEST_EMAILS = {
  invite: {
    label: 'Invitation',
    template: {
      subject: 'You’re invited: {{party_title}}',
      bodyMd: `Hi {{guest_first_name}},

You’re invited to **{{party_title}}** on {{party_date}}, {{party_time}}.
We’ll be at {{venue}}.

{{personal_message}}

[Open your invitation]({{invite_link}})

Please reply by {{rsvp_deadline}}.

This link is just for you, so please don’t forward it.`,
    },
  },
  reminder: {
    label: 'Reminder to reply',
    template: {
      subject: 'Can you make it to {{party_title}}?',
      bodyMd: `Hi {{guest_first_name}},

We haven’t heard from you yet about **{{party_title}}** on {{party_date}}. Can you come?

[Reply now]({{invite_link}})

Please let us know by {{rsvp_deadline}}.`,
    },
  },
  date_poll: {
    label: 'Vote on the date',
    template: {
      subject: 'When should we have {{party_title}}?',
      bodyMd: `Hi {{guest_first_name}},

We’re planning **{{party_title}}**. Which dates work for you?

[Vote on the dates]({{invite_link}})

We’ll let you know once the date is set.

This link is just for you, so please don’t forward it.`,
    },
  },
  coming: {
    label: 'Reminder before the party',
    template: {
      subject: '{{party_title}} is coming up',
      bodyMd: `Hi {{guest_first_name}},

**{{party_title}}** is on {{party_date}}, {{party_time}}. We look forward to seeing you!

We’ll be at {{venue}}.
The address is {{address}}.

[See the details]({{invite_link}})

If your plans have changed, please let us know.`,
    },
  },
  update: {
    label: 'Party update',
    template: {
      subject: 'News about {{party_title}}',
      bodyMd: `Hi {{guest_first_name}},

Some details of **{{party_title}}** have changed. It is on {{party_date}}, {{party_time}}.
We’ll be at {{venue}}.

[See the details]({{invite_link}})`,
    },
  },
  custom: {
    label: 'Something else',
    template: {
      subject: '{{party_title}}',
      bodyMd: `Hi {{guest_first_name}},

[Open your invitation]({{invite_link}})`,
    },
  },
  confirmation: {
    label: 'RSVP confirmation',
    template: {
      subject: 'Your reply for {{party_title}}',
      bodyMd: `Hi {{guest_first_name}},

Thank you for replying about **{{party_title}}**.

Your reply: **{{rsvp_reply}}**

It is on {{party_date}}, {{party_time}}.
We’ll be at {{venue}}.
The address is {{address}}.

[Open your invitation]({{invite_link}})`,
    },
  },
  thank_you: {
    label: 'Thank-you note',
    template: {
      subject: 'Thank you for coming to {{party_title}}',
      bodyMd: `Dear {{guest_first_name}},

Thank you for coming to {{party_title}}. It was lovely to have you there.`,
    },
  },
  photos: {
    label: 'Photos',
    template: {
      subject: 'Photos from {{party_title}}',
      bodyMd: `Hi {{guest_first_name}},

The photos from **{{party_title}}** are ready. You can add your own too.

[See the photos]({{photos_link}})

This link is just for you, so please don’t forward it.`,
    },
  },
} as const satisfies Record<string, { label: string; template: EmailTemplate }>;

export type GuestEmailKind = keyof typeof GUEST_EMAILS;

/** Everything else is about a party that is still to come. */
export const AFTER_THE_PARTY: ReadonlySet<GuestEmailKind> = new Set(['thank_you', 'photos']);

/** Need a date to be about. */
export const NEEDS_A_DATE: ReadonlySet<GuestEmailKind> = new Set(['invite', 'reminder', 'coming']);

/** Messages that admins send from their own phone. Keep in step with migrations 0065 and 0111. */
export const GUEST_TEXTS = {
  text_invite: {
    label: 'Invitation',
    template: {
      subject: '',
      bodyMd: `Hi {{guest_first_name}}! You’re invited to {{party_title}} on {{party_date}}, {{party_time}}.
{{personal_message}}
Your invitation: {{invite_link}}`,
    },
  },
  text_reminder: {
    label: 'Reminder to reply',
    template: {
      subject: '',
      bodyMd: `Hi {{guest_first_name}}! Can you make it to {{party_title}} on {{party_date}}?
Please reply by {{rsvp_deadline}}.
You can answer here: {{invite_link}}`,
    },
  },
  text_date_poll: {
    label: 'Vote on the date',
    template: {
      subject: '',
      bodyMd: `Hi {{guest_first_name}}! We’re planning {{party_title}}. Which dates work for you?
You can vote here: {{invite_link}}`,
    },
  },
} as const satisfies Record<string, { label: string; template: EmailTemplate }>;
export type GuestTextKind = keyof typeof GUEST_TEXTS;
type TemplateKind = GuestEmailKind | GuestTextKind;

export const MAX_TEXT_LENGTH = 1000;

/** What is wrong with a message an admin typed, or undefined. */
export function textError(text: string): string | undefined {
  const [unknown] = unknownVariables(text);
  if (text.length > MAX_TEXT_LENGTH) {
    return `Use at most ${MAX_TEXT_LENGTH.toLocaleString('en-US')} characters.`;
  }
  if (unknown !== undefined) return unknownVariable(unknown);
  if (!usesVariable(text, 'invite_link')) {
    return 'Put {{invite_link}} where the guest’s link should go.';
  }
  return undefined;
}

function unknownVariable(name: string): string {
  return `{{${name}}} does not mean anything. Use one of: ${Object.keys(VARIABLES).join(', ')}.`;
}

export const MAX_SUBJECT_LENGTH = 200;
export const MAX_BODY_LENGTH = 10_000;

/** What is wrong with a subject and body an admin typed, by field. */
export function templateErrors({
  subject,
  bodyMd,
}: EmailTemplate): Partial<Record<keyof EmailTemplate, string>> {
  const errors: Partial<Record<keyof EmailTemplate, string>> = {};
  const check = (field: keyof EmailTemplate, text: string, maxLength: number) => {
    const [unknown] = unknownVariables(text);
    if (text.trim() === '') errors[field] = 'Write something here.';
    else if (text.length > maxLength) {
      errors[field] = `Use at most ${maxLength.toLocaleString('en-US')} characters.`;
    } else if (unknown !== undefined) {
      errors[field] = unknownVariable(unknown);
    }
  };
  check('subject', subject, MAX_SUBJECT_LENGTH);
  check('bodyMd', bodyMd, MAX_BODY_LENGTH);
  // Subjects are stored and shown readable.
  if ([...LINKS].some((name) => usesVariable(subject, name))) {
    errors.subject ??= 'The personal link cannot go in the subject.';
  }
  return errors;
}

/** The party's own wording, or else the default for every party, or else the built-in one. */
export async function findTemplate(
  database: Database,
  partyId: number | null,
  kind: TemplateKind,
): Promise<EmailTemplate> {
  const [rows] = await database.execute<RowDataPacket[]>(
    `SELECT subject, body_md AS bodyMd FROM email_templates
      WHERE party_key IN (0, ?) AND kind = ? ORDER BY party_key DESC LIMIT 1`,
    [partyId ?? 0, kind],
  );
  return (
    (rows[0] as EmailTemplate | undefined) ?? { ...GUEST_EMAILS, ...GUEST_TEXTS }[kind].template
  );
}

/** A null party saves the default for every party. */
export async function saveTemplate(
  database: Database,
  partyId: number | null,
  kind: TemplateKind,
  { subject, bodyMd }: EmailTemplate,
): Promise<void> {
  await database.execute(
    `INSERT INTO email_templates (party_id, kind, subject, body_md, updated_at)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3)) AS new
     ON DUPLICATE KEY UPDATE subject = new.subject, body_md = new.body_md,
                             updated_at = new.updated_at`,
    [partyId, kind, subject, bodyMd],
  );
}

/** Gives a new party the wording of the one it is copied from. */
export async function copyTemplates(database: Database, from: number, to: number): Promise<void> {
  await database.execute(
    `INSERT INTO email_templates (party_id, kind, subject, body_md, updated_at)
     SELECT ?, kind, subject, body_md, UTC_TIMESTAMP(3) FROM email_templates WHERE party_id = ?`,
    [to, from],
  );
}
