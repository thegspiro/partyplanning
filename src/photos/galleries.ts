import { randomBytes } from 'node:crypto';
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { SecretBox } from '../crypto/secret-box.ts';
import { galleryUrl, MemtlyError, type MemtlyClient } from '../integrations/memtly/client.ts';
import { cancelJobs, enqueueJob } from '../jobs/queue.ts';
import type { JobHandlers } from '../jobs/runner.ts';
import { hasStarted, slugify, type Party } from '../parties/party.ts';

type Database = Pool | Connection;

export type GalleryStatus = 'disabled' | 'pending' | 'ready' | 'failed';

export interface GalleryState {
  status: GalleryStatus;
  /** Why the last attempt failed. */
  error: string | null;
}

export interface PhotoGalleryOptions {
  /** Where guests reach Memtly. */
  publicUrl: URL;
  secrets: SecretBox;
  /** Null when there is no service account. Then galleries can only be entered by hand. */
  memtly: MemtlyClient | null;
}

const JOB_TYPE = 'memtly.create-gallery';
/** Spread over about two and a half hours. */
const MAX_ATTEMPTS = 5;
export const GALLERY_KEY_CONTEXT = 'memtly-key';
const MAX_NAME_LENGTH = 100;
/** Each has a 63 in 64 chance, so needing more than this means something else is wrong. */
const MAX_KEYS = 10;

const jobPayload = z.object({ partyId: z.number().int().positive() });

export type PhotoGalleries = ReturnType<typeof photoGalleries>;

/** Each party's photo gallery: which one it is, whether it is ready, and how it gets made. */
export function photoGalleries({ publicUrl, secrets, memtly }: PhotoGalleryOptions) {
  /**
   * Asks for a gallery to be created in the background. The identifier and key are chosen here
   * and kept, so that every attempt asks for the same gallery and none is created twice. Only a
   * key that Memtly cannot use is replaced, before there is a gallery.
   * Returns false when the party already has a working gallery.
   */
  async function request(connection: Connection, partyId: number): Promise<boolean> {
    if (memtly === null) return false;
    const [result] = await connection.execute<ResultSetHeader>(
      `UPDATE parties
          SET memtly_status = 'pending', memtly_error = NULL,
              memtly_gallery_key_enc = COALESCE(memtly_gallery_key_enc, ?),
              memtly_gallery_id = COALESCE(memtly_gallery_id, ?)
        WHERE id = ? AND memtly_status <> 'ready'`,
      [secrets.seal(newKey(), GALLERY_KEY_CONTEXT), randomBytes(16).toString('hex'), partyId],
    );
    // affectedRows also counts a row that was found but did not change.
    if (result.affectedRows === 0) return false;
    await cancelJobs(connection, JOB_TYPE, { partyId });
    await enqueueJob(connection, {
      type: JOB_TYPE,
      payload: { partyId },
      maxAttempts: MAX_ATTEMPTS,
    });
    return true;
  }

  async function create(
    pool: Pool,
    client: MemtlyClient,
    partyId: number,
    isLastAttempt: boolean,
  ): Promise<void> {
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT title, slug, memtly_gallery_id AS identifier, memtly_gallery_key_enc AS sealedKey
         FROM parties WHERE id = ? AND memtly_status = 'pending'`,
      [partyId],
    );
    const party = rows[0] as
      { title: string; slug: string; identifier: string; sealedKey: Buffer } | undefined;
    // An admin entered a gallery by hand in the meantime.
    if (!party) return;

    // The identifier in WHERE keeps this from overwriting a gallery entered while it ran.
    const finish = (status: GalleryStatus, error: string | null) =>
      pool.execute(
        `UPDATE parties SET memtly_status = ?, memtly_error = ?
          WHERE id = ? AND memtly_status = 'pending' AND memtly_gallery_id = ?`,
        [status, error, partyId, party.identifier],
      );
    try {
      const { identifier } = party;
      const key = await usableKey(
        pool,
        client,
        partyId,
        identifier,
        secrets.open(party.sealedKey, GALLERY_KEY_CONTEXT),
      );
      if (key === null) return;
      await client.createGallery({ name: galleryName(party.title, party.slug), identifier, key });
    } catch (error) {
      const message =
        error instanceof MemtlyError
          ? error.message.slice(0, 500)
          : 'Something went wrong in this app. Its log has the details.';
      await finish(isLastAttempt ? 'failed' : 'pending', message);
      throw error;
    }
    await finish('ready', null);
  }

  /**
   * This key, or a new one that is saved if Memtly cannot use it. Null when an admin entered a
   * gallery by hand in the meantime.
   */
  async function usableKey(
    pool: Pool,
    client: MemtlyClient,
    partyId: number,
    identifier: string,
    key: string,
  ): Promise<string | null> {
    let candidate = key;
    for (let tried = 0; tried < MAX_KEYS; tried += 1) {
      if (await client.acceptsKey({ identifier, key: candidate })) return candidate;
      candidate = newKey();
      const [saved] = await pool.execute<ResultSetHeader>(
        `UPDATE parties SET memtly_gallery_key_enc = ?
          WHERE id = ? AND memtly_status = 'pending' AND memtly_gallery_id = ?`,
        [secrets.seal(candidate, GALLERY_KEY_CONTEXT), partyId, identifier],
      );
      if (saved.affectedRows === 0) return null;
    }
    throw new MemtlyError('Memtly did not accept any key for the gallery.');
  }

  async function isReady(database: Database, partyId: number): Promise<boolean> {
    const [rows] = await database.execute<RowDataPacket[]>(
      "SELECT id FROM parties WHERE id = ? AND memtly_status = 'ready'",
      [partyId],
    );
    return rows.length > 0;
  }

  return {
    /** Whether galleries can be created without an admin's help. */
    automatic: memtly !== null,
    request,

    /** Handlers for the background jobs that request() queues. */
    jobs: (pool: Pool): JobHandlers =>
      memtly === null
        ? {}
        : {
            [JOB_TYPE]: async (payload, { isLastAttempt }) =>
              create(pool, memtly, jobPayload.parse(payload).partyId, isLastAttempt),
          },

    /** Uses a gallery that an admin created in Memtly. */
    enter: async (
      connection: Connection,
      partyId: number,
      gallery: { identifier: string; key: string },
    ): Promise<void> => {
      await cancelJobs(connection, JOB_TYPE, { partyId });
      await connection.execute(
        `UPDATE parties SET memtly_status = 'ready', memtly_error = NULL,
                memtly_gallery_id = ?, memtly_gallery_key_enc = ?
          WHERE id = ?`,
        [gallery.identifier, secrets.seal(gallery.key, GALLERY_KEY_CONTEXT), partyId],
      );
    },

    state: async (database: Database, partyId: number): Promise<GalleryState> => {
      const [rows] = await database.execute<RowDataPacket[]>(
        'SELECT memtly_status AS status, memtly_error AS error FROM parties WHERE id = ?',
        [partyId],
      );
      if (!rows[0]) throw new Error(`No party ${partyId}`);
      return rows[0] as GalleryState;
    },

    isReady,

    /** Whether guests may see the gallery, which is from the start of the party. */
    isOpenToGuests: async (
      database: Database,
      party: Pick<Party, 'id' | 'startsAt' | 'dateVoteOpen'>,
    ): Promise<boolean> => hasStarted(party) && (await isReady(database, party.id)),

    /** The link that opens the gallery, or null while there is none. It contains the key. */
    guestUrl: async (database: Database, partyId: number): Promise<string | null> => {
      const [rows] = await database.execute<RowDataPacket[]>(
        `SELECT memtly_gallery_id AS identifier, memtly_gallery_key_enc AS sealedKey
           FROM parties WHERE id = ? AND memtly_status = 'ready'`,
        [partyId],
      );
      const gallery = rows[0] as { identifier: string; sealedKey: Buffer } | undefined;
      if (!gallery) return null;
      const key = secrets.open(gallery.sealedKey, GALLERY_KEY_CONTEXT);
      return galleryUrl(publicUrl, gallery.identifier, key);
    },

    /** Parties whose gallery needs an admin's attention. */
    listFailed: async (database: Database): Promise<{ slug: string; title: string }[]> => {
      const [rows] = await database.execute<RowDataPacket[]>(
        `SELECT slug, title FROM parties
          WHERE memtly_status = 'failed' AND archived_at IS NULL ORDER BY starts_at, id`,
      );
      return rows as { slug: string; title: string }[];
    },
  };
}

function newKey(): string {
  return randomBytes(24).toString('hex');
}

/**
 * The party's title. Memtly refuses a name twice, so a party that shares its title with an
 * earlier one also gets its slug, which is unique.
 */
function galleryName(title: string, slug: string): string {
  const suffix = slugify(title) === slug ? '' : ` (${slug})`;
  return title.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
}
