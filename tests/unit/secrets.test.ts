import { describe, expect, test } from 'vitest';
import { hashPassword, passwordProblem, verifyPassword } from '../../src/admin/passwords.ts';
import { generateRecoveryCodes, normalizeRecoveryCode } from '../../src/admin/recovery-codes.ts';
import { csrfToken, csrfTokenMatches, hashToken, randomToken } from '../../src/security/tokens.ts';
import { redactUrl } from '../../src/http/logging.ts';

describe('passwords', () => {
  test('hashes with the argon2id parameters from the design and verifies', async () => {
    const hash = await hashPassword('correct horse battery');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(await verifyPassword(hash, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(hash, 'wrong')).toBe(false);
  });

  test('returns false when there is no hash, as for an unknown email', async () => {
    expect(await verifyPassword(null, 'anything')).toBe(false);
  });

  test('requires 12 to 200 characters', () => {
    expect(passwordProblem('a'.repeat(11))).toMatch(/12/);
    expect(passwordProblem('a'.repeat(12))).toBeNull();
    expect(passwordProblem('a'.repeat(200))).toBeNull();
    expect(passwordProblem('a'.repeat(201))).toMatch(/200/);
  });
});

describe('recovery codes', () => {
  test('are ten distinct codes that survive being retyped sloppily', () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){2}$/);
      expect(normalizeRecoveryCode(` ${code.toUpperCase().replaceAll('-', ' ')} `)).toBe(code);
    }
  });

  test('normalizing rejects anything that is not a code', () => {
    expect(normalizeRecoveryCode('abc')).toBeNull();
    expect(normalizeRecoveryCode('')).toBeNull();
  });
});

describe('tokens', () => {
  test('random tokens carry 256 bits and are never stored as they are', () => {
    const token = randomToken();
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('CSRF tokens are bound to their seed and key', () => {
    const key = Buffer.alloc(32, 1);
    const token = csrfToken(key, 'seed');
    expect(csrfTokenMatches(key, 'seed', token)).toBe(true);
    expect(csrfTokenMatches(key, 'other', token)).toBe(false);
    expect(csrfTokenMatches(Buffer.alloc(32, 2), 'seed', token)).toBe(false);
    expect(csrfTokenMatches(key, 'seed', '')).toBe(false);
    expect(csrfTokenMatches(key, 'seed', undefined)).toBe(false);
  });
});

describe('redactUrl', () => {
  test('shortens setup and reset tokens and drops nothing else', () => {
    expect(redactUrl('/admin/setup/abcdefghijkl?x=1')).toBe('/admin/setup/abcd…?x=1');
    expect(redactUrl('/admin/reset/abcdefghijkl')).toBe('/admin/reset/abcd…');
    expect(redactUrl('/admin/login')).toBe('/admin/login');
    expect(redactUrl('/t/o/AbCdEfGhIjKlMnOpQrStUv.gif')).toBe('/t/o/AbCd…');
    expect(redactUrl('/i/AbCdEfGhIjKlMnOpQrStUv/rsvp?x=1')).toBe('/i/AbCd…/rsvp?x=1');
  });
});
