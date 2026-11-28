import { Injectable, Logger } from '@nestjs/common';
import { KnexService } from '../knex/knex.service';
import { errorMessage } from '../../common/error-message';
import type { AuditEntry } from './audit.constants';

/** Longest user agent kept. */
const MAX_USER_AGENT_CHARS = 512;
/** Longest string value kept anywhere in a snapshot. */
const MAX_STRING_CHARS = 10000;
/** Longest JSON kept for one request body / query. */
const MAX_JSON_CHARS = 4000;

/**
 * Field names whose values are never stored: passwords (adding an admin),
 * tokens, secrets, cookies.
 */
const SECRET_KEY_RE =
  /(password|passcode|secret|token|private_key|authorization|cookie|code_verifier|oauth_query)/i;

/**
 * The audit trail: who did what as an admin, in `audit_log`. Written for every
 * admin dashboard request (AdminAuditInterceptor), every sign-in, sign-out and
 * OAuth consent (admin-auth.config.ts) and every DB MCP tool call
 * (McpDbService). Readable at GET /admin/audit-log.
 *
 * Writes are fire-and-forget: a failed insert is logged and never fails the
 * request being audited.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly knexService: KnexService) {}

  log(entry: AuditEntry): void {
    void this.write(entry);
  }

  /** log(), but awaitable (tests, scripts). Never throws. */
  async write(entry: AuditEntry): Promise<void> {
    try {
      await this.knexService.knex('audit_log').insert(auditRow(entry));
    } catch (error) {
      this.logger.error(
        `Failed to write audit entry (${entry.source} ${entry.action} ${entry.entityType}): ${errorMessage(error)}`,
      );
    }
  }
}

/** The audit_log row for one entry. */
export function auditRow(entry: AuditEntry): Record<string, unknown> {
  return {
    action: entry.action,
    entity_type: entry.entityType.slice(0, 100),
    entity_id: entry.entityId ? String(entry.entityId).slice(0, 200) : null,
    source: entry.source,
    admin_user_id: entry.adminUserId ?? null,
    actor_email: entry.actorEmail ? entry.actorEmail.slice(0, 320) : null,
    succeeded: entry.succeeded,
    snapshot: JSON.stringify(redactSecrets(entry.snapshot ?? {})),
    ip_address: entry.ipAddress ?? null,
    user_agent: entry.userAgent
      ? entry.userAgent.slice(0, MAX_USER_AGENT_CHARS)
      : null,
  };
}

/**
 * Copy of `value` with every field named like a secret replaced by
 * "[REDACTED]" (at any depth) and long strings cut.
 */
export function redactSecrets<T>(value: T, depth = 0): T {
  if (depth > 10) return '[TOO DEEP]' as T;
  if (typeof value === 'string') {
    return (
      value.length > MAX_STRING_CHARS
        ? `${value.slice(0, MAX_STRING_CHARS)}...[truncated]`
        : value
    ) as T;
  }
  if (Array.isArray(value)) {
    return (value as unknown[]).map((v) =>
      redactSecrets(v, depth + 1),
    ) as unknown as T;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] =
        SECRET_KEY_RE.test(k) && v !== null && v !== undefined
          ? '[REDACTED]'
          : redactSecrets(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

/**
 * A request body or query as kept in a snapshot: secrets redacted, and
 * replaced by a note when its JSON is too long. Undefined when empty.
 */
export function auditPayload(
  value: unknown,
): Record<string, unknown> | string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  if (Object.keys(value).length === 0) return undefined;
  const redacted = redactSecrets(value as Record<string, unknown>);
  const json = JSON.stringify(redacted);
  return json.length > MAX_JSON_CHARS
    ? `${json.slice(0, MAX_JSON_CHARS)}...[truncated]`
    : redacted;
}
