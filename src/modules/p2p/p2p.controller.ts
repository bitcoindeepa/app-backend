import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ConditionalAuthGuard } from '../auth/conditional-auth.guard';
import { SessionRequiredGuard } from '../auth/session-required.guard';
import {
  PasskeyApprovalGuard,
  RequirePasskeyApproval,
} from '../passkey/passkey-approval.guard';
import { CurrentUser } from '../auth/user.decorator';
import type { RequestWithUser } from '../auth/conditional-auth.guard';
import { requestBotUser } from '../member-wallet/member-wallet';
import {
  PaysIntoWallet,
  ReadsWallet,
  WalletGuard,
} from '../member-wallet/wallet.guard';
import { P2pEnabledGuard } from '../../common/p2p-enabled';
import {
  P2pInvoiceCreateDto,
  P2pInvoiceDecodeDto,
  P2pInvoicePayDto,
  P2pResolveDto,
  P2pSendDto,
} from './dto/p2p.dto';
import { P2pService, type P2pResult } from './p2p.service';
import { TransferIdPipe } from './transfer-id.pipe';
import { PaymentHashPipe } from './payment-hash.pipe';
import { AllowWithoutCeyPass } from '../auth/ceypass-required';

type RequestUser = RequestWithUser['user'];

/**
 * Send sats from the user's own bot wallet: the request's (the Mini App's
 * Telegram account, or the web tab's X-Wallet-Id; 409 wallet_required
 * without one) to another bot user (relayed to
 * the bot's /api/v1/p2p). Our session names the user; no Telegram credential
 * is needed after login. 403 relogin_required means the bot has no wallet for
 * the user, or this is a legacy JWT (log in again), then retry with the same
 * idempotency_key. 401 is only ever our own session.
 */
@Controller('p2p')
@UseGuards(P2pEnabledGuard, ConditionalAuthGuard, SessionRequiredGuard)
export class P2pController {
  constructor(private readonly p2p: P2pService) {}

  @Get('me')
  @UseGuards(WalletGuard)
  @AllowWithoutCeyPass()
  async me(
    @CurrentUser() user: RequestUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.p2p.me(requestBotUser(user)));
  }

  @Post('resolve')
  @HttpCode(HttpStatus.OK)
  async resolve(
    @CurrentUser() user: RequestUser,
    @Body() dto: P2pResolveDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.p2p.resolveRecipient(user.id, dto));
  }

  /** 200 when final (completed/failed), 202 while it's still going */
  /**
   * Web: each send needs a passkey approval for it (PasskeyApprovalGuard),
   * approved for the wallet it leaves from (the tab's X-Wallet-Id)
   */
  @Post('send')
  @UseGuards(WalletGuard, PasskeyApprovalGuard)
  @RequirePasskeyApproval('p2p_send')
  async send(
    @CurrentUser() user: RequestUser,
    @Body() dto: P2pSendDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.p2p.send(user.id, dto, requestBotUser(user)));
  }

  /** What an invoice asks for, for the review screen (nothing is paid) */
  @Post('invoice/decode')
  @UseGuards(WalletGuard)
  // Pays nothing (the bot reads it too): the Mini App may decode for the
  // web wallet; paying from it is still refused
  @ReadsWallet()
  async decodeInvoice(
    @CurrentUser() user: RequestUser,
    @Body() dto: P2pInvoiceDecodeDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.p2p.decodeInvoice(requestBotUser(user), dto));
  }

  /**
   * Pay a bolt11 invoice from the request's wallet. 200 when final
   * (completed/failed), 202 while it's still going (poll the transfer).
   * Web: each payment needs a passkey approval for that invoice and wallet.
   */
  @Post('invoice/pay')
  @UseGuards(WalletGuard, PasskeyApprovalGuard)
  @RequirePasskeyApproval('p2p_invoice')
  async payInvoice(
    @CurrentUser() user: RequestUser,
    @Body() dto: P2pInvoicePayDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(
      res,
      await this.p2p.payInvoice(user.id, dto, requestBotUser(user)),
    );
  }

  /**
   * An invoice that pays into the request's wallet (receiving). Nothing
   * leaves the wallet, so no passkey approval; in the Mini App it may name
   * the member's web wallet, like a card buy.
   */
  @Post('invoice/create')
  @HttpCode(HttpStatus.OK)
  @UseGuards(WalletGuard)
  @PaysIntoWallet()
  async createInvoice(
    @CurrentUser() user: RequestUser,
    @Body() dto: P2pInvoiceCreateDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(
      res,
      await this.p2p.createReceiveInvoice(requestBotUser(user), dto),
    );
  }

  /** pending | paid | expired for one of the request wallet's invoices */
  @Get('invoice/:paymentHash')
  @UseGuards(WalletGuard)
  async invoiceStatus(
    @CurrentUser() user: RequestUser,
    @Param('paymentHash', PaymentHashPipe) paymentHash: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(
      res,
      await this.p2p.receiveStatus(user.id, requestBotUser(user), paymentHash),
    );
  }

  @Get('transfers/:id')
  @UseGuards(WalletGuard)
  async transfer(
    @CurrentUser() user: RequestUser,
    @Param('id', TransferIdPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.p2p.transfer(requestBotUser(user), id));
  }
}

/** Keep the bot's status code (200 vs 202 matters to the app) */
export function reply(
  res: Response,
  result: P2pResult,
): Record<string, unknown> {
  res.status(result.status);
  return result.body;
}
