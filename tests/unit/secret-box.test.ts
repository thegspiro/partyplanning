import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { createSecretBox } from '../../src/crypto/secret-box.ts';

const box = createSecretBox(randomBytes(32));

test('opens what it sealed, and seals the same text differently each time', () => {
  const first = box.seal('gäst 🎉', 'invite-token');
  expect(box.open(first, 'invite-token')).toBe('gäst 🎉');
  expect(box.seal('gäst 🎉', 'invite-token').equals(first)).toBe(false);
  expect(first.includes('gäst')).toBe(false);
});

test('refuses another context, another key and changed bytes', () => {
  const sealed = box.seal('secret', 'invite-token');
  expect(() => box.open(sealed, 'memtly-key')).toThrow();
  expect(() => createSecretBox(randomBytes(32)).open(sealed, 'invite-token')).toThrow();
  for (let index = 0; index < sealed.length; index += 1) {
    const changed = Buffer.from(sealed);
    changed[index] = (changed[index] ?? 0) ^ 1;
    expect(() => box.open(changed, 'invite-token')).toThrow();
  }
  expect(() => box.open(Buffer.alloc(3), 'invite-token')).toThrow('not a sealed secret');
});

test('refuses a key of the wrong length', () => {
  expect(() => createSecretBox(randomBytes(16))).toThrow('32 bytes');
});
