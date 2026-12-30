import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { JSONWebKeySet, JWTPayload } from 'jose';
import { KnexService } from '../knex/knex.service';
import { errorMessage } from '../../common/error-message';
import type { AdminAuth } from '../admin/auth/admin-auth.config';
import { ADMIN_AUTH, ADMIN_ROLE } from '../admin/auth/admin-auth.constants';
import { hasPermission, loadAdminAccess } from '../admin/iam/admin-access';
import {
  isAllowedMcpClient,
  McpOAuthConfig,
  readMcpOAuthConfig,
} from './mcp-config.util';
import { importEsm } from '../../common/import-esm';

// jose is ESM-only (see importEsm)
const importJose = () => importEsm<typeof import('jose')>('jose');

/** The admin behind one MCP request (attached as `request.mcpAdmin`). */
export interface McpPrincipal {
  adminUserId: string;
  email: string;
  name: string;
  /** OAuth client the token was issued to (`azp`). */
  clientId: string;
}

export type McpRequest = Request & { mcpAdmin?: McpPrincipal };

/** The OAuth provider's server-side endpoints used here (plugins added at runtime). */
interface McpProviderApi {
  getJwks(): Promise<JSONWebKeySet>;
  getOAuthServerConfig(): Promise<{ issuer: string }>;
}

export function mcpProviderApi(auth: AdminAuth): McpProviderApi {
  return auth.api as unknown as McpProviderApi;
}

/** Signing keys are re-read at most this often (and at once for an unknown key id). */
const JWKS_TTL_MS = 5 * 60 * 1000;

export interface McpTokenCheck {
  jwks: JSONWebKeySet;
  issuer: string;
  audience: string;
  allowedClientIds: ReadonlySet<string>;
  /** Origins of accepted Client ID Metadata Document clients (Claude's). */
  clientMetadataOrigins: ReadonlySet<string>;
}

/**
 * The verified claims of an MCP access token, or the reason it is refused.
 * Better Auth issues it as a JWT signed with the admin_jwks key, audience =
 * MCP_RESOURCE_URL; the session JWTs the jwt plugin could also sign have
 * another audience and are refused.
 */
export async function verifyMcpAccessToken(
  token: string,
  check: McpTokenCheck,
): Promise<
  | { claims: JWTPayload & { sub: string; azp: string } }
  | { error: string; unknownKey?: boolean }
> {
  const { jwtVerify, createLocalJWKSet, errors } = await importJose();
  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(
      token,
      createLocalJWKSet(check.jwks),
      {
        issuer: check.issuer,
        audience: check.audience,
        requiredClaims: ['sub', 'azp', 'exp'],
      },
    ));
  } catch (error) {
    return {
      error: errorMessage(error),
      unknownKey: error instanceof errors.JWKSNoMatchingKey,
    };
  }
  const azp = claims.azp;
  if (typeof azp !== 'string' || !isAllowedMcpClient(check, azp)) {
    return { error: `client ${String(azp)} is not an allowed MCP client` };
  }
  // A DPoP-bound token needs a proof we don't check: refuse it
  if (claims.cnf !== undefined) {
    return { error: 'sender-constrained (DPoP) tokens are not supported' };
  }
  return { claims: claims as JWTPayload & { sub: string; azp: string } };
}

/**
 * Guards the DB MCP endpoint with an OAuth access token from the admin
 * dashboard's own sign-in (Better Auth, see admin-auth.config.ts): the MCP
 * client (Claude) sends the admin through the dashboard's sign-in page, then
 * calls with `Authorization: Bearer <token>`. There is no shared password.
 *
 *   no / invalid / expired token, or one for another resource → 401 +
 *     WWW-Authenticate pointing at the protected-resource metadata, which is
 *     what starts the client's OAuth flow
 *   token issued to an OAuth client that is neither Claude (a CIMD client_id on
 *     claude.ai / claude.com) nor in MCP_OAUTH_ALLOWED_CLIENT_IDS → 401
 *   valid token, but the admin is gone, banned or no longer an admin → 403
 *
 * The admin is looked up on every request, so removing or banning someone
 * applies to their very next MCP call.
 */
@Injectable()
export class McpAuthGuard implements CanActivate {
  private readonly logger = new Logger(McpAuthGuard.name);
  private readonly config: McpOAuthConfig | null = readMcpOAuthConfig();
  private keys: { at: number; jwks: JSONWebKeySet; issuer: string } | null =
    null;

  constructor(
    @Inject(ADMIN_AUTH) private readonly auth: AdminAuth,
    private readonly knexService: KnexService,
  ) {
    if (!this.config) {
      this.logger.error(
        'MCP_DB_ENABLED is true but MCP_RESOURCE_URL (https, path /mcp) or ADMIN_APP_URL is not set - the MCP endpoint is disabled.',
      );
    } else if (
      this.config.allowedClientIds.size === 0 &&
      this.config.clientMetadataOrigins.size === 0
    ) {
      this.logger.warn(
        'No MCP client can connect: MCP_OAUTH_CLIENT_METADATA_ORIGINS is empty and MCP_OAUTH_ALLOWED_CLIENT_IDS is not set.',
      );
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<McpRequest>();
    const response = http.getResponse<Response>();
    const config = this.config;
    if (!config) {
      throw new ServiceUnavailableException(
        'MCP endpoint is disabled: OAuth is not configured',
      );
    }

    const header = request.headers.authorization;
    const token =
      typeof header === 'string'
        ? (/^Bearer\s+(\S+)\s*$/i.exec(header)?.[1] ?? null)
        : null;
    if (!token) {
      this.challenge(response, config);
      throw new UnauthorizedException(
        'Sign in with your BitcoinDeepa admin account to use this MCP',
      );
    }

    const verified = await this.verify(token, config);
    if ('error' in verified) {
      this.logger.warn(`MCP access token refused: ${verified.error}`);
      this.challenge(response, config, 'invalid_token');
      throw new UnauthorizedException('Invalid or expired access token');
    }

    const result = await this.principalFor(
      verified.claims.sub,
      verified.claims.azp,
    );
    if ('denied' in result) {
      this.logger.warn(
        `MCP access denied for admin ${verified.claims.sub}: ${result.denied}`,
      );
      throw new ForbiddenException(result.denied);
    }
    request.mcpAdmin = result.principal;
    return true;
  }

  private async verify(token: string, config: McpOAuthConfig) {
    const check = async (fresh: boolean) => {
      const keys = await this.signingKeys(fresh);
      return verifyMcpAccessToken(token, {
        jwks: keys.jwks,
        issuer: keys.issuer,
        audience: config.resourceUrl,
        allowedClientIds: config.allowedClientIds,
        clientMetadataOrigins: config.clientMetadataOrigins,
      });
    };
    const first = await check(false);
    // A key rotated since the last read: read the keys once more
    return 'error' in first && first.unknownKey ? check(true) : first;
  }

  private async signingKeys(fresh: boolean) {
    if (!fresh && this.keys && Date.now() - this.keys.at < JWKS_TTL_MS) {
      return this.keys;
    }
    const api = mcpProviderApi(this.auth);
    const [jwks, server] = await Promise.all([
      api.getJwks(),
      api.getOAuthServerConfig(),
    ]);
    this.keys = { at: Date.now(), jwks, issuer: server.issuer };
    return this.keys;
  }

  /** The active admin behind the token, or why there is none. */
  private async principalFor(
    adminUserId: string,
    clientId: string,
  ): Promise<{ principal: McpPrincipal } | { denied: string }> {
    const admin:
      | {
          id: string;
          email: string;
          name: string;
          role: string | null;
          banned: boolean | null;
          ban_expires: Date | null;
        }
      | undefined = await this.knexService
      .knex('admin_user')
      .where({ id: adminUserId })
      .first('id', 'email', 'name', 'role', 'banned', 'ban_expires');
    if (!admin) {
      return { denied: 'No BitcoinDeepa admin account for this sign-in' };
    }
    if (admin.role !== ADMIN_ROLE) {
      return { denied: 'This account is not an admin' };
    }
    const banActive =
      admin.banned &&
      (!admin.ban_expires || new Date(admin.ban_expires) > new Date());
    if (banActive) {
      return { denied: 'This admin account is banned' };
    }
    const access = await loadAdminAccess(this.knexService.knex, admin.id);
    if (!hasPermission(access, 'mcp', 'read')) {
      return { denied: "This admin's role doesn't allow Claude (MCP) access" };
    }
    return {
      principal: {
        adminUserId: admin.id,
        email: admin.email,
        name: admin.name,
        clientId,
      },
    };
  }

  private challenge(
    response: Response,
    config: McpOAuthConfig,
    error?: string,
  ): void {
    const parts = [`resource_metadata="${config.resourceMetadataUrl}"`];
    if (error) parts.push(`error="${error}"`);
    response.setHeader('WWW-Authenticate', `Bearer ${parts.join(', ')}`);
  }
}
