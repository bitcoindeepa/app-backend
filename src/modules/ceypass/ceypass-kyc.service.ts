import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { errorMessage } from '../../common/error-message';
import { safeReturnTo } from '../auth/login-redirect';
import { KnexService } from '../knex/knex.service';
import { InboxService } from '../notification/inbox.service';
import { RedisService } from '../redis/redis.service';
import { KycStatus } from '../user/enums/kyc-status.enum';
import {
  CeyPassApiError,
  CeyPassApiService,
  type CeyPassKycStatus,
} from './ceypass-api.service';
import { liveCeyPassLink } from './ceypass-state';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';

/**
 * How long a member's CeyPass KYC read is reused (a request reads it a few
 * times: guard, service, profile). CeyPass's kyc.updated webhook clears it.
 */
const CACHE_SECONDS = 10;

/** kyc.updated for an approval older than this tells the member nothing */
const APPROVAL_NEWS_DAYS = 3;

/** Where the member comes back to after verifying, unless the app says */
const DEFAULT_RETURN_TO = '/verification';

const STATUS_MAP: Record<CeyPassKycStatus, KycStatus> = {
  NOT_STARTED: KycStatus.NOT_STARTED,
  PENDING: KycStatus.IN_PROGRESS,
  IN_REVIEW: KycStatus.IN_REVIEW,
  VERIFIED: KycStatus.APPROVED,
  FAILED: KycStatus.DECLINED,
};

/** The KYC-related columns we used to keep (read only while CeyPass is off) */
export interface StoredKyc {
  id: string;
  ceypass_link_id?: string | null;
  ceypass_state?: string | null;
  kyc_status?: string | null;
  kyc_verified_at?: Date | string | null;
  kyc_rejection_reason?: string | null;
  kyc_full_name?: string | null;
}

/** A member's KYC as every gate reads it */
export interface MemberKyc {
  status: KycStatus;
  verified_at: Date | null;
  rejection_reason: string | null;
  /** The name on their ID, once approved (bank account name check) */
  full_name: string | null;
  /** They don't let us see it: CeyPass has to ask them before one is started */
  not_shared?: true;
}

/** What we cache of a CeyPass read: never the address or document */
interface CachedKyc {
  status: KycStatus;
  verifiedAt: string | null;
  fullName: string | null;
}

/**
 * KYC through CeyPass (on with CEYPASS_CLIENT_ID + CEYPASS_API_KEY): CeyPass
 * runs the verification and is the only answer. Every gate (KycVerifiedGuard,
 * the bank checks, `/user/me`, admin) reads it live with `kycFor`, cached
 * for 10 s in Redis (`dca:ceypass-kyc:<link id>`; status, verified time and
 * ID name only). Not linked, or linked without the KYC scopes, = NOT_STARTED;
 * a Didit approval no longer counts. Nothing is written to `user.kyc_*`.
 * While CeyPass is off, the stored columns.
 */
@Injectable()
export class CeyPassKycService {
  private readonly logger = new Logger(CeyPassKycService.name);
  private warnedNoAppUrl = false;

  constructor(
    private readonly api: CeyPassApiService,
    private readonly knexService: KnexService,
    private readonly redis: RedisService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly inbox: InboxService,
  ) {}

  isEnabled(): boolean {
    return this.api.isEnabled();
  }

  /** The member's KYC. CeyPass not answering is 503 `ceypass_unavailable`. */
  async kycFor(member: StoredKyc): Promise<MemberKyc> {
    if (!this.api.isEnabled()) return storedKyc(member);
    // A dead link (they must connect again) is not asked
    const linkId = liveCeyPassLink(member);
    if (!linkId) return notStarted();
    let cached: CachedKyc | null;
    try {
      cached = await this.redis.getOrSet<CachedKyc>(
        cacheKey(linkId),
        CACHE_SECONDS,
        () => this.read(linkId),
      );
    } catch (error) {
      this.logger.error(
        `CeyPass KYC read failed for ${member.id}: ${errorMessage(error)}`,
      );
      throw new ServiceUnavailableException({
        code: 'ceypass_unavailable',
        message: 'Verification is not available right now. Try again soon.',
      });
    }
    if (!cached) return { ...notStarted(), not_shared: true };
    const approved = cached.status === KycStatus.APPROVED;
    return {
      status: cached.status,
      verified_at:
        approved && cached.verifiedAt ? new Date(cached.verifiedAt) : null,
      rejection_reason:
        cached.status === KycStatus.DECLINED
          ? 'Verification failed. Please try again.'
          : null,
      full_name: approved ? cached.fullName : null,
    };
  }

  /** CeyPass changed something (kyc.updated): read it fresh next time */
  async forget(linkId: string): Promise<void> {
    await this.redis.del(cacheKey(linkId));
  }

  /**
   * CeyPass's kyc.updated: read the member's KYC fresh (cached for the next
   * gate) and tell them when it reached a result (verified, failed, in
   * review). A read that fails throws, so CeyPass sends the event again;
   * a dead link is not read.
   * An approval older than APPROVAL_NEWS_DAYS isn't news (e.g. an event
   * about something else for a member verified long ago).
   */
  async changed(userId: string, linkId: string): Promise<void> {
    await this.forget(linkId);
    this.logger.log(`CeyPass KYC changed for ${userId}`);
    if (!this.api.isEnabled()) return;
    // A dead link (they must connect again) is not asked
    const member = await this.knexService
      .knex('user')
      .where('id', userId)
      .first<{ ceypass_state: string | null } | undefined>('ceypass_state');
    if (!liveCeyPassLink({ ceypass_link_id: linkId, ...member })) return;
    const kyc = await this.redis.getOrSet<CachedKyc>(
      cacheKey(linkId),
      CACHE_SECONDS,
      () => this.read(linkId),
    );
    if (!kyc) return;
    const status = kyc.status;
    if (
      status !== KycStatus.APPROVED &&
      status !== KycStatus.DECLINED &&
      status !== KycStatus.IN_REVIEW
    ) {
      return;
    }
    if (
      status === KycStatus.APPROVED &&
      kyc.verifiedAt &&
      Date.now() - new Date(kyc.verifiedAt).getTime() >
        APPROVAL_NEWS_DAYS * 24 * 60 * 60 * 1000
    ) {
      return;
    }
    await this.inbox.kycChanged(userId, status);
  }

  /**
   * Start (or resume) verification on CeyPass; the URL is the member's only.
   * Once they finish, Didit sends them back to `APP_URL` + `returnTo`
   * (a same-app path, else `/verification`) with `?kyc=done`.
   */
  async start(
    linkId: string,
    returnTo?: string,
  ): Promise<{ session_id: string; url: string }> {
    let session: Awaited<ReturnType<CeyPassApiService['createKycSession']>>;
    try {
      session = await this.api.createKycSession(
        linkId,
        this.callbackUrl(returnTo),
      );
    } catch (error) {
      if (isOutOfKycCredit(error)) await this.alertOutOfCredit();
      throw error;
    }
    await this.forget(linkId);
    return { session_id: session.sessionId, url: session.url };
  }

  /**
   * CeyPass refused a new verification because Bitcoin Deepa's KYC credit on
   * CeyPass ran out: every member's KYC start fails until someone tops it up.
   * One alert an hour (best effort).
   */
  private async alertOutOfCredit(): Promise<void> {
    try {
      if (
        await this.redis.setIfAbsent('dca:alert:ceypass-kyc-credit', 60 * 60)
      ) {
        await this.telegramLogger.logAlert(
          'CeyPass',
          "CeyPass refused to start a verification: Bitcoin Deepa's KYC credit on CeyPass has run out. No member can start KYC until it is topped up on the app's CeyPass page. (Reported at most hourly.)",
          { level: 'config', title: 'Out of KYC credit' },
        );
      }
    } catch (error) {
      this.logger.warn(
        `Could not alert about KYC credit: ${errorMessage(error)}`,
      );
    }
  }

  /** Where Didit sends the member when they finish; none without APP_URL */
  private callbackUrl(returnTo?: string): string | undefined {
    const appUrl = process.env.APP_URL?.replace(/\/$/, '');
    if (!appUrl) {
      if (!this.warnedNoAppUrl) {
        this.warnedNoAppUrl = true;
        this.logger.warn(
          'APP_URL is not set: members are not sent back after verifying',
        );
      }
      return undefined;
    }
    const path =
      returnTo === undefined ? DEFAULT_RETURN_TO : safeReturnTo(returnTo);
    const url = new URL(`${appUrl}${path === '/' ? DEFAULT_RETURN_TO : path}`);
    url.searchParams.set('kyc', 'done');
    return url.toString();
  }

  /** The member linked to this CeyPass link, if any */
  async memberFor(linkId: string): Promise<string | null> {
    const row = await this.knexService
      .knex('user')
      .where('ceypass_link_id', linkId)
      .first<{ id: string } | undefined>('id');
    return row?.id ?? null;
  }

  /** null = nothing to cache (not allowed to read it: not started) */
  private async read(linkId: string): Promise<CachedKyc | null> {
    try {
      const kyc = await this.api.getKyc(linkId);
      const status = STATUS_MAP[kyc.status];
      if (!status) {
        this.logger.warn(
          `Unknown CeyPass KYC status "${String(kyc.status)}" for ${linkId}: read as NOT_STARTED`,
        );
      }
      return {
        status: status ?? KycStatus.NOT_STARTED,
        verifiedAt: kyc.verifiedAt,
        fullName: kyc.profile?.fullName ?? null,
      };
    } catch (error) {
      // Linked before KYC was asked for: starting it asks for the consent
      if (error instanceof CeyPassApiError && error.status === 403) return null;
      throw error;
    }
  }
}

const cacheKey = (linkId: string) => `dca:ceypass-kyc:${linkId}`;

const notStarted = (): MemberKyc => ({
  status: KycStatus.NOT_STARTED,
  verified_at: null,
  rejection_reason: null,
  full_name: null,
});

function storedKyc(member: StoredKyc): MemberKyc {
  const status = (member.kyc_status as KycStatus) || KycStatus.NOT_STARTED;
  return {
    status,
    verified_at: member.kyc_verified_at
      ? new Date(member.kyc_verified_at)
      : null,
    rejection_reason: member.kyc_rejection_reason ?? null,
    full_name:
      status === KycStatus.APPROVED ? (member.kyc_full_name ?? null) : null,
  };
}

/** CeyPass's 402: the app's KYC credit doesn't cover a new verification */
export function isOutOfKycCredit(error: unknown): boolean {
  return (
    error instanceof CeyPassApiError &&
    error.status === 402 &&
    error.code === 'insufficient_credit'
  );
}
