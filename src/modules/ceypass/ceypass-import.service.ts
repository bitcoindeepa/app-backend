import { Injectable, Logger } from '@nestjs/common';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';
import { DiditService } from '../didit/didit.service';
import { R2StorageService } from '../storage/r2-storage.service';
import {
  TelegramLoggerService,
  userField,
} from '../telegram-logger/telegram-logger.service';
import { errorMessage } from '../../common/error-message';
import { CeyPassApiService } from './ceypass-api.service';
import { CeyPassKycService } from './ceypass-kyc.service';
import { KycStatus } from '../user/enums/kyc-status.enum';
import {
  type ImportNotice,
  type ImportPushDeps,
  type ImportPushResult,
  pushImports,
} from './ceypass-import';

/** A member's push is retried at most this often */
const RETRY_EVERY_SECONDS = 60 * 60;

const throttleKey = (memberId: string) => `dca:ceypass-import-push:${memberId}`;

/**
 * BD → CeyPass verification import, pushed at connect (`ceypass-import.ts`):
 * right after we save a member's `ceypass_link_id` (Sign in with CeyPass
 * creating a member, a connect, the Mini App launch link, the switchover),
 * `push` hands CeyPass their Didit KYC and the bank accounts we verified.
 *
 * Best effort: never throws (a login or connect must not fail on it). What
 * got no final answer is pushed again by `retryPending` (Mini App launch,
 * `GET /auth/me`), at most hourly per member. Refusals and conflicts are
 * logged and alerted at most hourly per kind.
 */
@Injectable()
export class CeyPassImportService {
  private readonly logger = new Logger(CeyPassImportService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly knexService: KnexService,
    private readonly redis: RedisService,
    private readonly didit: DiditService,
    private readonly storage: R2StorageService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly ceypassKyc: CeyPassKycService,
  ) {}

  /** Right after `ceypass_link_id` was saved */
  async push(memberId: string): Promise<void> {
    if (!this.api.isEnabled()) return;
    // Starts the hour before a retry (not awaited: the push goes out now)
    void this.redis
      .setIfAbsent(throttleKey(memberId), RETRY_EVERY_SECONDS)
      .catch(() => undefined);
    await this.run(memberId);
  }

  /** A linked member with something not pushed yet: push again (hourly) */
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
    } catch (error) {
      this.logger.warn(
        `CeyPass import retry for ${memberId} skipped: ${errorMessage(error)}`,
      );
      return;
    }
    await this.run(memberId);
  }

  private async run(memberId: string): Promise<void> {
    let result: ImportPushResult;
    try {
      result = await pushImports(this.deps(), memberId);
    } catch (error) {
      this.logger.warn(
        `CeyPass import push for ${memberId} failed: ${errorMessage(error)}`,
      );
      return;
    }
    for (const notice of result.notices) await this.alert(memberId, notice);
  }

  private deps(): ImportPushDeps {
    return {
      knex: this.knexService.knex,
      ceypass: this.api,
      didit: this.didit,
      storage: this.storage,
      diditAppId: process.env.CEYPASS_DIDIT_APP_ID || undefined,
      log: (message) => this.logger.log(message),
      verifiedOnCeyPass: async (member) =>
        (await this.ceypassKyc.kycFor(member)).status === KycStatus.APPROVED,
      kycAttached: (linkId) => this.ceypassKyc.forget(linkId),
    };
  }

  /** A warning each time, an alert at most hourly per kind */
  private async alert(memberId: string, notice: ImportNotice): Promise<void> {
    this.logger.warn(notice.message);
    try {
      if (
        await this.redis.setIfAbsent(
          `dca:alert:ceypass-import:${notice.code}`,
          60 * 60,
        )
      ) {
        await this.telegramLogger.logAlert(
          'CeyPass',
          `${notice.message}. Check it by hand. (Reported at most hourly per kind.)`,
          {
            level:
              notice.code === 'didit_app_missing' ||
              notice.code.startsWith('ceypass_setup:')
                ? 'config'
                : 'stopped',
            title: 'Import not attached',
            fields: [['Answer', notice.code, 'code'], userField(memberId)],
          },
        );
      }
    } catch (error) {
      this.logger.warn(`CeyPass import alert not sent: ${errorMessage(error)}`);
    }
  }
}
