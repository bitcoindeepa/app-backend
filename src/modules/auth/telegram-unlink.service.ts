import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  CeyPassApiError,
  CeyPassApiService,
} from '../ceypass/ceypass-api.service';
import { CeyPassEventsService } from '../ceypass/ceypass-events.service';
import { KnexService } from '../knex/knex.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { RedisService } from '../redis/redis.service';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import { errorMessage } from '../../common/error-message';

/** A launch asks CeyPass about one Telegram account at most this often */
const LAUNCH_CHECK_EVERY_SECONDS = 10 * 60;
/** As long as a Mini App connect's initData is any use (assertSameMiniAppUser) */
const RECONNECT_INIT_DATA_SECONDS = 15 * 60;

/**
 * What a Mini App launch learned about its Telegram account:
 * - linked: CeyPass links it to this member's CeyPass account (or wasn't
 *   asked this time, and it isn't marked unlinked)
 * - unlinked: removed from their CeyPass after being linked: connect again
 * - other_account: it is now on another CeyPass account
 */
export type LaunchTelegramState = 'linked' | 'unlinked' | 'other_account';

/**
 * A Telegram account removed from a member's CeyPass keeps its wallet (and
 * its money), but the Mini App opened from it must connect CeyPass again.
 * `member_wallet.ceypass_telegram`: null (never confirmed: nothing changes),
 * linked (CeyPass confirmed it), unlinked (it was linked, now it isn't).
 * Only linked → unlinked gates: many members connected CeyPass without it
 * ever learning their Telegram ID, and "unknown to CeyPass" must not lock
 * them out. A Mini App session whose wallet is unlinked counts as not
 * connected (SessionService.validate → 403 ceypass_required), at once.
 *
 * Learned from:
 * - CeyPass's `user.updated` with `changed: "telegram"` (only members who
 *   granted scope `telegram`, i.e. signed in on the web): the whole list
 * - every Mini App launch of a linked member, at most every 10 min per
 *   Telegram account (always while unlinked): CeyPass's answer to its
 *   initData (`POST /v1/auth/telegram`)
 * - a Mini App "Connect CeyPass again" coming back (the connect's initData
 *   asked again)
 */
@Injectable()
export class TelegramUnlinkService implements OnModuleInit {
  private readonly logger = new Logger(TelegramUnlinkService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly events: CeyPassEventsService,
    private readonly knexService: KnexService,
    private readonly wallets: MemberWalletService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    // Throws when CeyPass doesn't answer: the event is sent again
    this.events.on('user.updated', async (userId, linkId, data) => {
      if (data.changed !== 'telegram') return;
      await this.syncFromCeyPass(userId, linkId);
    });
  }

  /**
   * CeyPass's list of the member's Telegram accounts (scope `telegram`):
   * each listed wallet is linked, each linked one missing is unlinked.
   * Nothing without the scope (no list: nothing known).
   */
  async syncFromCeyPass(userId: string, linkId: string): Promise<void> {
    const { telegram } = await this.api.getUser(linkId);
    if (!telegram) return;
    const listed = new Set(telegram.map((t) => t.id));
    for (const wallet of await this.wallets.walletsOf(userId)) {
      if (wallet.kind !== 'telegram' || !wallet.telegram_id) continue;
      if (listed.has(wallet.telegram_id)) {
        await this.set(wallet.id, 'linked');
      } else if (wallet.ceypass_telegram === 'linked') {
        await this.set(wallet.id, 'unlinked');
      }
    }
  }

  /**
   * At a Mini App launch of a member linked to CeyPass (`linkId`): ask
   * CeyPass who this Telegram account is, and record it. `knownLinkId`:
   * the launch already asked (not asked twice). CeyPass not answering
   * changes nothing.
   */
  async atLaunch(
    userId: string,
    linkId: string,
    telegramId: string,
    initData: string,
    knownLinkId?: string,
  ): Promise<LaunchTelegramState> {
    // Counted before the wallet is read: a first launch may make it meanwhile
    const due = await this.redis.setIfAbsent(
      CacheKeys.wallet.telegramChecked(telegramId),
      LAUNCH_CHECK_EVERY_SECONDS,
    );
    const wallet = await this.wallets.telegramWallet(telegramId);
    if (!wallet || wallet.user_id !== userId) return 'linked';
    const unlinked = wallet.ceypass_telegram === 'unlinked';
    if (!unlinked && !due && knownLinkId === undefined) return 'linked';
    const now =
      knownLinkId !== undefined
        ? { linkId: knownLinkId }
        : await this.askCeyPass(initData);
    if (now === 'unavailable') return unlinked ? 'unlinked' : 'linked';
    if (now.linkId === linkId) {
      if (wallet.ceypass_telegram !== 'linked') {
        await this.set(wallet.id, 'linked');
      }
      return 'linked';
    }
    if (wallet.ceypass_telegram === 'linked') {
      await this.set(wallet.id, 'unlinked');
      this.logger.log(
        `Telegram wallet ${wallet.id} of ${userId} removed from their CeyPass`,
      );
    }
    if (wallet.ceypass_telegram === null) return 'linked';
    return now.linkId ? 'other_account' : 'unlinked';
  }

  /**
   * A Mini App session connecting CeyPass: keep its initData (verified for
   * this member by POST /auth/ceypass/connect) when its wallet is unlinked,
   * so the connect coming back can ask CeyPass again (afterReconnect)
   */
  async beforeReconnect(
    sessionId: string,
    walletId: string | null,
    initData: string | undefined,
  ): Promise<void> {
    if (!walletId || !initData) return;
    const wallet = await this.wallets.walletById(walletId);
    if (wallet?.ceypass_telegram !== 'unlinked') return;
    await this.redis.set(
      CacheKeys.wallet.reconnectInitData(sessionId),
      initData,
      {
        ttl: RECONNECT_INIT_DATA_SECONDS,
      },
    );
  }

  /**
   * Back from CeyPass with `linkId` connected to `userId`: the Mini App
   * doesn't launch again, so its Telegram account is checked here (CeyPass
   * links it at the code exchange unless they unticked it)
   */
  async afterReconnect(
    sessionId: string,
    userId: string,
    linkId: string,
  ): Promise<void> {
    const initData = await this.redis.take<string>(
      CacheKeys.wallet.reconnectInitData(sessionId),
    );
    const telegramId = initData ? telegramIdOf(initData) : null;
    if (!initData || !telegramId) return;
    await this.atLaunch(userId, linkId, telegramId, initData);
  }

  /** The CeyPass account this Telegram account is on (none: not on any) */
  private async askCeyPass(
    initData: string,
  ): Promise<{ linkId: string | null } | 'unavailable'> {
    try {
      const result = await this.api.signInWithTelegram(initData);
      return {
        linkId: result.status === 'signed_in' ? result.linkId : null,
      };
    } catch (error) {
      this.logger.warn(
        `CeyPass Telegram check failed: ${
          error instanceof CeyPassApiError
            ? `${error.status} ${error.code}`
            : errorMessage(error)
        }`,
      );
      return 'unavailable';
    }
  }

  private async set(
    walletId: string,
    state: 'linked' | 'unlinked',
  ): Promise<void> {
    await this.knexService
      .knex('member_wallet')
      .where('id', walletId)
      .update({ ceypass_telegram: state });
  }
}

/** The Telegram ID in initData's `user` (already verified by the caller) */
function telegramIdOf(initData: string): string | null {
  try {
    const user = JSON.parse(
      new URLSearchParams(initData).get('user') ?? 'null',
    ) as { id?: unknown } | null;
    return typeof user?.id === 'number' || typeof user?.id === 'string'
      ? String(user.id)
      : null;
  } catch {
    return null;
  }
}
