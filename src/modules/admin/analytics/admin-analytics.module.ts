import { Module } from '@nestjs/common';
import { BitcoinPriceModule } from '../../bitcoin-price/bitcoin-price.module';
import { KnexModule } from '../../knex/knex.module';
import { AdminAnalyticsController } from './admin-analytics.controller';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AdminBuyersService } from './admin-buyers.service';
import { AdminPriceService } from './admin-price.service';

// AdminSessionGuard comes from the global AdminAuthModule
@Module({
  imports: [KnexModule, BitcoinPriceModule],
  controllers: [AdminAnalyticsController],
  providers: [AdminAnalyticsService, AdminBuyersService, AdminPriceService],
})
export class AdminAnalyticsModule {}
