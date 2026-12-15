import { Module } from '@nestjs/common';
import { BitcoinDeepaModule } from '../bitcoindeepa/bitcoindeepa.module';
import { AuthRateLimiter } from '../auth/auth-rate-limiter';
import { StatsController } from './stats.controller';
import { StatsService } from './stats.service';

@Module({
  imports: [BitcoinDeepaModule],
  controllers: [StatsController],
  providers: [StatsService, AuthRateLimiter],
})
export class StatsModule {}
