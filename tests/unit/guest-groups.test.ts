import { expect, test } from 'vitest';
import { groupInvites } from '../../src/invites/guest-groups.ts';

const invite = {
  revokedAt: null as Date | null,
  held: false,
  response: null as 'yes' | 'maybe' | 'no' | null,
};

test('groups invites by where they stand and leaves out empty groups', () => {
  const invites = [
    { ...invite, id: 1, response: 'no' as const },
    { ...invite, id: 2 },
    { ...invite, id: 3, response: 'yes' as const, revokedAt: new Date() },
    { ...invite, id: 4, held: true },
    { ...invite, id: 5, response: 'yes' as const, held: true },
    { ...invite, id: 6 },
  ];
  const groups = groupInvites(invites).map(([heading, rows]) => [heading, rows.map((r) => r.id)]);
  expect(groups).toEqual([
    ['Said yes', [5]],
    ['Waiting for a reply', [2, 6]],
    ['Second tier', [4]],
    ['Said no', [1]],
    ['Revoked', [3]],
  ]);
  expect(groupInvites([])).toEqual([]);
});
