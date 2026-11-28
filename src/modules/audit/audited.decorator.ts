import { SetMetadata } from '@nestjs/common';
import type { AuditAction } from './audit.constants';

export const AUDITED_KEY = 'audit:entity';
export const SKIP_AUDIT_KEY = 'audit:skip';

export interface AuditedOptions {
  /** Defaults from the method: GET READ, POST CREATE, PUT/PATCH UPDATE, DELETE DELETE */
  action?: AuditAction;
  /** The row's table, e.g. user_bank_account (default admin_request) */
  entity: string;
  /**
   * Where the row's id is: a route param name (default 'id'), or 'response'
   * for the `id` of what the handler returns (a created row).
   */
  idFrom?: string;
}

/**
 * Names what an admin endpoint acts on, so its audit entry reads
 * "UPDATE user_bank_account <id>" instead of "POST /admin/bank-reviews/...".
 * Every admin request is audited with or without it (AdminAuditInterceptor).
 */
export const Audited = (options: AuditedOptions) =>
  SetMetadata(AUDITED_KEY, options);

/** Leaves a frequently polled, harmless admin endpoint out of the audit trail. */
export const SkipAudit = () => SetMetadata(SKIP_AUDIT_KEY, true);
