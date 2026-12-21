import type { Connection } from 'mysql2/promise';
import type { AuditEntry } from './auth.ts';

export async function recordAudit(connection: Connection, entry: AuditEntry): Promise<void> {
  await connection.execute(
    `INSERT INTO audit_log (admin_id, action, entity_type, entity_id, details, created_at)
     VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
    [entry.adminId, entry.action, entry.entityType, entry.entityId, JSON.stringify(entry.details)],
  );
}
