import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { inTransaction } from '../db/transaction.ts';
import { recordAudit } from './audit.ts';
import { saveChallenge, takeChallenge, type Session } from './sessions.ts';

export interface Passkey {
  id: number;
  nickname: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

// EdDSA, ES256 and RS256, which cover current authenticators. The library would also offer
// ML-DSA, but Node's support for it is still experimental.
const ALGORITHMS = [-8, -7, -257];

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const credentialBase = {
  id: base64url,
  rawId: base64url,
  type: z.literal('public-key'),
  clientExtensionResults: z.object({}).default({}),
};
const registrationSchema = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: base64url,
    attestationObject: base64url,
    transports: z.array(z.string().max(20)).max(10).default([]),
  }),
});
const authenticationSchema = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: base64url,
    authenticatorData: base64url,
    signature: base64url,
  }),
});

/** Passkey ceremonies for the site at baseUrl. */
export function passkeyService(pool: Pool, baseUrl: URL) {
  const rpID = baseUrl.hostname;
  const expected = {
    expectedOrigin: baseUrl.origin,
    expectedRPID: rpID,
    // The password is the other factor, so a security key without a PIN is acceptable.
    requireUserVerification: false,
  };

  async function credentials(adminId: number) {
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT id, credential_id, public_key, sign_count, transports FROM admin_passkeys WHERE admin_id = ?',
      [adminId],
    );
    return rows.map((row) => ({
      rowId: row['id'] as number,
      id: (row['credential_id'] as Buffer).toString('base64url'),
      publicKey: new Uint8Array(row['public_key'] as Buffer),
      counter: row['sign_count'] as number,
      transports: row['transports'] as string[],
    }));
  }

  return {
    async registrationOptions({ id, admin }: Session) {
      const options = await generateRegistrationOptions({
        rpName: 'Party admin',
        supportedAlgorithmIDs: ALGORITHMS,
        rpID,
        userID: new TextEncoder().encode(`admin-${admin.id}`),
        userName: admin.email,
        userDisplayName: admin.displayName,
        excludeCredentials: (await credentials(admin.id)).map((credential) => ({
          id: credential.id,
          transports: credential.transports,
        })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      });
      await saveChallenge(pool, id, options.challenge);
      return options;
    },

    /** Checks and stores a new passkey. Returns false when the browser's answer is not valid. */
    async register({ id, admin }: Session, answer: string, nickname: string): Promise<boolean> {
      const response = parseAnswer(registrationSchema, answer);
      const expectedChallenge = await takeChallenge(pool, id);
      if (!response || expectedChallenge === null) return false;
      const result = await verifyRegistrationResponse({
        ...expected,
        supportedAlgorithmIDs: ALGORITHMS,
        expectedChallenge,
        response,
      }).catch(() => null);
      if (!result?.verified) return false;

      const { credential } = result.registrationInfo;
      await inTransaction(pool, async (connection) => {
        const [inserted] = await connection.execute<ResultSetHeader>(
          `INSERT INTO admin_passkeys
             (admin_id, credential_id, public_key, sign_count, transports, nickname, created_at)
           VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
          [
            admin.id,
            Buffer.from(credential.id, 'base64url'),
            Buffer.from(credential.publicKey),
            credential.counter,
            JSON.stringify(response.response.transports),
            nickname,
          ],
        );
        await connection.execute(
          `UPDATE admins SET must_enroll_passkey = FALSE, updated_at = UTC_TIMESTAMP(3)
            WHERE id = ?`,
          [admin.id],
        );
        await recordAudit(connection, {
          adminId: admin.id,
          action: 'passkey.add',
          entityType: 'passkey',
          entityId: inserted.insertId,
          details: { nickname },
        });
      });
      return true;
    },

    async authenticationOptions({ id, admin }: Session) {
      const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: (await credentials(admin.id)).map((credential) => ({
          id: credential.id,
          transports: credential.transports,
        })),
        userVerification: 'preferred',
      });
      await saveChallenge(pool, id, options.challenge);
      return options;
    },

    /** Whether the answer comes from one of this admin's passkeys. */
    async authenticate({ id, admin }: Session, answer: string): Promise<boolean> {
      const response = parseAnswer(authenticationSchema, answer);
      const expectedChallenge = await takeChallenge(pool, id);
      if (!response || expectedChallenge === null) return false;
      const credential = (await credentials(admin.id)).find((known) => known.id === response.id);
      if (!credential) return false;
      const result = await verifyAuthenticationResponse({
        ...expected,
        expectedChallenge,
        response,
        credential,
      }).catch(() => null);
      if (!result?.verified) return false;
      await pool.execute(
        'UPDATE admin_passkeys SET sign_count = ?, last_used_at = UTC_TIMESTAMP(3) WHERE id = ?',
        [result.authenticationInfo.newCounter, credential.rowId],
      );
      return true;
    },
  };
}

function parseAnswer<T extends z.ZodType>(schema: T, answer: string): z.output<T> | null {
  try {
    return schema.parse(JSON.parse(answer));
  } catch {
    return null;
  }
}

export async function listPasskeys(pool: Pool, adminId: number): Promise<Passkey[]> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT id, nickname, created_at, last_used_at FROM admin_passkeys
      WHERE admin_id = ? ORDER BY id`,
    [adminId],
  );
  return rows.map((row) => ({
    id: row['id'] as number,
    nickname: row['nickname'] as string,
    createdAt: row['created_at'] as Date,
    lastUsedAt: row['last_used_at'] as Date | null,
  }));
}

export async function renamePasskey(
  connection: Connection,
  adminId: number,
  passkeyId: number,
  nickname: string,
): Promise<void> {
  await connection.execute('UPDATE admin_passkeys SET nickname = ? WHERE id = ? AND admin_id = ?', [
    nickname,
    passkeyId,
    adminId,
  ]);
}

export type RemovePasskeyResult = 'removed' | 'not_found' | 'last_one';

/** Refuses to remove the last passkey, which would leave only the password. */
export async function removePasskey(
  connection: Connection,
  adminId: number,
  passkeyId: number,
): Promise<RemovePasskeyResult> {
  // Locks the rows, so two requests at once cannot remove two different last passkeys.
  const [rows] = await connection.execute<RowDataPacket[]>(
    'SELECT id FROM admin_passkeys WHERE admin_id = ? FOR UPDATE',
    [adminId],
  );
  if (!rows.some((row) => row['id'] === passkeyId)) return 'not_found';
  if (rows.length === 1) return 'last_one';
  await connection.execute('DELETE FROM admin_passkeys WHERE id = ?', [passkeyId]);
  return 'removed';
}
