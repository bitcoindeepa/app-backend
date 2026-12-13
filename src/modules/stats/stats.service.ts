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

/**
 * How many people use Bitcoin Deepa: the bot's user total (every wallet it
 * knows, Telegram and app-only). At most one bot call per 10 minutes; when
 * the bot can't answer, the last count it gave. null only before the first.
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
    try {
      const count = await this.bitcoinDeepa.getMemberTotal();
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
      const last = await this.redis.get<number>(MEMBER_COUNT_LAST_KEY);
      return typeof last === 'number' ? last : null;
    }
  }
}
