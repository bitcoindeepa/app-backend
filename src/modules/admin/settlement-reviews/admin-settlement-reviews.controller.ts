import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminFeature } from '../auth/admin-permission.decorator';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import { CurrentAdmin } from '../auth/current-admin.decorator';
import type { AdminSession } from '../auth/admin-auth.config';
import { Audited, SkipAudit } from '../../audit/audited.decorator';
import { TransactionService } from '../../transaction/transaction.service';
import { AdminSettlementReviewsService } from './admin-settlement-reviews.service';
import { CancelPlanDto } from './dto/settlement-reviews.dto';

const actor = ({ user }: AdminSession) => `admin:${user.email || user.id}`;

/**
 * What waits for a human (the 3-hourly reminder's queues), and the fixes the
 * internal x-admin-key endpoints offer, behind the admin session and audited.
 */
@Controller('admin/settlement-reviews')
@UseGuards(AdminSessionGuard)
@AdminFeature('settlement_review')
export class AdminSettlementReviewsController {
  constructor(
    private readonly reviews: AdminSettlementReviewsService,
    private readonly transactions: TransactionService,
  ) {}

  @Get()
  list() {
    return this.reviews.list();
  }

  // The sidebar badge polls this every minute: not worth an audit entry each time
  @Get('pending-count')
  @SkipAudit()
  pendingCount() {
    return this.reviews.pendingCount();
  }

  /** Settle a stopped payment again (after checking PayHere and the bot) */
  @Post('payments/:paymentId/retry')
  @Audited({ action: 'UPDATE', entity: 'transaction', idFrom: 'paymentId' })
  @HttpCode(HttpStatus.OK)
  retry(
    @Param('paymentId') paymentId: string,
    @CurrentAdmin() admin: AdminSession,
  ) {
    return this.transactions.retryStoppedSettlement(paymentId, actor(admin));
  }

  /** Let settlement pay a held one-time buy */
  @Post('payments/:paymentId/release-hold')
  @Audited({ action: 'UPDATE', entity: 'transaction', idFrom: 'paymentId' })
  @HttpCode(HttpStatus.OK)
  releaseHold(
    @Param('paymentId') paymentId: string,
    @CurrentAdmin() admin: AdminSession,
  ) {
    return this.transactions.releaseHold(paymentId, actor(admin));
  }

  /** Close a held buy that was refunded in PayHere (it is never settled) */
  @Post('payments/:paymentId/mark-refunded')
  @Audited({ action: 'UPDATE', entity: 'transaction', idFrom: 'paymentId' })
  @HttpCode(HttpStatus.OK)
  markRefunded(
    @Param('paymentId') paymentId: string,
    @CurrentAdmin() admin: AdminSession,
  ) {
    return this.transactions.markHeldBuyRefunded(paymentId, actor(admin));
  }

  /** Stop PayHere billing a switched or duplicate plan */
  @Post('plans/:subscriptionId/cancel')
  @Audited({
    action: 'UPDATE',
    entity: 'subscription',
    idFrom: 'subscriptionId',
  })
  @HttpCode(HttpStatus.OK)
  cancelPlan(
    @Param('subscriptionId') subscriptionId: string,
    @Body() body: CancelPlanDto,
    @CurrentAdmin() admin: AdminSession,
  ) {
    return this.transactions.confirmPayHereCancel(
      subscriptionId,
      body.alreadyCancelled === true,
      actor(admin),
    );
  }
}
