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
import { CeyPassKycService } from './ceypass-kyc.service';

/**
 * CeyPass's webhook (register BASE_URL/ceypass/webhook on the app in CeyPass,
 * its secret as CEYPASS_WEBHOOK_SECRET). Events say what changed, never the
 * values: on `kyc.updated` we read the member's KYC from CeyPass again.
 * Other events are acknowledged and ignored. A failed read answers 503 so
 * CeyPass retries.
 */
@Controller('ceypass')
export class CeyPassWebhookController {
  private readonly logger = new Logger(CeyPassWebhookController.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly kyc: CeyPassKycService,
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
    if (event.type !== 'kyc.updated') return { received: true };

    const userId = await this.kyc.memberFor(event.linkId);
    if (!userId) {
      this.logger.warn(`CeyPass kyc.updated for unknown link ${event.linkId}`);
      return { received: true };
    }
    try {
      const kyc = await this.kyc.sync(userId, event.linkId);
      this.logger.log(`CeyPass KYC for ${userId} is now ${kyc.status}`);
    } catch (error) {
      this.logger.error(
        `CeyPass KYC sync failed for ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new HttpException(
        'CeyPass unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return { received: true };
  }
}
