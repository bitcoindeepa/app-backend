import { Module } from '@nestjs/common';
import { KnexModule } from '../../knex/knex.module';
import { AdminAuditLogController } from './admin-audit-log.controller';
import { AdminAuditLogService } from './admin-audit-log.service';

@Module({
  imports: [KnexModule],
  controllers: [AdminAuditLogController],
  providers: [AdminAuditLogService],
})
export class AdminAuditLogModule {}
