import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from './conditional-auth.guard';
import { SessionRequiredGuard } from './session-required.guard';
import { CurrentUser } from './user.decorator';
import { webOnly } from '../member-wallet/member-wallet';
import {
  TelegramOffersService,
  type TelegramOffer,
} from './telegram-offers.service';

type RequestUser = RequestWithUser['user'];

const TELEGRAM_ID = /^[1-9][0-9]{0,15}$/;

/**
 * Web only: "We found @name in your CeyPass. Add it as a wallet?"
 * (TelegramOffersService). The Mini App always works with the Telegram
 * account it was opened from.
 */
@Controller('wallets/telegram-offers')
@UseGuards(ConditionalAuthGuard, SessionRequiredGuard)
export class TelegramOffersController {
  constructor(private readonly offers: TelegramOffersService) {}

  @Get()
  async list(
    @CurrentUser() user: RequestUser,
  ): Promise<{ offers: TelegramOffer[] }> {
    if (user.sessionKind !== 'web') throw webOnly();
    return { offers: await this.offers.offersFor(user.id) };
  }

  @Post(':telegramId/add')
  @HttpCode(HttpStatus.OK)
  async add(
    @CurrentUser() user: RequestUser,
    @Param('telegramId') telegramId: string,
  ): Promise<{ added: true }> {
    if (user.sessionKind !== 'web') throw webOnly();
    if (!TELEGRAM_ID.test(telegramId)) {
      throw new BadRequestException({
        code: 'invalid_telegram_id',
        message: 'Not a Telegram account ID.',
      });
    }
    await this.offers.add(user.id, telegramId);
    return { added: true };
  }
}
