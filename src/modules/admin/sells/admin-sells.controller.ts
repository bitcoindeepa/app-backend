import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { AdminSellsService } from './admin-sells.service';
import { ListSellsQueryDto } from './dto/list-sells.dto';

@Controller('admin/sells')
@UseGuards(AdminSessionGuard)
export class AdminSellsController {
  constructor(private readonly sells: AdminSellsService) {}

  @Get()
  list(@Query() query: ListSellsQueryDto) {
    return this.sells.list(query);
  }
}
