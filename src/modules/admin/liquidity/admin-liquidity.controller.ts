import { Controller, Get, UseGuards } from '@nestjs/common';
import { SkipAudit } from '../../audit/audited.decorator';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { AdminLiquidityService } from './admin-liquidity.service';

@Controller('admin/liquidity')
@UseGuards(AdminSessionGuard)
@AdminFeature('dashboard')
export class AdminLiquidityController {
  constructor(private readonly liquidity: AdminLiquidityService) {}

  /** Polled by the dashboard widget: read-only, so left out of the audit log */
  @SkipAudit()
  @Get()
  overview() {
    return this.liquidity.overview();
  }
}
