import type { RsvpResponse } from '../rsvp/form.ts';

interface ListedInvite {
  revokedAt: Date | null;
  held: boolean;
  response: RsvpResponse | null;
}

const REPLIED = { yes: 'Said yes', maybe: 'Said maybe', no: 'Said no' } as const;
const HEADINGS = [
  REPLIED.yes,
  REPLIED.maybe,
  'Waiting for a reply',
  'Second tier',
  REPLIED.no,
  'Revoked',
] as const;

function headingOf({ revokedAt, held, response }: ListedInvite): (typeof HEADINGS)[number] {
  if (revokedAt !== null) return 'Revoked';
  if (response !== null) return REPLIED[response];
  return held ? 'Second tier' : 'Waiting for a reply';
}

/** The guest list by where each invite stands, without the empty groups. */
export function groupInvites<T extends ListedInvite>(invites: readonly T[]): [string, T[]][] {
  return HEADINGS.map((heading): [string, T[]] => [
    heading,
    invites.filter((invite) => headingOf(invite) === heading),
  ]).filter(([, group]) => group.length > 0);
}
