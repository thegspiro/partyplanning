import type {
  FastifyRequest,
  onRequestAsyncHookHandler,
  preHandlerAsyncHookHandler,
} from 'fastify';
import type { Connection } from 'mysql2/promise';

export interface AdminIdentity {
  id: number;
  email: string;
  displayName: string;
}

export interface AuditEntry {
  adminId: number;
  /** For example contact.create. */
  action: string;
  entityType: string;
  entityId: number | null;
  details: Record<string, unknown>;
}

/** What admin pages need from authentication. */
export interface AdminAuth {
  /** Lets only a full session through and sets request.admin. Otherwise it sends the reply. */
  requireAdmin: onRequestAsyncHookHandler;
  /**
   * Checks the Origin header and the CSRF token on every request except GET and HEAD. The token
   * comes from the x-csrf-token header, body._csrf, or body._csrf.value (multipart forms parsed
   * with attachFieldsToBody).
   */
  verifyCsrf: preHandlerAsyncHookHandler;
  /** The token to put in a form's hidden _csrf field. */
  csrfToken: (request: FastifyRequest) => string;
  /** Writes to audit_log on the caller's connection, so it joins the caller's transaction. */
  recordAudit: (connection: Connection, entry: AuditEntry) => Promise<void>;
}

declare module 'fastify' {
  interface FastifyRequest {
    admin: AdminIdentity | null;
  }
}

/** The signed-in admin. Only for routes behind requireAdmin. */
export function currentAdmin(request: FastifyRequest): AdminIdentity {
  if (request.admin === null) throw new Error('No admin on a request that requires one');
  return request.admin;
}
