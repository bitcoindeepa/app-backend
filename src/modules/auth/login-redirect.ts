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

/** Added to the return path of a sign-in that created the member: the app counts `sign_up` */
export const NEW_MEMBER_PARAM = 'new_member';

/**
 * Only a same-app path: one leading "/", no "//" or "/\" (another host), no
 * control characters. Anything else returns to "/". Our own new-member marker
 * is dropped: the app may send back the address it is on, and only the
 * sign-in that creates a member may carry it.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512) return '/';
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  if (value.includes('\\') || hasControlChar(value)) return '/';
  return withoutNewMember(value);
}

function withoutNewMember(path: string): string {
  const url = new URL(path, 'http://app.invalid');
  if (!url.searchParams.has(NEW_MEMBER_PARAM)) return path;
  url.searchParams.delete(NEW_MEMBER_PARAM);
  // Parsing resolves dots: "/.//host" would come out as "//host"
  if (url.pathname.startsWith('//')) return '/';
  return `${url.pathname}${url.search}${url.hash}`;
}

const hasControlChar = (value: string): boolean =>
  [...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
