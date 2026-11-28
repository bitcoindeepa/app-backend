/**
 * Vocabulary of the audit trail (`audit_log`, see audit.service.ts).
 * The values match the migration's CHECK constraints.
 */
export const AUDIT_ACTIONS = [
  'READ',
  'CREATE',
  'UPDATE',
  'DELETE',
  'SIGN_IN',
  'SIGN_OUT',
  'CONSENT',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** ADMIN = the admin dashboard and its sign-in; MCP = the DB MCP connector. */
export const AUDIT_SOURCES = ['ADMIN', 'MCP'] as const;
export type AuditSource = (typeof AUDIT_SOURCES)[number];

/** entity_type of entries that aren't about one row. */
export const AuditEntity = {
  /** A dashboard request with no more specific entity (method, path, query in the snapshot) */
  ADMIN_REQUEST: 'admin_request',
  /** A DB MCP tool call (tool, SQL, params, row count or error in the snapshot) */
  MCP_REQUEST: 'mcp_request',
  /** A sign-in or sign-out */
  ADMIN_SESSION: 'admin_session',
  /** An admin allowing or denying an OAuth client (Claude) */
  OAUTH_CONSENT: 'oauth_consent',
} as const;

export interface AuditEntry {
  action: AuditAction;
  entityType: string;
  entityId?: string | null;
  source: AuditSource;
  /** Who: null for a failed sign-in (actorEmail then holds the email tried) */
  adminUserId?: string | null;
  actorEmail?: string | null;
  succeeded: boolean;
  snapshot?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
}
