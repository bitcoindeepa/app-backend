import { Module } from '@nestjs/common';
import { BitcoinDeepaModule } from '../../bitcoindeepa/bitcoindeepa.module';
import { BitcoinPriceModule } from '../../bitcoin-price/bitcoin-price.module';
import { KnexModule } from '../../knex/knex.module';
import { AdminLiquidityController } from './admin-liquidity.controller';
import { AdminLiquidityService } from './admin-liquidity.service';

// AdminSessionGuard comes from the global AdminAuthModule
@Module({
  imports: [KnexModule, BitcoinDeepaModule, BitcoinPriceModule],
  controllers: [AdminLiquidityController],
  providers: [AdminLiquidityService],
})
export class AdminLiquidityModule {}
