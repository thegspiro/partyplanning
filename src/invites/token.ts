import { createHash, randomBytes } from 'node:crypto';
import type { SecretBox } from '../crypto/secret-box.ts';

/** 16 random bytes in base64url. */
const TOKEN = /^[A-Za-z0-9_-]{22}$/;
const CONTEXT = 'invite-token';

export function isToken(value: string): boolean {
  return TOKEN.test(value);
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/** What the database keeps of a new invite link. */
export interface SealedToken {
  hash: Buffer;
  sealed: Buffer;
}

export interface InviteLinks {
  create: () => SealedToken;
  /** The address guests open, from the token_enc of an invite. */
  url: (sealed: Buffer) => string;
}

export function inviteLinks(baseUrl: string, box: SecretBox): InviteLinks {
  return {
    create: () => {
      const token = randomBytes(16).toString('base64url');
      return { hash: hashToken(token), sealed: box.seal(token, CONTEXT) };
    },
    url: (sealed) => new URL(`/i/${box.open(sealed, CONTEXT)}`, baseUrl).href,
  };
}

/** Shortens the token in a guest address, so logs never hold a working link. */
export function redactTokens(url: string): string {
  return url.replace(/(\/i\/[^/?#]{4})[^/?#]*/gi, '$1…');
}
