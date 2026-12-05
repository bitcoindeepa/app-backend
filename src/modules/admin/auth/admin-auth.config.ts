import { Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import type { betterAuth as BetterAuth } from 'better-auth';
import type {
  admin as AdminPlugin,
  jwt as JwtPlugin,
} from 'better-auth/plugins';
import type { BetterAuthPlugin } from 'better-auth';
import type { mcp as McpPlugin } from '@better-auth/mcp';
import type { cimd as CimdPlugin } from '@better-auth/cimd';
import type { fetchClientMetadataResource as FetchClientMetadataResource } from '@better-auth/cimd/node';
import type {
  APIError as BetterAuthAPIError,
  createAuthMiddleware as CreateAuthMiddleware,
  getIP as GetIP,
  getSessionFromCtx as GetSessionFromCtx,
} from 'better-auth/api';
import type { AuditEntry } from '../../audit/audit.constants';
import { AUDITED_AUTH_PATHS, authAuditEntry } from './admin-auth-audit';
import type { toNodeHandler as ToNodeHandler } from 'better-auth/node';
import {
  ADMIN_AUTH_BASE_PATH,
  ADMIN_PLUGIN_PATHS,
  ADMIN_ROLE,
  adminAppOrigins,
} from './admin-auth.constants';
import { importEsm } from '../../../common/import-esm';

export interface AdminAuthOptions {
  pool: Pool;
  /** Unset in development: Better Auth then uses its built-in dev secret. */
  secret: string | undefined;
  baseURL: string;
  production: boolean;
  /** ADMIN_COOKIE_SAME_SITE: 'none' only for a non-production dashboard on another site */
  sameSite?: string;
  /**
   * When set, admin sign-in is also an OAuth 2.1 authorization server for the
   * DB MCP endpoint (see src/modules/mcp): MCP clients send the admin here to
   * sign in, and get a JWT access token bound to `resource`.
   */
  mcp?: AdminMcpOAuthOptions;
  /**
   * Receives an audit entry for every sign-in (also refused ones), sign-out
   * and OAuth consent answer (AuditService.log in the app; unset in scripts).
   */
  onAudit?: (entry: AuditEntry) => void;
  /**
   * Sends the "reset your password" email with the token (the dashboard's
   * /reset-password page turns it into a new password). Unset: password reset
   * is off (scripts).
   */
  sendPasswordReset?: (input: {
    user: { id: string; email: string; name: string };
    token: string;
  }) => Promise<void>;
}

/** How long a password reset link works (seconds). */
export const PASSWORD_RESET_TTL_SECONDS = 60 * 60;

export interface AdminMcpOAuthOptions {
  /** Canonical MCP resource URL (MCP_RESOURCE_URL); tokens are audience-bound to it. */
  resource: string;
  /** Absolute URLs on the admin dashboard. */
  loginPage: string;
  consentPage: string;
  /**
   * Origins allowed to host a Client ID Metadata Document client (Claude's).
   * Empty = no CIMD: only pre-registered clients can connect.
   */
  clientMetadataOrigins?: readonly string[];
  /**
   * Lets a signed-in admin create OAuth clients. Only `bun run
   * mcp:client:create` sets it; the running app never does, so nobody can
   * create or change a client through the API.
   */
  allowClientCreation?: boolean;
}

/** camelCase field -> snake_case column, like the rest of the admin_* tables. */
const snakeCase = (name: string) =>
  name.replace(/[A-Z]+/g, (caps) => `_${caps.toLowerCase()}`);

/**
 * Maps every model of a plugin's schema to an `admin_<snake_case>` table with
 * snake_case columns (oauthClient.redirectUris -> admin_oauth_client.redirect_uris).
 * The tables are created by the 20261209000000 migration; the column list in
 * mcp-oauth-schema.spec.ts pins this mapping to it.
 */
export function adminSnakeCaseSchema(
  schema: Record<string, { fields: object }>,
) {
  return Object.fromEntries(
    Object.entries(schema).map(([model, { fields }]) => [
      model,
      {
        modelName: `admin_${snakeCase(model)}`,
        fields: Object.fromEntries(
          Object.keys(fields).map((field) => [field, snakeCase(field)]),
        ),
      },
    ]),
  );
}

/**
 * OAuth provider for MCP clients (Claude). Better Auth's jwt plugin signs the
 * access tokens (keys in admin_jwks, public set at /jwks); its own session
 * JWT route and header are turned off, so the only JWTs it issues are these.
 *
 * - Claude identifies itself with a Client ID Metadata Document (CIMD): its
 *   client_id is an https URL on claude.ai whose JSON lists its redirect URIs,
 *   so it connects with no registration and no client id to paste. Only
 *   documents on `clientMetadataOrigins` are fetched.
 * - No dynamic client registration; other clients are pre-registered with
 *   `bun run mcp:client:create`, and nobody can create or change one through
 *   the API (clientPrivileges), not even a signed-in admin.
 * - authorization_code + refresh_token only (no client_credentials: every
 *   token belongs to one admin).
 * - Sign-in and consent happen on the admin dashboard.
 */
async function mcpOAuthPlugins(
  options: AdminMcpOAuthOptions,
): Promise<BetterAuthPlugin[]> {
  const { jwt } = await importEsm<{ jwt: typeof JwtPlugin }>(
    'better-auth/plugins',
  );
  const { mcp } = await importEsm<{ mcp: typeof McpPlugin }>(
    '@better-auth/mcp',
  );
  const mcpOptions = {
    resource: options.resource,
    loginPage: options.loginPage,
    consentPage: options.consentPage,
    scopes: ['openid', 'profile', 'email', 'offline_access'],
    grantTypes: ['authorization_code', 'refresh_token'] as (
      | 'authorization_code'
      | 'refresh_token'
    )[],
    // Every client is public (PKCE, no secret): say so in the discovery document
    advertisedMetadata: {
      token_endpoint_auth_methods_supported: ['none' as const],
    },
    allowDynamicClientRegistration: false,
    allowUnauthenticatedClientRegistration: false,
    clientPrivileges: ({
      action,
      user,
    }: {
      action: string;
      user?: Record<string, unknown>;
    }) =>
      options.allowClientCreation === true &&
      action === 'create' &&
      user?.role === ADMIN_ROLE,
  };
  // The schema option needs the plugin's own model list, so build it once to read it.
  const jwtSchema = adminSnakeCaseSchema(jwt().schema);
  const mcpSchema = adminSnakeCaseSchema(mcp(mcpOptions).schema);
  const plugins: BetterAuthPlugin[] = [
    jwt({ disableSettingJwtHeader: true, schema: jwtSchema }),
    mcp({ ...mcpOptions, schema: mcpSchema }),
  ];

  const metadataOrigins = new Set(options.clientMetadataOrigins ?? []);
  if (metadataOrigins.size > 0) {
    const { cimd } = await importEsm<{ cimd: typeof CimdPlugin }>(
      '@better-auth/cimd',
    );
    const { fetchClientMetadataResource } = await importEsm<{
      fetchClientMetadataResource: typeof FetchClientMetadataResource;
    }>('@better-auth/cimd/node');
    plugins.push(
      cimd({
        // Resolves DNS once, refuses private addresses and redirects
        fetchClientMetadataResource,
        metadataProfile: 'mcp-2026-07-28',
        // Only fetch documents from Claude's own origins
        isMetadataDocumentUrlAllowed: (clientIdUrl) => {
          try {
            return metadataOrigins.has(new URL(clientIdUrl).origin);
          } catch {
            return false;
          }
        },
      }),
    );
  }
  return plugins;
}

/**
 * The session cookie's SameSite/Secure. Lax by default: the dashboard and the
 * API share one registrable domain (admin.<domain> / api.<domain>), so the
 * cookie is first-party, survives Safari's third-party cookie blocking and
 * isn't sent on cross-site POSTs. A dev/staging dashboard on another site (a
 * vercel.app URL against a railway.app API) can opt into None (needs HTTPS);
 * env validation refuses that in production, and browsers that block
 * third-party cookies (Safari) still won't send it.
 */
export function adminCookieAttributes(
  production: boolean,
  sameSite: string | undefined,
): { sameSite: 'lax' | 'none'; secure: boolean } {
  if (!production && sameSite === 'none') {
    return { sameSite: 'none', secure: true };
  }
  return { sameSite: 'lax', secure: production };
}

export async function createAdminAuth({
  pool,
  secret,
  baseURL,
  production,
  sameSite,
  mcp,
  onAudit,
  sendPasswordReset,
}: AdminAuthOptions) {
  const { betterAuth } = await importEsm<{ betterAuth: typeof BetterAuth }>(
    'better-auth',
  );
  const { admin } = await importEsm<{ admin: typeof AdminPlugin }>(
    'better-auth/plugins',
  );
  const { APIError, createAuthMiddleware, getIP, getSessionFromCtx } =
    await importEsm<{
      APIError: typeof BetterAuthAPIError;
      createAuthMiddleware: typeof CreateAuthMiddleware;
      getIP: typeof GetIP;
      getSessionFromCtx: typeof GetSessionFromCtx;
    }>('better-auth/api');

  const timestamps = { createdAt: 'created_at', updatedAt: 'updated_at' };
  /** Client IP (as Better Auth works it out for sessions) and user agent. */
  const requestInfo = (ctx: {
    request?: Request;
    headers?: Headers;
    context: { options: Parameters<typeof getIP>[1] };
  }) => {
    const headers = ctx.request?.headers ?? ctx.headers;
    return {
      ipAddress: headers ? getIP(headers, ctx.context.options) : null,
      userAgent: headers?.get('user-agent') ?? null,
    };
  };
  const oauthPlugins = mcp ? await mcpOAuthPlugins(mcp) : [];

  return betterAuth({
    appName: 'BitcoinDeepa Admin',
    database: pool,
    secret,
    baseURL,
    basePath: ADMIN_AUTH_BASE_PATH,
    trustedOrigins: adminAppOrigins(),
    disabledPaths: [
      ...ADMIN_PLUGIN_PATHS,
      // The jwt plugin's session-JWT route (MCP access tokens come from /oauth2/token)
      ...(mcp ? ['/token'] : []),
    ],
    emailAndPassword: {
      enabled: true,
      // Admins are created with `bun run admin:create`, never self-registered
      disableSignUp: true,
      minPasswordLength: 12,
      ...(sendPasswordReset
        ? {
            resetPasswordTokenExpiresIn: PASSWORD_RESET_TTL_SECONDS,
            // A reset signs the admin out everywhere (someone may know the old one)
            revokeSessionsOnPasswordReset: true,
            sendResetPassword: async ({
              user,
              token,
            }: {
              user: { id: string; email: string; name: string } & Record<
                string,
                unknown
              >;
              token: string;
            }) => {
              // Only active dashboard accounts get a link; the answer is the same either way
              if (user.role !== ADMIN_ROLE || user.banned === true) return;
              // A failed send must look like any other answer (no account probing)
              await sendPasswordReset({ user, token }).catch((error: unknown) =>
                new Logger('AdminAuth').error(
                  `Password reset email to ${user.email} failed: ${error instanceof Error ? error.message : String(error)}`,
                ),
              );
            },
            onPasswordReset: ({
              user,
            }: {
              user: { id: string; email: string };
            }) => {
              onAudit?.({
                action: 'UPDATE',
                entityType: 'admin_user',
                entityId: user.id,
                source: 'ADMIN',
                adminUserId: user.id,
                actorEmail: user.email,
                succeeded: true,
                snapshot: { event: 'password_reset' },
              });
              return Promise.resolve();
            },
          }
        : {}),
    },
    user: {
      modelName: 'admin_user',
      fields: { emailVerified: 'email_verified', ...timestamps },
    },
    session: {
      modelName: 'admin_session',
      fields: {
        userId: 'user_id',
        expiresAt: 'expires_at',
        ipAddress: 'ip_address',
        userAgent: 'user_agent',
        ...timestamps,
      },
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh once a day
    },
    account: {
      modelName: 'admin_account',
      fields: {
        accountId: 'account_id',
        providerId: 'provider_id',
        userId: 'user_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        ...timestamps,
      },
    },
    verification: {
      modelName: 'admin_verification',
      fields: { expiresAt: 'expires_at', ...timestamps },
    },
    plugins: [
      admin({
        defaultRole: 'user',
        adminRoles: [ADMIN_ROLE],
        schema: {
          user: {
            fields: { banReason: 'ban_reason', banExpires: 'ban_expires' },
          },
          session: { fields: { impersonatedBy: 'impersonated_by' } },
        },
      }),
      ...oauthPlugins,
    ],
    // Audit trail: sign-ins (also refused ones), sign-outs and OAuth consents
    hooks: onAudit
      ? {
          // A sign-out ends the session, so who it was is read before
          before: createAuthMiddleware(async (ctx) => {
            if (ctx.path !== '/sign-out') return;
            const session = await getSessionFromCtx(ctx).catch(() => null);
            const entry = authAuditEntry({
              path: ctx.path,
              user: session?.user,
              ...requestInfo(ctx),
            });
            if (entry) onAudit(entry);
          }),
          after: createAuthMiddleware((ctx) => {
            if (
              ctx.path === '/sign-out' ||
              !(AUDITED_AUTH_PATHS as readonly string[]).includes(ctx.path)
            ) {
              return Promise.resolve();
            }
            const returned: unknown = ctx.context.returned;
            const failed = returned instanceof APIError;
            const user =
              ctx.context.newSession?.user ?? ctx.context.session?.user;
            const entry = authAuditEntry({
              path: ctx.path,
              user: failed && ctx.path === '/sign-in/email' ? null : user,
              body: ctx.body as Record<string, unknown> | undefined,
              error: failed
                ? {
                    status: returned.status,
                    message: (returned.body as { message?: unknown })?.message,
                  }
                : null,
              ...requestInfo(ctx),
            });
            if (entry) onAudit(entry);
            return Promise.resolve();
          }),
        }
      : undefined,
    databaseHooks: {
      session: {
        create: {
          // Only admins may hold a session - anyone else is refused at sign-in
          before: async (session) => {
            const { rows } = await pool.query<{ role: string | null }>(
              'SELECT role FROM admin_user WHERE id = $1',
              [session.userId],
            );
            if (rows[0]?.role !== ADMIN_ROLE) {
              // APIError extends Error; its base type just doesn't resolve under
              // this project's CommonJS module resolution.
              // eslint-disable-next-line @typescript-eslint/only-throw-error
              throw new APIError('FORBIDDEN', {
                message: 'Only admins can sign in to the dashboard',
              });
            }
            return { data: session };
          },
        },
      },
    },
    rateLimit: {
      enabled: production,
      window: 60,
      max: 30,
      // Each request sends an email
      customRules: { '/request-password-reset': { window: 15 * 60, max: 5 } },
    },
    advanced: {
      cookiePrefix: 'bd-admin',
      defaultCookieAttributes: adminCookieAttributes(production, sameSite),
    },
  });
}

/** Node/Express request handler for everything under ADMIN_AUTH_BASE_PATH. */
export async function createAdminAuthHandler(auth: AdminAuth) {
  const { toNodeHandler } = await importEsm<{
    toNodeHandler: typeof ToNodeHandler;
  }>('better-auth/node');
  return toNodeHandler(auth);
}

export type AdminAuth = Awaited<ReturnType<typeof createAdminAuth>>;
export type AdminSession = NonNullable<
  Awaited<ReturnType<AdminAuth['api']['getSession']>>
>;
