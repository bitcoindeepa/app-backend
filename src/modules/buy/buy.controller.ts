import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from '../auth/conditional-auth.guard';
import { requireWallet } from '../member-wallet/member-wallet';
import { PaysIntoWallet, WalletGuard } from '../member-wallet/wallet.guard';
import { KycVerifiedGuard } from '../auth/kyc-verified.guard';
import { CurrentUser } from '../auth/user.decorator';
import type { JwtPayload } from '../auth/auth.service';
import {
  TelegramLoggerService,
  lkr,
} from '../telegram-logger/telegram-logger.service';
import { BuyService } from './buy.service';
import { BuyLinkDto } from './dto/buy.dto';
import { AllowWithoutCeyPass } from '../auth/ceypass-required';

/** One-time BTC buys: a single PayHere checkout for a custom LKR amount. */
@Controller('buy')
export class BuyController {
  constructor(
    private readonly buyService: BuyService,
    private readonly telegramLoggerService: TelegramLoggerService,
  ) {}

  @Get('price')
  @UseGuards(ConditionalAuthGuard)
  getPrice() {
    return this.buyService.getPrice();
  }

  @Post('payhere-link')
  @UseGuards(ConditionalAuthGuard, WalletGuard, KycVerifiedGuard)
  @PaysIntoWallet()
  createPayHereLink(
    @CurrentUser() user: RequestWithUser['user'],
    @Body() body: BuyLinkDto,
  ) {
    // Paid into the request's wallet (409 wallet_required without one)
    const walletId = requireWallet(user)?.id;
    return this.telegramLoggerService.trackAction(
      `🛒 One-time buy link: ${lkr(body.amount_lkr)}`,
      user,
      () =>
        this.buyService.createPayHereLink(user.id, body.amount_lkr, walletId),
    );
  }

  @Get('orders/:orderId')
  @UseGuards(ConditionalAuthGuard)
  @AllowWithoutCeyPass()
  getOrder(
    @CurrentUser() user: JwtPayload,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
  ) {
    return this.buyService.getOrder(user.id, orderId);
  }
}
