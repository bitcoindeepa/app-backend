import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { IsUUID } from 'class-validator';
import { createHash } from 'crypto';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from '../auth/conditional-auth.guard';
import { SessionRequiredGuard } from '../auth/session-required.guard';
import { SessionService } from '../auth/session.service';
import { CurrentUser } from '../auth/user.decorator';
import { P2pService } from '../p2p/p2p.service';
import { isAppAccountId } from '../user/member-id';
import { errorMessage } from '../../common/error-message';
import { MemberWalletService } from './member-wallet.service';
import { walletLabel, type WalletView } from './member-wallet';

export class SelectWalletDto {
  @IsUUID()
  wallet_id!: string;
}

type RequestUser = RequestWithUser['user'];

interface WalletList {
  /** primary: the wallet records from before wallets (null wallet_id) belong to */
  wallets: (WalletView & { selected: boolean; primary: boolean })[];
  /** null: none yet (the app shows "Set up your wallet") */
  selected_wallet_id: string | null;
}

/**
 * The account ID of a member's web wallet: their own `user.id` for a member
 * who joined on the web (a v4 account ID, as before), else one worked out
 * from their `user.id` (version 4 bits, never 5: those are Telegram
 * wallets'), so asking twice, even at once, names the same wallet.
 */
export function webAccountIdFor(memberId: string): string {
  if (isAppAccountId(memberId)) return memberId;
  const b = createHash('sha256').update(`web-wallet:${memberId}`).digest();
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC variant
  const hex = b.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A member's wallets (member-wallet.ts): one per Telegram account, and an
 * optional web wallet. Only the web switches between them; the Mini App
 * always works with the Telegram account it was opened from.
 */
@Controller('wallets')
@UseGuards(ConditionalAuthGuard)
export class WalletController {
  private readonly logger = new Logger(WalletController.name);

  constructor(
    private readonly wallets: MemberWalletService,
    private readonly sessions: SessionService,
    private readonly p2p: P2pService,
  ) {}

  @Get()
  list(@CurrentUser() user: RequestUser): Promise<WalletList> {
    return this.listFor(user.id, user.wallet?.id ?? null);
  }

  /** Web only: the wallet this browser works with (400 web_only elsewhere) */
  @Post('select')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionRequiredGuard)
  async select(
    @CurrentUser() user: RequestUser,
    @Body() body: SelectWalletDto,
  ): Promise<WalletList> {
    const sessionId = webSession(user);
    const wallet = await this.wallets.openWalletOf(user.id, body.wallet_id);
    // Another member's wallet is as unknown as a made-up id
    if (!wallet) {
      throw new NotFoundException({
        code: 'wallet_not_found',
        message: 'No such wallet.',
      });
    }
    await this.sessions.selectWallet(sessionId, wallet.id);
    return this.listFor(user.id, wallet.id);
  }

  /**
   * Web only: "Use a web wallet". Creates the member's web wallet (the bot's
   * app wallet, then our row) and selects it. Safe to repeat: the same
   * wallet comes back.
   */
  @Post('web')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionRequiredGuard)
  async createWeb(@CurrentUser() user: RequestUser): Promise<WalletList> {
    const sessionId = webSession(user);
    const existing = await this.wallets.webWalletOf(user.id);
    const accountId = existing?.app_account_id ?? webAccountIdFor(user.id);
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
    await this.sessions.selectWallet(sessionId, wallet.id);
    return this.listFor(user.id, wallet.id);
  }

  private async listFor(
    userId: string,
    selectedId: string | null,
  ): Promise<WalletList> {
    const rows = await this.wallets.walletsOf(userId);
    const primaryId = rows.length
      ? await this.wallets.primaryWalletIdFor(userId)
      : null;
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

/** The switcher is the web's: the Mini App's wallet is its Telegram account */
function webSession(user: RequestUser): string {
  if (user.sessionKind !== 'web' || !user.sessionId) {
    throw new BadRequestException({
      code: 'web_only',
      message: 'Wallets are switched on the web.',
    });
  }
  return user.sessionId;
}
