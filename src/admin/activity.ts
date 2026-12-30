import type { Pool, RowDataPacket } from 'mysql2/promise';
import { contactName } from '../contacts/repository.ts';
import { GUEST_EMAILS, GUEST_TEXTS } from '../email/templates.ts';

/** What the activity page can be narrowed down to. */
export const AREAS = {
  parties: 'Parties',
  guests: 'Guests and replies',
  messages: 'Emails and messages',
  contacts: 'Contacts and tags',
  accounts: 'Admins and sign-in',
} as const;
export type Area = keyof typeof AREAS;

type Details = Record<string, unknown>;

/** Every action in the audit log, in words. Details of older releases can miss anything. */
export const ACTIONS: Record<string, readonly [Area, string | ((details: Details) => string)]> = {
  'party.create': ['parties', 'Created the party'],
  'party.update': ['parties', 'Changed the details'],
  'party.update_details': ['parties', 'Changed the extra details'],
  'party.status': [
    'parties',
    ({ to }) =>
      to === 'active' ? 'Turned it on' : to === 'ended' ? 'Ended it' : 'Set it back to draft',
  ],
  'party.duplicate': ['parties', 'Created it as a copy of another party'],
  'party.archive': ['parties', 'Archived it'],
  'party.restore': ['parties', 'Restored it from the archive'],
  'party.note_add': ['parties', 'Added a note for next time'],
  'party.note_update': ['parties', 'Changed a note for next time'],
  'party.note_delete': ['parties', 'Deleted a note for next time'],
  'party.theme_update': ['parties', 'Changed the invitation design'],
  'party.field_add': ['parties', 'Added an RSVP question'],
  'party.field_update': ['parties', 'Changed an RSVP question'],
  'party.field_move': ['parties', 'Moved an RSVP question'],
  'party.field_hide': ['parties', 'Hid an RSVP question'],
  'party.field_show': ['parties', 'Showed an RSVP question again'],
  'party.food_update': ['parties', 'Changed the food settings'],
  'party.course_add': ['parties', 'Added a course'],
  'party.course_update': ['parties', 'Changed a course'],
  'party.course_move': ['parties', 'Moved a course'],
  'party.course_remove': [
    'parties',
    ({ name }) => (typeof name === 'string' ? `Removed the course “${name}”` : 'Removed a course'),
  ],
  'party.date_add': ['parties', 'Suggested a date'],
  'party.date_remove': ['parties', 'Removed a suggested date'],
  'party.date_vote_start': ['parties', 'Started the vote on the date'],
  'party.date_vote_stop': ['parties', 'Stopped the vote on the date'],
  'party.date_pick': ['parties', 'Picked the date'],
  'party.addresses': ['parties', 'Changed whether guests are asked for their address'],
  'party.photos_manual': ['parties', 'Entered the photo gallery by hand'],
  'party.photos_retry': ['parties', 'Asked for the photo gallery again'],
  'party.guesses': ['guests', 'Changed guesses about who might come'],
  'invite.create': ['guests', 'Invited them'],
  'invite.update': ['guests', 'Changed the invite'],
  'invite.group': ['guests', 'Combined invites into one'],
  'invite.split': ['guests', 'Split the invite'],
  'invite.release': ['guests', 'Released the invite from the second tier'],
  'invite.hold': ['guests', 'Held the invite back as second tier'],
  'invite.revoke': ['guests', 'Revoked the invite'],
  'invite.new_link': ['guests', 'Made a new link'],
  'rsvp.save': ['guests', 'Entered or changed the RSVP for them'],
  'attendance.save': ['guests', ({ invites }) => `Marked who came${counted(invites, 'invite')}`],
  'attendance.check_in': [
    'guests',
    ({ people }) => `Checked them in${counted(people, 'person', 'people')}`,
  ],
  'attendance.undo': ['guests', 'Took their check-in back'],
  'invite.link_sent': ['messages', 'Marked the link as sent'],
  'invite.link_not_sent': ['messages', 'Marked the link as not sent'],
  'email.send': [
    'messages',
    ({ kind, people }) => `Sent ${messageName(kind)}${counted(people, 'person', 'people')}`,
  ],
  'email.schedule': ['messages', ({ kind }) => `Planned ${messageName(kind)}`],
  'email.unschedule': ['messages', 'Stopped a planned email'],
  'email.retry': ['messages', 'Sent failed emails again'],
  'email.stop': ['messages', 'Stopped emails that were waiting'],
  'email.save_wording': ['messages', ({ kind }) => `Changed the wording of ${messageName(kind)}`],
  'email.automatic': ['messages', 'Changed the automatic emails'],
  'email.test': ['messages', 'Sent a test email'],
  'thank_you.template': ['messages', 'Changed the thank-you message for everyone'],
  'thank_you.note': ['messages', 'Wrote a thank-you note'],
  'thank_you.reset': ['messages', 'Went back to the usual thank-you message for a guest'],
  'thank_you.send': [
    'messages',
    ({ queued }) => `Sent thank-you notes${counted(queued, 'person', 'people')}`,
  ],
  'contact.create': ['contacts', 'Added the contact'],
  'contact.update': ['contacts', 'Changed the contact'],
  'contact.archive': ['contacts', 'Archived the contact'],
  'contact.restore': ['contacts', 'Restored the contact'],
  'contact.import': [
    'contacts',
    ({ created }) => `Imported contacts from a file${counted(created, 'new contact')}`,
  ],
  'tag.create': ['contacts', 'Added the tag'],
  'tag.update': ['contacts', 'Changed the tag'],
  'tag.delete': ['contacts', 'Deleted the tag'],
  'admin.invite': ['accounts', 'Added the admin'],
  'admin.setup_link': ['accounts', 'Made a new setup link'],
  'admin.setup': ['accounts', 'Finished setting up the account'],
  'admin.disable': ['accounts', 'Disabled the admin'],
  'admin.enable': ['accounts', 'Enabled the admin'],
  'passkey.add': ['accounts', 'Added a passkey'],
  'passkey.remove': ['accounts', 'Removed a passkey'],
  'passkey.reset': ['accounts', 'Removed all passkeys, on the server'],
  'password.change': ['accounts', 'Changed the password'],
  'password.reset': [
    'accounts',
    ({ via }) =>
      via === 'email'
        ? 'Set a new password with an emailed link'
        : 'Set a new password, on the server',
  ],
  'recovery_code.use': ['accounts', 'Signed in with a recovery code'],
  'recovery_codes.replace': ['accounts', 'Made new recovery codes'],
};

function counted(count: unknown, one: string, many = `${one}s`): string {
  return typeof count === 'number' ? ` (${count} ${count === 1 ? one : many})` : '';
}

function messageName(kind: unknown): string {
  const kinds: Record<string, { label: string }> = { ...GUEST_EMAILS, ...GUEST_TEXTS };
  const label = typeof kind === 'string' ? kinds[kind]?.label : undefined;
  return label === undefined ? 'a message' : `“${label}”`;
}

export interface Activity {
  id: number;
  at: Date;
  who: string;
  what: string;
  /** What it was about, with the page to see it on. Null when there is nothing to name. */
  about: { name: string; path: string | null } | null;
  /** The party of an invite. */
  party: { name: string; path: string } | null;
}

export interface ActivityFilter {
  adminId: number | null;
  area: Area | null;
  /** Only what happened before this entry. */
  beforeId: number | null;
}

/** What admins did, newest first. */
export async function listActivity(
  pool: Pool,
  { adminId, area, beforeId }: ActivityFilter,
  limit: number,
): Promise<Activity[]> {
  const actions = Object.entries(ACTIONS).flatMap(([action, [of]]) =>
    of === area ? [action] : [],
  );
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT l.id, l.action, l.entity_type AS entityType, l.entity_id AS entityId, l.details,
            l.created_at AS at, a.display_name AS who
       FROM audit_log l LEFT JOIN admins a ON a.id = l.admin_id
      WHERE (? IS NULL OR l.admin_id = ?) AND (? IS NULL OR l.id < ?)
        ${area === null ? '' : `AND l.action IN (${actions.map(() => '?').join(', ')})`}
      ORDER BY l.id DESC LIMIT ?`,
    [adminId, adminId, beforeId, beforeId, ...(area === null ? [] : actions), String(limit)],
  );
  const names = await loadNames(pool, rows);
  return rows.map((row) => {
    const details = (row['details'] ?? {}) as Details;
    const type = row['entityType'] as string;
    const id = row['entityId'] as number | null;
    const text = ACTIONS[row['action'] as string]?.[1] ?? (row['action'] as string);
    return {
      id: row['id'] as number,
      at: row['at'] as Date,
      who: (row['who'] as string | null) ?? 'The server',
      what: typeof text === 'string' ? text : text(details),
      ...names(type, id, details),
    };
  });
}

type Names = (
  type: string,
  id: number | null,
  details: Details,
) => Pick<Activity, 'about' | 'party'>;

/** Looks up what the entries are about, all at once. */
async function loadNames(pool: Pool, rows: readonly RowDataPacket[]): Promise<Names> {
  const load = async (type: string, sql: (marks: string) => string) => {
    const ids = [
      ...new Set(
        rows.flatMap(({ entityType, entityId }) =>
          entityType === type && entityId !== null ? [entityId as number] : [],
        ),
      ),
    ];
    if (ids.length === 0) return new Map<number, RowDataPacket[]>();
    const [found] = await pool.execute<RowDataPacket[]>(sql(ids.map(() => '?').join(', ')), ids);
    return Map.groupBy(found, (row) => row['id'] as number);
  };
  const [parties, invites, contacts, admins] = await Promise.all([
    load('party', (marks) => `SELECT id, title, slug FROM parties WHERE id IN (${marks})`),
    load(
      'invite',
      (marks) =>
        `SELECT i.id, i.household_name AS householdName, p.title, p.slug,
                c.first_name, c.last_name, c.display_name
           FROM invites i
           JOIN parties p ON p.id = i.party_id
           JOIN invite_members m ON m.invite_id = i.id
           JOIN contacts c ON c.id = m.contact_id
          WHERE i.id IN (${marks}) ORDER BY m.is_primary DESC, c.id`,
    ),
    load(
      'contact',
      (marks) =>
        `SELECT id, first_name, last_name, display_name FROM contacts WHERE id IN (${marks})`,
    ),
    load('admin', (marks) => `SELECT id, display_name AS name FROM admins WHERE id IN (${marks})`),
  ]);
  const nameOf = (row: RowDataPacket) =>
    contactName(row as unknown as Parameters<typeof contactName>[0]);
  const partyOf = (row: RowDataPacket) => ({
    name: row['title'] as string,
    path: `/admin/parties/${row['slug'] as string}`,
  });

  return (type, id, details) => {
    const only = (about: Activity['about']) => ({ about, party: null });
    const found =
      id === null
        ? undefined
        : { party: parties, invite: invites, contact: contacts, admin: admins }[type]?.get(id);
    const [first] = found ?? [];
    if (found && first) {
      switch (type) {
        case 'party':
          return only(partyOf(first));
        case 'invite': {
          const party = partyOf(first);
          const name =
            (first['householdName'] as string | null) ??
            new Intl.ListFormat('en-US').format(found.map(nameOf));
          return { about: { name, path: `${party.path}/guests/${id}` }, party };
        }
        case 'contact':
          return only({ name: nameOf(first), path: `/admin/contacts/${id}` });
        case 'admin':
          return only({ name: first['name'] as string, path: null });
      }
    }
    if (type === 'invite') return only({ name: 'An invite that is gone', path: null });
    const { name, nickname } = details;
    const text = type === 'tag' ? name : type === 'passkey' ? nickname : null;
    return only(typeof text === 'string' ? { name: text, path: null } : null);
  };
}
