import { Injectable, Logger } from '@nestjs/common';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';
import { CeyPassApiError, CeyPassApiService } from './ceypass-api.service';

/** A member's claim is retried at most this often */
const RETRY_EVERY_SECONDS = 60 * 60;

const throttleKey = (memberId: string) =>
  `dca:ceypass-import-claim:${memberId}`;

/**
 * BD → CeyPass verification import. CeyPass's import script reads members'
 * Didit KYC and verified bank accounts once, straight from our tables (a
 * read-only DB user ops creates; see CLAUDE.md), into its pending imports;
 * right after we save a member's `ceypass_link_id`, `claim` asks
 * CeyPass to attach theirs to that CeyPass account. CeyPass then sends its
 * usual KYC and bank webhooks.
 *
 * Best effort: never throws (a login or connect must not fail on it). The
 * script runs only once, so a claim that got no good answer is retried by
 * us: `user.ceypass_import_claimed_at` is set once CeyPass answers 2xx
 * (whatever `claimed` says), and until then `retryPending` (Mini App launch,
 * `GET /auth/me`) claims again, at most hourly per member.
 */
@Injectable()
export class CeyPassImportService {
  private readonly logger = new Logger(CeyPassImportService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly knexService: KnexService,
    private readonly redis: RedisService,
  ) {}

  /** Right after `ceypass_link_id` was saved */
  async claim(linkId: string, memberId: string): Promise<void> {
    if (!this.api.isEnabled()) return;
    // Starts the hour before a retry (not awaited: the call goes out now)
    void this.redis.setIfAbsent(throttleKey(memberId), RETRY_EVERY_SECONDS);
    await this.send(linkId, memberId);
  }

  /** A linked member whose claim never got an answer: claim again (hourly) */
  async retryPending(memberId: string): Promise<void> {
    if (!this.api.isEnabled()) return;
    try {
      if (
        !(await this.redis.setIfAbsent(
          throttleKey(memberId),
          RETRY_EVERY_SECONDS,
        ))
      ) {
        return;
      }
      const member = await this.knexService
        .knex('user')
        .where('id', memberId)
        .whereNotNull('ceypass_link_id')
        .whereNull('ceypass_import_claimed_at')
        .whereNull('retired_at')
        .first<{ ceypass_link_id: string } | undefined>('ceypass_link_id');
      if (!member) return;
      await this.send(member.ceypass_link_id, memberId);
    } catch (error) {
      this.logger.warn(
        `CeyPass import claim retry failed for ${memberId}: ${describe(error)}`,
      );
    }
  }

  private async send(linkId: string, memberId: string): Promise<void> {
    try {
      const result = await this.api.claimImport(linkId, memberId);
      await this.knexService
        .knex('user')
        .where({ id: memberId, ceypass_link_id: linkId })
        .whereNull('ceypass_import_claimed_at')
        .update({ ceypass_import_claimed_at: new Date() });
      if (result.claimed) {
        this.logger.log(
          `CeyPass import claimed for ${memberId}: kyc ${result.kyc}, ${result.bankAccounts} bank account(s)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `CeyPass import claim failed for ${memberId}: ${describe(error)}`,
      );
    }
  }
}

function describe(error: unknown): string {
  if (error instanceof CeyPassApiError) {
    return `${error.status} ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
