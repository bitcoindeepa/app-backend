import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { AdminAuditLogService } from './admin-audit-log.service';
import { ListAuditLogQueryDto } from './dto/list-audit-log.dto';

/** The audit trail (audit_log): who did what in the dashboard and the DB MCP. */
@Controller('admin/audit-log')
@UseGuards(AdminSessionGuard)
@AdminFeature('log')
export class AdminAuditLogController {
  constructor(private readonly auditLog: AdminAuditLogService) {}

  @Get()
  list(@Query() query: ListAuditLogQueryDto) {
    return this.auditLog.list(query);
  }
}
