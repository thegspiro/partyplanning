import type { FastifyRequest } from 'fastify';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { currentAdmin, type AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { lockGuestList } from '../invites/repository.ts';
import type { Party } from './party.ts';

/**
 * Runs one change to a party's form or menu with its audit entry, while no other admin can
 * change them and no guest can reply. `work` returns details for the audit entry.
 */
export function partyChanges(pool: Pool, auth: AdminAuth) {
  return (
    request: FastifyRequest,
    party: Party,
    action: string,
    work: (connection: PoolConnection) => Promise<Record<string, unknown>>,
  ): Promise<void> =>
    inTransaction(pool, async (connection) => {
      await lockGuestList(connection, party.id);
      const details = await work(connection);
      await auth.recordAudit(connection, {
        adminId: currentAdmin(request).id,
        action,
        entityType: 'party',
        entityId: party.id,
        details: { slug: party.slug, ...details },
      });
    });
}
