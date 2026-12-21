import type { Pool } from 'mysql2/promise';
import type { Migration } from './db/migration-files.ts';
import { migrationStatus } from './db/migrator.ts';

export type Readiness =
  { ready: true } | { ready: false; reason: 'database_unavailable' | 'migrations_pending' };

export type ReadinessCheck = () => Promise<Readiness>;

/**
 * Ready means the database answers and has every migration this release needs. Extra
 * migrations from a newer release are fine, so rolling back the image alone works.
 */
export function databaseReadiness(
  pool: Pool,
  migrations: readonly Migration[],
  onError: (error: unknown) => void,
): ReadinessCheck {
  return async () => {
    try {
      const { pending } = await migrationStatus(pool, migrations);
      return pending.length === 0
        ? { ready: true }
        : { ready: false, reason: 'migrations_pending' };
    } catch (error) {
      onError(error);
      return { ready: false, reason: 'database_unavailable' };
    }
  };
}
