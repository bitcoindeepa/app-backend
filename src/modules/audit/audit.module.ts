import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import { AuditService } from './audit.service';

/**
 * The audit trail (`audit_log`). Global, so admin auth and the DB MCP can
 * write to it; AdminAuditInterceptor records every admin dashboard request.
 */
@Global()
@Module({
  providers: [
    AuditService,
    { provide: APP_INTERCEPTOR, useClass: AdminAuditInterceptor },
  ],
  exports: [AuditService],
})
export class AuditModule {}
