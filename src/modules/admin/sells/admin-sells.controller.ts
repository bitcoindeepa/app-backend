import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { AdminSellsService } from './admin-sells.service';
import { ListSellsQueryDto } from './dto/list-sells.dto';

@Controller('admin/sells')
@UseGuards(AdminSessionGuard)
// Sales are listed with the payments: same feature as /admin/transactions
@AdminFeature('transaction')
export class AdminSellsController {
  constructor(private readonly sells: AdminSellsService) {}

  @Get()
  list(@Query() query: ListSellsQueryDto) {
    return this.sells.list(query);
  }
}
