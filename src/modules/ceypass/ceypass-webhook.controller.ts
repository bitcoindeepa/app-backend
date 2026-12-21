import {
  Controller,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { CeyPassApiService } from './ceypass-api.service';
import { CeyPassEventsService } from './ceypass-events.service';
import { CeyPassKycService } from './ceypass-kyc.service';

/**
 * CeyPass's webhook (register BASE_URL/ceypass/webhook on the app in CeyPass,
 * its secret as CEYPASS_WEBHOOK_SECRET). Events say what changed, never the
 * values: on `kyc.updated` we drop our short cache of their KYC (read live), on
 * `bank_account.updated` their bank accounts (handler registered by the bank
 * account module, CeyPassEventsService), on `consent.revoked`,
 * `user.deleted`, `user.suspended` and `user.restored` their account status
 * (CeyPassAccountService), on `user.updated` with `changed: "telegram"`
 * their Telegram wallet offers (TelegramOffersService). Other events, and events for a link that is no
 * member's, are acknowledged and ignored. A failed read answers 503 so
 * CeyPass retries.
 */
@Controller('ceypass')
export class CeyPassWebhookController {
  private readonly logger = new Logger(CeyPassWebhookController.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly kyc: CeyPassKycService,
    private readonly events: CeyPassEventsService,
  ) {}

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-ceypass-timestamp') timestamp: string | undefined,
    @Headers('x-ceypass-signature') signature: string | undefined,
  ): Promise<{ received: true }> {
    const event = this.api.verifyWebhook(req.rawBody, timestamp, signature);
    if (!event) {
      throw new HttpException('Invalid signature', HttpStatus.UNAUTHORIZED);
    }
    const handler =
      event.type === 'kyc.updated'
        ? async (userId: string, linkId: string) => {
            // Read live everywhere: only drop the short cache
            await this.kyc.forget(linkId);
            this.logger.log(`CeyPass KYC changed for ${userId}`);
          }
        : this.events.handlerFor(event.type);
    if (!handler) return { received: true };

    const userId = await this.kyc.memberFor(event.linkId);
    if (!userId) {
      this.logger.warn(
        `CeyPass ${event.type} for unknown link ${event.linkId}`,
      );
      return { received: true };
    }
    try {
      await handler(userId, event.linkId, event.data);
    } catch (error) {
      this.logger.error(
        `CeyPass ${event.type} sync failed for ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new HttpException(
        'CeyPass unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return { received: true };
  }
}
