import { createHash, randomBytes } from 'node:crypto';
import type { SecretBox } from '../crypto/secret-box.ts';

/** 16 random bytes in base64url. */
const TOKEN = /^[A-Za-z0-9_-]{22}$/;
export const TOKEN_CONTEXT = 'invite-token';

export function isToken(value: string): boolean {
  return TOKEN.test(value);
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/** The token in what a guest's QR code says, which is the address of their invite. */
export function tokenInCode(code: string): string | null {
  if (!URL.canParse(code)) return null;
  // Codes printed before the site moved to another address still count.
  const token = /^\/i\/([^/]+)\/?$/.exec(new URL(code).pathname)?.[1];
  return token !== undefined && isToken(token) ? token : null;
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

export function inviteLinks(baseUrl: URL, box: SecretBox): InviteLinks {
  return {
    create: () => {
      const token = randomBytes(16).toString('base64url');
      return { hash: hashToken(token), sealed: box.seal(token, TOKEN_CONTEXT) };
    },
    url: (sealed) => new URL(`/i/${box.open(sealed, TOKEN_CONTEXT)}`, baseUrl).href,
  };
}
