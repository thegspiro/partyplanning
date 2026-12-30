import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { ACTIONS } from '../../src/admin/activity.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const AREA =
  '(?:party|invite|rsvp|attendance|email|thank_you|contact|tag|admin|passkey|password|recovery_codes?)';
/** Job types look the same but are no actions. */
const JOBS = ['email.guest', 'email.admin'];

test('every action that is recorded has its words on the activity page', () => {
  const code = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('activity.ts'))
    .map((file) => readFileSync(join(SRC, file), 'utf8'))
    .join('\n');
  const recorded = new Set(
    [...code.matchAll(new RegExp(`'(${AREA}\\.[a-z_]+)'`, 'g'))]
      .map((match) => match[1] ?? '')
      .filter((action) => !JOBS.includes(action)),
  );
  expect(recorded.size).toBeGreaterThan(50);
  expect([...recorded].filter((action) => !(action in ACTIONS))).toEqual([]);
  // These two are put together from parts of the address.
  const parts = new RegExp('`(' + AREA + String.raw`\.[a-z_]*)\$\{`, 'g');
  const built = [...code.matchAll(parts)].map((match) => match[1]);
  expect(built.sort()).toEqual(['party.', 'party.field_']);
});
