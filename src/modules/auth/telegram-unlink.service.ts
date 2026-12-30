import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  CeyPassApiError,
  CeyPassApiService,
} from '../ceypass/ceypass-api.service';
import { CeyPassEventsService } from '../ceypass/ceypass-events.service';
import { liveCeyPassLink } from '../ceypass/ceypass-state';
import { UserService } from '../user/user.service';
import { KnexService } from '../knex/knex.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { RedisService } from '../redis/redis.service';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import { errorMessage } from '../../common/error-message';

/** A launch asks CeyPass about one Telegram account at most this often */
const LAUNCH_CHECK_EVERY_SECONDS = 10 * 60;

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
 *   initData (`POST /v1/auth/telegram`), or, when that has no answer (an
 *   account with a second factor gets 403), the member's own list
 * A Mini App "Connect CeyPass again" ends back in the app, which runs its
 * login again: the launch check (always while unlinked) clears it.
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
    private readonly users: UserService,
  ) {}

  onModuleInit(): void {
    // Throws when CeyPass doesn't answer: the event is sent again
    this.events.on('user.updated', async (userId, linkId, data) => {
      if (data.changed !== 'telegram') return;
      // A dead link (needs_reconnect) can't be read: their reconnect brings
      // the list back (else CeyPass resends this for a day)
      const member = await this.users.getUserById(userId);
      if (!member || liveCeyPassLink(member) !== linkId) return;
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
        await this.set(wallet.id, linkId, 'linked');
      } else if (wallet.ceypass_telegram === 'linked') {
        await this.set(wallet.id, linkId, 'unlinked');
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
    if (now === 'unavailable') {
      // E.g. 403 second_factor_required (an account with a passkey or an
      // authenticator app answers no initData sign-in): their own list
      // (read by link ID) still says whether it is theirs
      if ((await this.listedOn(linkId, telegramId)) === true) {
        if (wallet.ceypass_telegram !== 'linked') {
          await this.set(wallet.id, linkId, 'linked');
        }
        return 'linked';
      }
      return unlinked ? 'unlinked' : 'linked';
    }
    if (now.linkId === linkId) {
      if (wallet.ceypass_telegram !== 'linked') {
        await this.set(wallet.id, linkId, 'linked');
      }
      return 'linked';
    }
    if (wallet.ceypass_telegram === 'linked') {
      await this.set(wallet.id, linkId, 'unlinked');
      this.logger.log(
        `Telegram wallet ${wallet.id} of ${userId} removed from their CeyPass`,
      );
    }
    if (wallet.ceypass_telegram === null) return 'linked';
    return now.linkId ? 'other_account' : 'unlinked';
  }

  /**
   * After a Mini App connect (`telegramId`: that launch's account): linked
   * when their CeyPass now lists it (no need to wait for user.updated);
   * not_linked when it doesn't and its wallet is gated (unlinked), i.e. they
   * unticked "Link Telegram" on CeyPass's page and the gate stays; n/a for a
   * wallet that isn't theirs or was never gated.
   */
  async afterConnect(
    userId: string,
    linkId: string,
    telegramId: string,
  ): Promise<'linked' | 'not_linked' | 'n/a'> {
    const wallet = await this.wallets.telegramWallet(telegramId);
    if (!wallet || wallet.user_id !== userId) return 'n/a';
    const listed = await this.listedOn(linkId, telegramId);
    if (listed === true) {
      if (wallet.ceypass_telegram !== 'linked') {
        await this.set(wallet.id, linkId, 'linked');
      }
      return 'linked';
    }
    // Can't tell (CeyPass not answering, no scope): say nothing
    return listed === false && wallet.ceypass_telegram === 'unlinked'
      ? 'not_linked'
      : 'n/a';
  }

  /**
   * Whether the member's CeyPass list (scope `telegram`) has this Telegram
   * account; null when it can't be told (no scope, CeyPass not answering)
   */
  private async listedOn(
    linkId: string,
    telegramId: string,
  ): Promise<boolean | null> {
    try {
      const { telegram } = await this.api.getUser(linkId);
      return telegram ? telegram.some((t) => t.id === telegramId) : null;
    } catch (error) {
      this.logger.warn(
        `CeyPass Telegram list read failed: ${
          error instanceof CeyPassApiError
            ? `${error.status} ${error.code}`
            : errorMessage(error)
        }`,
      );
      return null;
    }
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

  /** Only while they still have the link CeyPass was asked about */
  private async set(
    walletId: string,
    linkId: string,
    state: 'linked' | 'unlinked',
  ): Promise<void> {
    await this.knexService
      .knex('member_wallet')
      .where('id', walletId)
      .whereExists((q) => {
        void q
          .from('user as u')
          .select(this.knexService.knex.raw('1'))
          .whereRaw('u.id = member_wallet.user_id')
          .where('u.ceypass_link_id', linkId);
      })
      .update({ ceypass_telegram: state });
  }
}
