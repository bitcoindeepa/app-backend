import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AdminBuyersService } from './admin-buyers.service';
import { AdminPriceService } from './admin-price.service';
import {
  BuyersVsPriceQueryDto,
  DailyAnalyticsQueryDto,
} from './dto/analytics-query.dto';

@Controller('admin/analytics')
@UseGuards(AdminSessionGuard)
@AdminFeature('dashboard')
export class AdminAnalyticsController {
  constructor(
    private readonly analytics: AdminAnalyticsService,
    private readonly buyers: AdminBuyersService,
    private readonly prices: AdminPriceService,
  ) {}

  @Get('summary')
  summary() {
    return this.analytics.summary();
  }

  @Get('daily')
  async daily(@Query() { days }: DailyAnalyticsQueryDto) {
    return this.analytics.daily(await this.analytics.rangeDays(days));
  }

  /** KYC funnel, active plans and sell orders by status */
  @Get('breakdowns')
  async breakdowns(@Query() { days }: DailyAnalyticsQueryDto) {
    return this.analytics.breakdowns(await this.analytics.rangeDays(days));
  }

  /** Live BTC/LKR and the buy and sell fees */
  @Get('price')
  price() {
    return this.prices.price();
  }

  @Get('buyers-vs-price')
  buyersVsPrice(@Query() { period, oneTimeOnly }: BuyersVsPriceQueryDto) {
    return this.buyers.buyersVsPrice(period, oneTimeOnly);
  }
}
