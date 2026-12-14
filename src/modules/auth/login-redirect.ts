import type { OidcRejection } from './auth.service';

/** How long a redirect sign-in attempt (CeyPass) stays usable */
export const LOGIN_ATTEMPT_TTL_MS = 10 * 60 * 1000;

/** The web sign-in's ?login_error= codes */
export type LoginErrorCode =
  | OidcRejection
  | 'not_configured'
  | 'cancelled'
  | 'bad_state'
  | 'attempt_expired'
  | 'exchange_failed'
  | 'rate_limited'
  /** An old Log In with Telegram link: the web is CeyPass + passkey only now */
  | 'telegram_web_login_removed'
  // Sign in with CeyPass (ceypass-oidc.service.ts)
  | 'missing_link_id'
  /** CeyPass answered an OAuth error other than access_denied (our setup) */
  | 'ceypass_unavailable'
  /** Connecting CeyPass: that CeyPass account is another member's */
  | 'ceypass_in_use'
  /** Connecting CeyPass: this member already has another CeyPass account */
  | 'ceypass_other_account'
  /**
   * Connecting CeyPass again after the member stopped sharing: only the
   * CeyPass account they used before (user.service connectCeyPass)
   */
  | 'ceypass_reconnect_same_account'
  /** Connecting CeyPass needs a signed-in web session */
  | 'signed_out'
  /** Connecting CeyPass needs a session unlocked with the member's passkey */
  | 'passkey_required';

export class LoginError extends Error {
  constructor(readonly code: LoginErrorCode) {
    super(code);
  }
}

/**
 * Only a same-app path: one leading "/", no "//" or "/\" (another host), no
 * control characters. Anything else returns to "/".
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512) return '/';
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  if (value.includes('\\') || hasControlChar(value)) return '/';
  return value;
}

const hasControlChar = (value: string): boolean =>
  [...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
