import { Module } from '@nestjs/common';
import { TransactionController } from './transaction.controller';
import { TransactionService } from './transaction.service';
import { BitcoinPriceModule } from '../bitcoin-price/bitcoin-price.module';
import { AuthModule } from '../auth/auth.module';
import { KnexModule } from '../knex/knex.module';
import { RedisModule } from '../redis/redis.module';
import { TelegramLoggerModule } from '../telegram-logger/telegram-logger.module';
import { BitcoinDeepaModule } from '../bitcoindeepa/bitcoindeepa.module';
import { PayHereModule } from '../payhere/payhere.module';

@Module({
  imports: [
    BitcoinPriceModule,
    AuthModule,
    KnexModule,
    RedisModule,
    TelegramLoggerModule,
    BitcoinDeepaModule,
    PayHereModule,
  ],
  controllers: [TransactionController],
  providers: [TransactionService],
  exports: [TransactionService],
})
export class TransactionModule {}
