import { createHash } from 'crypto';
import { Global, Inject, Module, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Knex } from 'knex';
import { Pool } from 'pg';
import config from '../../../../knexfile';
import {
  type AdminAuth,
  type AdminAuthOptions,
  createAdminAuth,
  createAdminAuthHandler,
} from './admin-auth.config';
import {
  ADMIN_AUTH,
  ADMIN_AUTH_HANDLER,
  adminDashboardUrl,
} from './admin-auth.constants';
import { AdminController } from './admin.controller';
import { AdminSessionGuard } from './admin-session.guard';
import { readMcpOAuthConfig } from '../../mcp/mcp-config.util';
import { AuditService } from '../../audit/audit.service';
import { EmailService } from '../../email/email.service';
import { adminPasswordResetEmail } from '../../email/admin-emails';

const ADMIN_AUTH_POOL = Symbol('ADMIN_AUTH_POOL');

/** Small dedicated pg pool for Better Auth, using the same DB settings as Knex. */
export function createAdminAuthPool(): Pool {
  const env = process.env.NODE_ENV || 'development';
  const knexConfig =
    (config as Record<string, Knex.Config>)[env] ?? config.development;
  const connection = knexConfig.connection;
  return new Pool({
    ...(typeof connection === 'string'
      ? { connectionString: connection }
      : (connection as object)),
    max: 5,
  });
}

/** Options for createAdminAuth from the environment (also used by scripts). */
export function adminAuthOptions(
  pool: Pool,
  configService: Pick<ConfigService, 'get'>,
): AdminAuthOptions {
  // MCP on: admin sign-in is also the OAuth server for /mcp (see src/modules/mcp)
  const mcp = readMcpOAuthConfig();
  return {
    pool,
    secret: configService.get<string>('BETTER_AUTH_SECRET'),
    baseURL:
      configService.get<string>('BETTER_AUTH_URL') ||
      configService.get<string>('BASE_URL') ||
      `http://localhost:${configService.get<string>('PORT') ?? 3000}`,
    production: configService.get<string>('NODE_ENV') === 'production',
    sameSite: configService.get<string>('ADMIN_COOKIE_SAME_SITE'),
    mcp: mcp
      ? {
          resource: mcp.resourceUrl,
          loginPage: mcp.loginPage,
          consentPage: mcp.consentPage,
          clientMetadataOrigins: [...mcp.clientMetadataOrigins],
        }
      : undefined,
  };
}

@Global()
@Module({
  controllers: [AdminController],
  providers: [
    { provide: ADMIN_AUTH_POOL, useFactory: createAdminAuthPool },
    {
      provide: ADMIN_AUTH,
      inject: [ConfigService, ADMIN_AUTH_POOL, AuditService, EmailService],
      useFactory: (
        configService: ConfigService,
        pool: Pool,
        audit: AuditService,
        email: EmailService,
      ) =>
        createAdminAuth({
          ...adminAuthOptions(pool, configService),
          onAudit: (entry) => audit.log(entry),
          sendPasswordReset: async ({ user, token }) => {
            const url = adminDashboardUrl(
              `/reset-password?token=${encodeURIComponent(token)}`,
            );
            if (!url) {
              throw new Error('ADMIN_APP_URL is not set: no reset link');
            }
            await email.send({
              ...adminPasswordResetEmail({
                to: user.email,
                name: user.name,
                url,
              }),
              // A hash: Resend keeps the key, and the token is a live credential
              idempotencyKey: `admin-reset/${createHash('sha256').update(token).digest('hex')}`,
            });
          },
        }),
    },
    {
      provide: ADMIN_AUTH_HANDLER,
      inject: [ADMIN_AUTH],
      useFactory: (auth: AdminAuth) => createAdminAuthHandler(auth),
    },
    AdminSessionGuard,
  ],
  exports: [ADMIN_AUTH, ADMIN_AUTH_HANDLER, AdminSessionGuard],
})
export class AdminAuthModule implements OnModuleDestroy {
  constructor(@Inject(ADMIN_AUTH_POOL) private readonly pool: Pool) {}

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
