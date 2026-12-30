import { Injectable, Logger } from '@nestjs/common';
import { BitcoinDeepaService } from '../bitcoindeepa/bitcoindeepa.service';
import { RedisService } from '../redis/redis.service';
import { errorMessage } from '../../common/error-message';

/** Fresh for 10 minutes: the welcome screen reads it on every launch */
export const MEMBER_COUNT_TTL_SECONDS = 10 * 60;
/** The last count the bot gave, kept for when it can't answer */
const LAST_KNOWN_TTL_SECONDS = 365 * 24 * 60 * 60;
export const MEMBER_COUNT_KEY = 'dca:stats:members';
export const MEMBER_COUNT_LAST_KEY = 'dca:stats:members:last';
/** After a failed bot call, don't ask again for a minute (it can take 10 s) */
const BOT_DOWN_TTL_SECONDS = 60;
export const MEMBER_COUNT_DOWN_KEY = 'dca:stats:members:down';

/**
 * How many people use Bitcoin Deepa: the bot's users with a wallet
 * (`users.with_wallet`: Telegram and app-only; not people who were only
 * tipped and never started the bot). At most one bot call per 10 minutes;
 * when the bot can't answer, the last count it gave, and no new call for a
 * minute. null only before the first.
 */
@Injectable()
export class StatsService {
  private readonly logger = new Logger(StatsService.name);

  constructor(
    private readonly bitcoinDeepa: BitcoinDeepaService,
    private readonly redis: RedisService,
  ) {}

  async memberCount(): Promise<number | null> {
    const fresh = await this.redis.get<number>(MEMBER_COUNT_KEY);
    if (typeof fresh === 'number') return fresh;
    if (await this.redis.get(MEMBER_COUNT_DOWN_KEY)) return this.lastKnown();
    try {
      const count = await this.bitcoinDeepa.getMembersWithWallet();
      await Promise.all([
        this.redis.set(MEMBER_COUNT_KEY, count, {
          ttl: MEMBER_COUNT_TTL_SECONDS,
        }),
        this.redis.set(MEMBER_COUNT_LAST_KEY, count, {
          ttl: LAST_KNOWN_TTL_SECONDS,
        }),
      ]);
      return count;
    } catch (error) {
      this.logger.warn(
        `Member count from the bot failed: ${errorMessage(error)}`,
      );
      await this.redis.set(MEMBER_COUNT_DOWN_KEY, 1, {
        ttl: BOT_DOWN_TTL_SECONDS,
      });
      return this.lastKnown();
    }
  }

  private async lastKnown(): Promise<number | null> {
    const last = await this.redis.get<number>(MEMBER_COUNT_LAST_KEY);
    return typeof last === 'number' ? last : null;
  }
}
