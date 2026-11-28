import {
  Controller,
  Get,
  Header,
  Inject,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AdminAuth } from '../admin/auth/admin-auth.config';
import {
  ADMIN_AUTH,
  ADMIN_AUTH_BASE_PATH,
} from '../admin/auth/admin-auth.constants';
import { mcpProviderApi } from './mcp-auth.guard';
import {
  MCP_ENDPOINT_PATH,
  McpOAuthConfig,
  readMcpOAuthConfig,
} from './mcp-config.util';

/**
 * OAuth discovery for the DB MCP endpoint, on the API's root. Public by
 * design: it only says where to sign in, nothing about the data.
 *
 * - Protected-resource metadata (RFC 9728): what the 401 from /mcp points at.
 *   Served at the path-specific URL and at the bare well-known URL.
 * - Authorization-server metadata (RFC 8414 / OIDC discovery): Better Auth's
 *   issuer is BASE_URL + /api/admin-auth, so clients look for it at
 *   /.well-known/<doc>/api/admin-auth. Better Auth only serves these documents
 *   to server-side calls, so they are relayed here.
 */
@Controller('.well-known')
export class McpOAuthMetadataController {
  private readonly config: McpOAuthConfig | null = readMcpOAuthConfig();

  constructor(@Inject(ADMIN_AUTH) private readonly auth: AdminAuth) {}

  @Get([
    'oauth-protected-resource',
    `oauth-protected-resource${MCP_ENDPOINT_PATH}`,
  ])
  @Header('Cache-Control', 'public, max-age=3600')
  async protectedResource() {
    const config = this.requireConfig();
    const { issuer } = await mcpProviderApi(this.auth).getOAuthServerConfig();
    return {
      resource: config.resourceUrl,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      resource_name: 'BitcoinDeepa DB (read-only)',
    };
  }

  @Get([
    'oauth-authorization-server',
    `oauth-authorization-server${ADMIN_AUTH_BASE_PATH}`,
    'openid-configuration',
    `openid-configuration${ADMIN_AUTH_BASE_PATH}`,
  ])
  @Header('Cache-Control', 'public, max-age=3600')
  authorizationServer() {
    this.requireConfig();
    return mcpProviderApi(this.auth).getOAuthServerConfig();
  }

  private requireConfig(): McpOAuthConfig {
    if (!this.config) {
      throw new ServiceUnavailableException('MCP OAuth is not configured');
    }
    return this.config;
  }
}
