/**
 * Settings for the read-only DB MCP endpoint (POST /mcp).
 *
 * The endpoint is an OAuth 2.1 protected resource. Its authorization server
 * is the admin dashboard's own Better Auth (admin-auth.config.ts), so a
 * connection is always one named admin who signed in with their dashboard
 * email + password.
 *
 *   MCP_DB_ENABLED                 'true' mounts /mcp and the OAuth endpoints
 *   MCP_RESOURCE_URL               exact public URL of the endpoint, e.g. https://api.bitcoindeepa.com/mcp
 *   MCP_OAUTH_ALLOWED_CLIENT_IDS   comma-separated OAuth client IDs whose tokens are accepted
 *                                  (created with `bun run mcp:client:create`)
 *
 * The sign-in and consent pages are the admin dashboard's (first ADMIN_APP_URL).
 */
import { adminAppOrigins } from '../admin/auth/admin-auth.constants';

/** The route McpController is mounted on; MCP_RESOURCE_URL must end with it. */
export const MCP_ENDPOINT_PATH = '/mcp';

/** Where claude.ai (web, desktop, mobile) receives the authorization code. */
export const CLAUDE_HOSTED_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

/** Admin dashboard routes the authorization server sends the browser to. */
export const ADMIN_LOGIN_PATH = '/login';
export const ADMIN_CONSENT_PATH = '/oauth/consent';

export interface McpOAuthConfig {
  /** Canonical resource identifier: tokens are audience-bound to it. */
  resourceUrl: string;
  /** RFC 9728 metadata URL: `<origin>/.well-known/oauth-protected-resource<path>`. */
  resourceMetadataUrl: string;
  /** OAuth clients whose tokens /mcp accepts (`azp` claim). */
  allowedClientIds: ReadonlySet<string>;
  /** Absolute URLs on the admin dashboard. */
  loginPage: string;
  consentPage: string;
}

type Env = Record<string, string | undefined>;

function csv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function isLocal(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export function isMcpEnabled(env: Env = process.env): boolean {
  return env.MCP_DB_ENABLED === 'true';
}

/**
 * Null when MCP is off, or when its settings can't be used: MCP_RESOURCE_URL
 * missing, not https (localhost excepted), with a query/fragment, or on a
 * path other than the one the endpoint is served on (the metadata route
 * would then point clients at a 404); or no admin dashboard to sign in on.
 */
export function readMcpOAuthConfig(
  env: Env = process.env,
): McpOAuthConfig | null {
  if (!isMcpEnabled(env)) return null;
  const raw = env.MCP_RESOURCE_URL?.trim();
  const dashboard = adminAppOriginsFrom(env)[0];
  if (!raw || !dashboard) return null;
  try {
    const resource = new URL(raw);
    if (resource.protocol !== 'https:' && !isLocal(resource)) return null;
    if (resource.search || resource.hash || raw.includes('#')) return null;
    if (resource.username || resource.password) return null;
    const path = resource.pathname.replace(/\/+$/, '');
    if (path !== MCP_ENDPOINT_PATH) return null;
    return {
      resourceUrl: `${resource.origin}${path}`,
      resourceMetadataUrl: `${resource.origin}/.well-known/oauth-protected-resource${path}`,
      allowedClientIds: new Set(csv(env.MCP_OAUTH_ALLOWED_CLIENT_IDS)),
      loginPage: `${dashboard}${ADMIN_LOGIN_PATH}`,
      consentPage: `${dashboard}${ADMIN_CONSENT_PATH}`,
    };
  } catch {
    return null;
  }
}

function adminAppOriginsFrom(env: Env): string[] {
  if (env === process.env) return adminAppOrigins();
  return csv(env.ADMIN_APP_URL).map((origin) => origin.replace(/\/$/, ''));
}
