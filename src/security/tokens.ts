import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 256 random bits, safe in URLs and cookies. Store only hashToken() of it. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Plain SHA-256 is enough here because the tokens are random, not chosen by people. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function csrfToken(key: Buffer, seed: string): string {
  return createHmac('sha256', key).update(`csrf:${seed}`).digest('base64url');
}

export function csrfTokenMatches(key: Buffer, seed: string, submitted: unknown): boolean {
  if (typeof submitted !== 'string') return false;
  const expected = Buffer.from(csrfToken(key, seed));
  const actual = Buffer.from(submitted);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
