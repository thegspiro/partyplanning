import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;

export interface SecretBox {
  /** Encrypts text for storage. The context says what it is, for example invite-token. */
  seal: (plaintext: string, context: string) => Buffer;
  /** Throws if the bytes were changed, or were sealed with another key or context. */
  open: (sealed: Buffer, context: string) => string;
}

/** Sealed bytes are the version, the IV, the authentication tag, then the ciphertext. */
export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== KEY_BYTES) throw new Error(`The encryption key must be ${KEY_BYTES} bytes`);
  return {
    seal: (plaintext, context) => {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(context));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ciphertext]);
    },
    open: (sealed, context) => {
      if (sealed.length < HEADER_BYTES || sealed[0] !== VERSION) {
        throw new Error('This is not a sealed secret');
      }
      const iv = sealed.subarray(1, 1 + IV_BYTES);
      const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(sealed.subarray(1 + IV_BYTES, HEADER_BYTES));
      const plaintext = [decipher.update(sealed.subarray(HEADER_BYTES)), decipher.final()];
      return Buffer.concat(plaintext).toString('utf8');
    },
  };
}
