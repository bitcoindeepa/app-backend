import { Injectable, Logger } from '@nestjs/common';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';
import { KycStatus } from '../user/enums/kyc-status.enum';
import {
  CeyPassApiService,
  type CeyPassKyc,
  type CeyPassKycStatus,
} from './ceypass-api.service';

/** How often a status read may ask CeyPass (the webhook keeps us current between) */
const SYNC_EVERY_SECONDS = 10;

const STATUS_MAP: Record<CeyPassKycStatus, KycStatus> = {
  NOT_STARTED: KycStatus.NOT_STARTED,
  PENDING: KycStatus.IN_PROGRESS,
  IN_REVIEW: KycStatus.IN_REVIEW,
  VERIFIED: KycStatus.APPROVED,
  FAILED: KycStatus.DECLINED,
};

/**
 * KYC through CeyPass (on with CEYPASS_CLIENT_ID + CEYPASS_API_KEY). CeyPass
 * runs the verification; we copy its status (and the verified name, for the
 * bank name check) into `user`, so KycVerifiedGuard and everything reading
 * `kyc_status` work unchanged. The ID number is never stored: CeyPay's
 * originator record reads it from CeyPass when needed.
 */
@Injectable()
export class CeyPassKycService {
  private readonly logger = new Logger(CeyPassKycService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly knexService: KnexService,
    private readonly redis: RedisService,
  ) {}

  isEnabled(): boolean {
    return this.api.isEnabled();
  }

  /**
   * Read the member's KYC from CeyPass and store it. Throws CeyPass errors.
   * Never takes away an approval Didit gave (`kyc_verified_by` 'didit'): a
   * member verified before CeyPass ran KYC keeps it until they verify there.
   */
  async sync(userId: string, linkId: string): Promise<CeyPassKyc> {
    const kyc = await this.api.getKyc(linkId);
    const status = STATUS_MAP[kyc.status] ?? KycStatus.NOT_STARTED;
    const approved = status === KycStatus.APPROVED;
    await this.knexService
      .knex('user')
      .where({ id: userId, ceypass_link_id: linkId })
      .modify((q) => {
        if (!approved) {
          void q.where((w) => {
            void w
              .whereNot('kyc_status', KycStatus.APPROVED)
              .orWhere('kyc_verified_by', 'ceypass');
          });
        }
      })
      .update({
        kyc_status: status,
        kyc_verified_at: approved
          ? kyc.verifiedAt
            ? new Date(kyc.verifiedAt)
            : new Date()
          : null,
        kyc_verified_by: approved ? 'ceypass' : null,
        kyc_rejection_reason:
          status === KycStatus.DECLINED
            ? 'Verification failed. Please try again.'
            : null,
        // The name on the ID, for the bank account name check (kyc.profile)
        kyc_full_name: approved ? (kyc.profile?.fullName ?? null) : null,
      });
    return kyc;
  }

  /** sync, at most every 10 s per member; a CeyPass failure keeps what we have */
  async refresh(userId: string, linkId: string): Promise<void> {
    if (
      !(await this.redis.setIfAbsent(
        `dca:ceypass-kyc-sync:${userId}`,
        SYNC_EVERY_SECONDS,
      ))
    ) {
      return;
    }
    await this.sync(userId, linkId).catch((error: unknown) =>
      this.logger.warn(
        `CeyPass KYC sync failed for ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }

  /** Start (or resume) verification on CeyPass; the URL is the member's only */
  async start(
    userId: string,
    linkId: string,
  ): Promise<{ session_id: string; url: string }> {
    const session = await this.api.createKycSession(linkId);
    await this.knexService
      .knex('user')
      .where({ id: userId, ceypass_link_id: linkId })
      .whereNot('kyc_status', KycStatus.APPROVED)
      .update({
        kyc_status: STATUS_MAP[session.status] ?? KycStatus.IN_PROGRESS,
        kyc_rejection_reason: null,
      });
    return { session_id: session.sessionId, url: session.url };
  }

  /** The member linked to this CeyPass link, if any */
  async memberFor(linkId: string): Promise<string | null> {
    const row = await this.knexService
      .knex('user')
      .where('ceypass_link_id', linkId)
      .first<{ id: string } | undefined>('id');
    return row?.id ?? null;
  }
}
