import type { AuditEntry } from '../../audit/audit.constants';
import { AuditEntity } from '../../audit/audit.constants';

/** What the sign-in, sign-out and consent hooks know about one request. */
export interface AuthAuditInput {
  path: string;
  /** The signed-in admin, when there is one */
  user?: { id: string; email: string } | null;
  /** Body of the request (email tried, consent answer, signed OAuth query) */
  body?: Record<string, unknown> | null;
  /** The refusal, when the request failed */
  error?: { status?: unknown; message?: unknown } | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/** Better Auth paths that get an audit entry. */
export const AUDITED_AUTH_PATHS = [
  '/sign-in/email',
  '/sign-out',
  '/oauth2/consent',
] as const;

/**
 * The audit entry for a sign-in (good or refused), a sign-out, or an admin's
 * answer to an OAuth client asking for access. Null for other paths, and for
 * a sign-out without a session (nothing to record).
 */
export function authAuditEntry(input: AuthAuditInput): AuditEntry | null {
  const base = {
    source: 'ADMIN' as const,
    adminUserId: input.user?.id ?? null,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
  };
  const failure = input.error
    ? {
        status: input.error.status,
        error:
          typeof input.error.message === 'string'
            ? input.error.message.slice(0, 500)
            : undefined,
      }
    : {};
  const oauthQuery =
    typeof input.body?.oauth_query === 'string'
      ? new URLSearchParams(input.body.oauth_query)
      : null;
  const clientId = oauthQuery?.get('client_id') ?? null;

  switch (input.path) {
    case '/sign-in/email': {
      const tried =
        typeof input.body?.email === 'string'
          ? input.body.email.trim().toLowerCase()
          : null;
      return {
        ...base,
        action: 'SIGN_IN',
        entityType: AuditEntity.ADMIN_SESSION,
        actorEmail: input.user?.email ?? tried,
        succeeded: !input.error && !!input.user,
        snapshot: {
          method: 'password',
          // Signing in to connect an MCP client (Claude)
          ...(clientId ? { oauth_client_id: clientId } : {}),
          ...failure,
        },
      };
    }
    case '/sign-out':
      if (!input.user) return null;
      return {
        ...base,
        action: 'SIGN_OUT',
        entityType: AuditEntity.ADMIN_SESSION,
        actorEmail: input.user.email,
        succeeded: true,
      };
    case '/oauth2/consent':
      return {
        ...base,
        action: 'CONSENT',
        entityType: AuditEntity.OAUTH_CONSENT,
        entityId: clientId,
        actorEmail: input.user?.email ?? null,
        succeeded: !input.error,
        snapshot: {
          accepted: input.body?.accept === true,
          ...(oauthQuery?.get('scope')
            ? { scope: oauthQuery.get('scope') }
            : {}),
          ...(oauthQuery?.get('resource')
            ? { resource: oauthQuery.get('resource') }
            : {}),
          ...failure,
        },
      };
    default:
      return null;
  }
}
