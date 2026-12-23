import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  type OnModuleInit,
} from '@nestjs/common';
import { CeyPassApiService } from '../ceypass/ceypass-api.service';
import { CeyPassEventsService } from '../ceypass/ceypass-events.service';
import { liveCeyPassLink } from '../ceypass/ceypass-state';
import { RedisService } from '../redis/redis.service';
import { CacheKeys } from '../redis/utils/cache-keys.util';
import { UserService } from '../user/user.service';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { errorMessage } from '../../common/error-message';
import {
  CeyPassSwitchoverService,
  type TelegramAccount,
} from './ceypass-switchover.service';

/** How long a member's offers are kept (`user.updated` drops them sooner) */
const OFFERS_TTL_SECONDS = 10 * 60;

export interface TelegramOffer {
  telegram_id: string;
  /** Without the @; null when the account has none */
  username: string | null;
}

/**
 * `offers`: can be added from the web now. `open_in_telegram`: linked to
 * their CeyPass but holding sats in the bot (or the bot didn't say), so the
 * web only links to the Mini App: that account's own launch adds it.
 */
export interface TelegramOffers {
  offers: TelegramOffer[];
  open_in_telegram: TelegramOffer[];
}

const NONE: TelegramOffers = { offers: [], open_in_telegram: [] };

/**
 * Telegram accounts the member's CeyPass account shares (scope `telegram`)
 * that could become their wallets, worked out live (nothing is stored but a
 * short cache): the web asks "Add @name as a wallet?" and only adds one they
 * choose. Which ones, and the add itself: CeyPassSwitchoverService
 * (offersFor, attachOffered). CeyPass's `user.updated` with
 * `changed: "telegram"` drops the cache, so a new link shows at once.
 */
@Injectable()
export class TelegramOffersService implements OnModuleInit {
  private readonly logger = new Logger(TelegramOffersService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly events: CeyPassEventsService,
    private readonly users: UserService,
    private readonly switchover: CeyPassSwitchoverService,
    private readonly redis: RedisService,
    private readonly wallets: MemberWalletService,
  ) {}

  onModuleInit(): void {
    this.events.on('user.updated', async (userId, _linkId, data) => {
      if (data.changed !== 'telegram') return;
      await this.forget(userId);
      this.logger.log(`CeyPass Telegram accounts changed for ${userId}`);
    });
  }

  /** None when CeyPass is off, their link is dead, or CeyPass doesn't answer */
  async offersFor(userId: string): Promise<TelegramOffers> {
    const linkId = await this.linkOf(userId);
    if (!linkId) return NONE;
    try {
      const key = CacheKeys.wallet.telegramOffers(userId);
      let found = await this.redis.get<TelegramOffers>(key);
      // A list cached by the previous version: read again
      if (!found || !Array.isArray(found.open_in_telegram)) {
        const accounts = await this.linkedTelegram(linkId);
        const live = await this.switchover.offersFor(userId, accounts);
        found = {
          offers: live.offers.map(toOffer),
          open_in_telegram: live.inTelegram.map(toOffer),
        };
        // The bot didn't answer about one: ask again next time, not in 10 min
        if (live.complete) {
          await this.redis.set(key, found, { ttl: OFFERS_TTL_SECONDS });
        }
      }
      if (!found.offers.length && !found.open_in_telegram.length) return NONE;
      // Kept up to 10 min: one may have become their wallet meanwhile (a
      // Mini App launch from that account)
      const theirs = new Set(
        (await this.wallets.walletsOf(userId)).map((w) => w.telegram_id),
      );
      const notTheirs = (offer: TelegramOffer) =>
        !theirs.has(offer.telegram_id);
      return {
        offers: found.offers.filter(notTheirs),
        open_in_telegram: found.open_in_telegram.filter(notTheirs),
      };
    } catch (error) {
      this.logger.warn(
        `Telegram offers for ${userId} not read: ${errorMessage(error)}`,
      );
      return NONE;
    }
  }

  /**
   * They chose to add it. CeyPass is asked again (it must still be linked),
   * then the same checks run once more before anything changes.
   */
  async add(userId: string, telegramId: string): Promise<void> {
    const linkId = await this.linkOf(userId);
    if (!linkId) throw offerNotFound();
    let accounts: TelegramAccount[];
    try {
      accounts = await this.linkedTelegram(linkId);
    } catch (error) {
      this.logger.warn(
        `Telegram accounts of ${userId} not read: ${errorMessage(error)}`,
      );
      throw new ServiceUnavailableException({
        code: 'ceypass_unavailable',
        message: "CeyPass isn't answering. Try again in a minute.",
      });
    }
    const account = accounts.find((a) => a.id === telegramId);
    if (!account) throw offerNotFound();
    const added = await this.switchover.attachOffered(userId, account);
    await this.forget(userId);
    if (!added) throw offerNotFound();
    this.logger.log(`Telegram ${telegramId} added to ${userId} as a wallet`);
  }

  private forget(userId: string): Promise<void> {
    return this.redis.del(CacheKeys.wallet.telegramOffers(userId));
  }

  private async linkOf(userId: string): Promise<string | null> {
    if (!this.api.isEnabled()) return null;
    const member = await this.users.getUserById(userId);
    return member ? liveCeyPassLink(member) : null;
  }

  private async linkedTelegram(linkId: string): Promise<TelegramAccount[]> {
    const { telegram } = await this.api.getUser(linkId);
    return telegram ?? [];
  }
}

const toOffer = (account: TelegramAccount): TelegramOffer => ({
  telegram_id: account.id,
  username: account.username,
});

/** Not linked any more, already theirs, or holding data elsewhere: nothing added */
const offerNotFound = () =>
  new NotFoundException({
    code: 'offer_not_found',
    message: "This Telegram account can't be added. Refresh and try again.",
  });
