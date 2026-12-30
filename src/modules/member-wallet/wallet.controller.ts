import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { createHash } from 'crypto';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from '../auth/conditional-auth.guard';
import { SessionRequiredGuard } from '../auth/session-required.guard';
import { CurrentUser } from '../auth/user.decorator';
import { P2pService } from '../p2p/p2p.service';
import { reply } from '../p2p/p2p.controller';
import { WalletMoveDto } from '../p2p/dto/p2p.dto';
import { P2pEnabledGuard } from '../../common/p2p-enabled';
import {
  PasskeyApprovalGuard,
  RequirePasskeyApproval,
} from '../passkey/passkey-approval.guard';
import { isAppAccountId } from '../user/member-id';
import { errorMessage } from '../../common/error-message';
import { MemberWalletService } from './member-wallet.service';
import {
  requestWallet,
  walletNotFound,
  walletRequired,
  walletLabel,
  webOnly,
  type WalletView,
} from './member-wallet';
import { WalletGuard } from './wallet.guard';

type RequestUser = RequestWithUser['user'];

interface WalletList {
  /**
   * selected: the wallet this request works with (its X-Wallet-Id, else the
   * default); primary: the one records from before wallets (null wallet_id)
   * belong to
   */
  wallets: (WalletView & { selected: boolean; primary: boolean })[];
  /** null: none yet (the app shows "Set up your wallet") */
  selected_wallet_id: string | null;
}

/** How far freeWebAccountId looks (each step is one join that took one) */
const WEB_ACCOUNT_ID_ATTEMPTS = 10;

/**
 * The account ID of a member's web wallet: their own `user.id` for a member
 * who joined on the web (a v4 account ID, as before), else one worked out
 * from their `user.id` (version 4 bits, never 5: those are Telegram
 * wallets'), so asking twice, even at once, names the same wallet.
 * `attempt` > 0 gives the next one in a fixed sequence, for when an earlier
 * one is another member's (their web wallet went with them in a join).
 */
export function webAccountIdFor(memberId: string, attempt = 0): string {
  if (attempt === 0 && isAppAccountId(memberId)) return memberId;
  const seed =
    attempt === 0
      ? `web-wallet:${memberId}`
      : `web-wallet:${memberId}:${attempt}`;
  const b = createHash('sha256').update(seed).digest();
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC variant
  const hex = b.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A member's wallets (member-wallet.ts): one per Telegram account, and an
 * optional web wallet. The app keeps the picked wallet and names it in
 * X-Wallet-Id (WalletGuard): any of them on the web, per tab; in the Mini App
 * the Telegram account it was opened from (the default) or the web wallet.
 * Wallets are never merged; sats go between them with POST /wallets/move.
 */
@Controller('wallets')
@UseGuards(ConditionalAuthGuard)
export class WalletController {
  private readonly logger = new Logger(WalletController.name);

  constructor(
    private readonly wallets: MemberWalletService,
    private readonly p2p: P2pService,
  ) {}

  @Get()
  @UseGuards(WalletGuard)
  list(@CurrentUser() user: RequestUser): Promise<WalletList> {
    return this.listFor(user, requestWallet(user)?.id ?? null);
  }

  /**
   * Sats from the request's wallet (X-Wallet-Id) to another of the member's
   * own. Like a send: 200 when final, 202 while it's still going, and on the
   * web a passkey approval naming both wallets. The target is one this
   * session may use: never another member's, and in the Mini App never
   * another Telegram account's (404 wallet_not_found). In the Mini App the
   * web wallet can be the target, never the source (400 web_only).
   */
  @Post('move')
  @UseGuards(
    P2pEnabledGuard,
    SessionRequiredGuard,
    WalletGuard,
    PasskeyApprovalGuard,
  )
  @RequirePasskeyApproval('wallet_move')
  async move(
    @CurrentUser() user: RequestUser,
    @Body() dto: WalletMoveDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const from = requestWallet(user);
    if (!from) throw walletRequired();
    const to = await this.wallets.forRequest(user, dto.to_wallet_id, 'receive');
    if (!to) throw walletNotFound();
    if (to.id === from.id) {
      throw new BadRequestException({
        code: 'same_wallet',
        message: 'Pick two different wallets.',
      });
    }
    const result = await this.p2p.move(user.id, from, to, dto);
    this.logger.log(
      `Move of ${dto.amount} sats for ${user.id}: ${from.id} -> ${to.id} (HTTP ${result.status})`,
    );
    return reply(res, result);
  }

  /**
   * "Use a web wallet", on the web or in the Mini App. Creates the member's web wallet (the bot's
   * app wallet, then our row) and answers the list with it selected; the
   * app then names it in X-Wallet-Id. Safe to repeat: the same wallet comes
   * back.
   */
  @Post('web')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionRequiredGuard)
  async createWeb(@CurrentUser() user: RequestUser): Promise<WalletList> {
    if (!user.sessionId) throw webOnly();
    if (!(await this.wallets.mayUseWebWallet(user))) {
      throw new BadRequestException({
        code: 'web_only',
        message: 'Use your web wallet on the web, or from your main Telegram.',
      });
    }
    const existing = await this.wallets.webWalletOf(user.id);
    const accountId =
      existing?.app_account_id ?? (await this.freeWebAccountId(user.id));
    try {
      // 201 new, 200 when the bot has it already (repairs a missing one)
      await this.p2p.createAppWallet(accountId);
    } catch (error) {
      this.logger.warn(
        `Web wallet for ${user.id} not created: ${errorMessage(error)}`,
      );
      throw new ServiceUnavailableException({
        code: 'wallet_unavailable',
        message: "Your wallet isn't ready yet. Try again in a minute.",
      });
    }
    const wallet = existing ?? (await this.wallets.addWeb(user.id, accountId));
    if (!wallet) {
      // The account ID is someone else's row: never theirs to use
      this.logger.error(`Web wallet ${accountId} is not ${user.id}'s`);
      throw new ServiceUnavailableException({
        code: 'wallet_unavailable',
        message: "Your wallet isn't ready yet. Try again in a minute.",
      });
    }
    if (!existing) this.logger.log(`Web wallet ${accountId} for ${user.id}`);
    return this.listFor(user, wallet.id);
  }

  /**
   * The first account ID in the member's sequence no other member's wallet
   * row holds (a web wallet they had before a join stays with the member it
   * went to). Chosen before the bot is asked, so it never names someone
   * else's wallet; the same answer each time, so a repeat or a second tab
   * names the same wallet.
   */
  private async freeWebAccountId(memberId: string): Promise<string> {
    for (let attempt = 0; attempt < WEB_ACCOUNT_ID_ATTEMPTS; attempt++) {
      const accountId = webAccountIdFor(memberId, attempt);
      if (!(await this.wallets.appAccountIdTaken(accountId, memberId))) {
        return accountId;
      }
    }
    this.logger.error(`No free web wallet account ID for ${memberId}`);
    throw new ServiceUnavailableException({
      code: 'wallet_unavailable',
      message: "Your wallet isn't ready yet. Try again in a minute.",
    });
  }

  private async listFor(
    user: RequestUser,
    selectedId: string | null,
  ): Promise<WalletList> {
    // First: both make the Telegram wallet's row of a member from before
    // member_wallet, which the list below must have
    const primaryId = await this.wallets.primaryWalletIdFor(user.id);
    // The Mini App: this Telegram account's wallet and the web wallet
    const own =
      user.sessionKind === 'miniapp'
        ? (await this.wallets.forRequest(user))?.id
        : undefined;
    const web = await this.wallets.mayUseWebWallet(user);
    const all = await this.wallets.walletsOf(user.id);
    const rows =
      user.sessionKind === 'miniapp'
        ? all.filter((w) => (web && w.kind === 'web') || w.id === own)
        : all;
    return {
      wallets: rows.map((w) => ({
        id: w.id,
        kind: w.kind,
        label: walletLabel(w),
        selected: w.id === selectedId,
        primary: w.id === primaryId,
      })),
      selected_wallet_id: selectedId,
    };
  }
}
