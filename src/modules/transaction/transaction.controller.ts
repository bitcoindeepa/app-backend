import {
  Controller,
  Post,
  Res,
  HttpStatus,
  HttpException,
  Get,
  UseGuards,
  Body,
  NotFoundException,
  Query,
  Param,
  Logger,
  HttpCode,
  Headers,
  UnauthorizedException,
} from '@nestjs/common';
import { Response } from 'express';
import { TransactionService, isNoPaymentId } from './transaction.service';
import { PayHereNotificationDto } from './dto/payhere-notification.dto';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from '../auth/conditional-auth.guard';
import { AdminKeyGuard } from '../auth/admin-key.guard';
import { CurrentUser } from '../auth/user.decorator';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { BitcoinDeepaService } from '../bitcoindeepa/bitcoindeepa.service';
import { errorMessage } from '../../common/error-message';
import { AllowWithoutCeyPass } from '../auth/ceypass-required';
import { WalletGuard } from '../member-wallet/wallet.guard';
import { requestWallet } from '../member-wallet/member-wallet';

/** Parse a positive integer query param, clamped to [min, max]. */
function parseIntParam(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = value === undefined ? NaN : parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

@Controller('transaction')
export class TransactionController {
  private readonly logger = new Logger(TransactionController.name);

  constructor(
    private readonly transactionService: TransactionService,
    private readonly telegramLoggerService: TelegramLoggerService,
    private readonly bitcoinDeepaService: BitcoinDeepaService,
  ) {}

  @Post('payhere-webhook')
  async handlePayHereWebhook(
    @Body() body: PayHereNotificationDto,
    @Res() res: Response,
  ) {
    this.logger.log(
      `PayHere webhook received: order_id=${body.order_id}, status=${body.status_code}, amount=${body.payhere_amount} ${body.payhere_currency}`,
    );

    // Reject forged requests before touching Telegram or the DB
    if (!this.transactionService.isValidPayHereSignature(body)) {
      this.logger.warn(
        `PayHere webhook rejected (bad signature) for order_id ${body.order_id}`,
      );
      return res.status(HttpStatus.UNAUTHORIZED).send();
    }

    // payment_id isn't signed: PayHere must know the payment before anything
    // is logged or stored (a signed notification can be replayed with an
    // invented payment_id)
    let check: Awaited<ReturnType<TransactionService['checkWithPayHere']>>;
    try {
      check = await this.transactionService.checkWithPayHere(body);
    } catch (error) {
      this.logger.error(
        `PayHere check failed for payment_id ${body.payment_id}: ${errorMessage(error)}`,
      );
      return res.status(HttpStatus.INTERNAL_SERVER_ERROR).send();
    }
    if (check.action === 'ignore') {
      this.logger.warn(
        `PayHere webhook ignored for order_id ${body.order_id}: ${check.reason}`,
      );
      return res.status(HttpStatus.OK).send('OK');
    }
    if (check.action === 'reject' || check.action === 'throttled') {
      this.logger.warn(
        `PayHere webhook ${check.action} for order_id ${body.order_id}, payment_id ${body.payment_id}: ${check.reason}`,
      );
      const what = `payment_id ${body.payment_id}, order_id ${body.order_id}, subscription_id ${body.subscription_id || '-'}, ${body.payhere_amount} ${body.payhere_currency}`;
      await this.transactionService.alertRefusedNotification(
        body.order_id,
        check.action === 'reject'
          ? `Refused a correctly signed SUCCESS notification (${what}): ${check.reason}. Nothing was recorded. A replayed notification, or a payment PayHere reversed - check the PayHere dashboard.`
          : `Refused a correctly signed notification without asking PayHere (${what}): ${check.reason}. Most likely one signed notification replayed with invented payment_ids. Nothing was recorded; check the PayHere dashboard if a real payment for this order is missing.`,
      );
      return res
        .status(
          check.action === 'reject'
            ? HttpStatus.BAD_REQUEST
            : HttpStatus.TOO_MANY_REQUESTS,
        )
        .send();
    }

    try {
      // Owner from our records - custom_1 is payer-editable
      const owner = await this.transactionService.getNotificationOwner(
        body.order_id,
        body.subscription_id,
      );
      const status = this.transactionService.getPayHereStatusMapped(
        body.status_code,
      );
      const logMessage = isNoPaymentId(body.payment_id)
        ? await this.telegramLoggerService.logChargeWithoutPayment(
            {
              subscriptionId: body.subscription_id || undefined,
              orderId: body.order_id,
            },
            body.payhere_amount,
            owner ?? 'unknown',
            status,
          )
        : await this.telegramLoggerService.logNewTransaction(
            // Optional in the DTO: one without it is refused (400) below
            body.payment_id ?? '-',
            body.payhere_amount,
            owner ?? 'unknown',
            status,
            !body.subscription_id,
          );

      await this.transactionService.handlePayHereNotification(body);

      await this.telegramLoggerService.setMessageReaction(logMessage);
      return res.status(HttpStatus.OK).send('OK');
    } catch (error) {
      this.logger.error(
        `PayHere webhook processing failed for order_id ${body.order_id}: ${errorMessage(error)}`,
      );
      const status =
        error instanceof HttpException
          ? error.getStatus()
          : HttpStatus.INTERNAL_SERVER_ERROR;
      return res.status(status).send();
    }
  }

  /**
   * Called by the BitcoinDeepa bot (empty body) when the DCA wallet receives
   * sats: payments that failed for low wallet balance are retried now. The
   * X-Callback-Secret header must match BITCOINDEEPA_CALLBACK_SECRET (the
   * bot's dca.callback_secret), which production can't boot without (env
   * validation). Harmless to repeat (see resetLowBalanceRetries); never moves
   * funds.
   */
  @Post('reset-retry-counts')
  @HttpCode(HttpStatus.OK)
  async resetLowBalanceRetries(
    @Headers('x-callback-secret') secret: string | undefined,
  ) {
    if (!TransactionService.isBotCallbackAuthorized(secret)) {
      throw new UnauthorizedException();
    }
    return this.transactionService.resetLowBalanceRetries();
  }

  @Post('reset-retry-count/:paymentId')
  @UseGuards(AdminKeyGuard)
  async resetRetryCount(@Param('paymentId') paymentId: string) {
    return this.transactionService.resetRetryCount(paymentId);
  }

  /** Let settlement pay a held one-time buy, after a human checked it. */
  @Post('release-hold/:paymentId')
  @UseGuards(AdminKeyGuard)
  async releaseHold(@Param('paymentId') paymentId: string) {
    return this.transactionService.releaseHold(paymentId);
  }

  /**
   * A switched or duplicate plan whose automatic PayHere cancel failed (it's
   * in the review reminder): cancel it at PayHere again, or with
   * ?already_cancelled=true record that someone cancelled it in the portal.
   */
  @Post('payhere-cancel/:subId')
  @UseGuards(AdminKeyGuard)
  async confirmPayHereCancel(
    @Param('subId') subId: string,
    @Query('already_cancelled') alreadyCancelled?: string,
  ) {
    return this.transactionService.confirmPayHereCancel(
      subId,
      alreadyCancelled === 'true',
    );
  }

  @Get('list')
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  @AllowWithoutCeyPass()
  async getUserTransactions(
    @CurrentUser() user: RequestWithUser['user'],
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('include_pending') includePending?: string,
  ) {
    const pageNum = parseIntParam(page, 1, 1, 10_000);
    const limitNum = parseIntParam(limit, 10, 1, 100);

    // Read-only: not logged to the ops group (page loads drown real actions).
    // The request's wallet only, like the balance (dca-summary)
    return this.transactionService.getTransactionsByUserIdPaginated(
      user.id,
      pageNum,
      limitNum,
      includePending === 'true',
      requestWallet(user),
    );
  }

  @Get('latest')
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  @AllowWithoutCeyPass()
  async getLatestTransaction(@CurrentUser() user: RequestWithUser['user']) {
    // The plan of the request's wallet (404 when it pays into another one)
    const transaction =
      await this.transactionService.getLatestTransactionForUser(
        user.id,
        requestWallet(user),
      );

    if (!transaction) {
      throw new NotFoundException('No transactions found');
    }
    return transaction;
  }

  @Get('bot-history')
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  @AllowWithoutCeyPass()
  async getBotTransactionHistory(
    @CurrentUser() user: RequestWithUser['user'],
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const limitNum = parseIntParam(limit, 100, 1, 250);
    const offsetNum = parseIntParam(offset, 0, 0, Number.MAX_SAFE_INTEGER);

    // The request's wallet; none yet (a web member who hasn't set one up)
    // has no history
    const wallet = requestWallet(user);
    if (wallet === null) {
      return {
        success: true,
        count: 0,
        limit: limitNum,
        offset: offsetNum,
        transactions: [],
      };
    }
    const history = await this.bitcoinDeepaService.getUserTransactions(
      wallet?.botUserId ?? user.id,
      limitNum,
      offsetNum,
    );
    if (!history.success || !Array.isArray(history.transactions)) {
      return history;
    }
    return {
      ...history,
      transactions: await this.transactionService.markCounterparties(
        await this.transactionService.markSalePayments(
          user.id,
          await this.transactionService.markPurchaseSettlements(
            user.id,
            history.transactions,
          ),
        ),
        user.id,
      ),
    };
  }

  @Get('dca-summary')
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  @AllowWithoutCeyPass()
  async getDCASummary(@CurrentUser() user: RequestWithUser['user']) {
    // The request's wallet only (null: none yet, no balance to read)
    return this.transactionService.getDCASummaryForUser(
      user.id,
      requestWallet(user),
    );
  }
}
