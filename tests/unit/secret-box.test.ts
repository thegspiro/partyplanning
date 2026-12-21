import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { createSecretBox } from '../../src/crypto/secret-box.ts';

const box = createSecretBox(randomBytes(32));

describe('createSecretBox', () => {
  test('opens what it sealed', () => {
    expect(box.open(box.seal('gallery key ✓', 'memtly-key'), 'memtly-key')).toBe('gallery key ✓');
  });

  test('seals the same text differently each time', () => {
    expect(box.seal('same', 'memtly-key').equals(box.seal('same', 'memtly-key'))).toBe(false);
  });

  test('lays the bytes out as version, IV, tag and ciphertext', () => {
    const sealed = box.seal('four', 'memtly-key');
    expect(sealed[0]).toBe(1);
    expect(sealed).toHaveLength(1 + 12 + 16 + 4);
  });

  test('refuses another context', () => {
    expect(() => box.open(box.seal('secret', 'invite-token'), 'memtly-key')).toThrow();
  });

  test('refuses another key', () => {
    const other = createSecretBox(randomBytes(32));
    expect(() => other.open(box.seal('secret', 'memtly-key'), 'memtly-key')).toThrow();
  });

  test('refuses changed, shortened and unknown data', () => {
    const changed = box.seal('secret', 'memtly-key');
    changed.writeUInt8(changed.readUInt8(changed.length - 1) ^ 1, changed.length - 1);
    expect(() => box.open(changed, 'memtly-key')).toThrow();
    expect(() => box.open(changed.subarray(0, 20), 'memtly-key')).toThrow();
    const unknown = box.seal('secret', 'memtly-key');
    unknown.writeUInt8(2, 0);
    expect(() => box.open(unknown, 'memtly-key')).toThrow();
  });

  test('needs a 32-byte key', () => {
    expect(() => createSecretBox(randomBytes(16))).toThrow('32 bytes');
  });
});
