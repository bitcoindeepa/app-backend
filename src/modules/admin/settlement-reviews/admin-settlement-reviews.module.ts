import { Module } from '@nestjs/common';
import { KnexModule } from '../../knex/knex.module';
import { TransactionModule } from '../../transaction/transaction.module';
import { AdminSettlementReviewsController } from './admin-settlement-reviews.controller';
import { AdminSettlementReviewsService } from './admin-settlement-reviews.service';

@Module({
  imports: [KnexModule, TransactionModule],
  controllers: [AdminSettlementReviewsController],
  providers: [AdminSettlementReviewsService],
})
export class AdminSettlementReviewsModule {}
