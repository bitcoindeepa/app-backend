import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AdminBuyersService } from './admin-buyers.service';
import {
  BuyersVsPriceQueryDto,
  DailyAnalyticsQueryDto,
} from './dto/analytics-query.dto';

@Controller('admin/analytics')
@UseGuards(AdminSessionGuard)
export class AdminAnalyticsController {
  constructor(
    private readonly analytics: AdminAnalyticsService,
    private readonly buyers: AdminBuyersService,
  ) {}

  @Get('summary')
  summary() {
    return this.analytics.summary();
  }

  @Get('daily')
  daily(@Query() { days }: DailyAnalyticsQueryDto) {
    return this.analytics.daily(days);
  }

  @Get('buyers-vs-price')
  buyersVsPrice(@Query() { period, oneTimeOnly }: BuyersVsPriceQueryDto) {
    return this.buyers.buyersVsPrice(period, oneTimeOnly);
  }
}
