import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { errorMessage } from '../../common/error-message';
import { KnexService } from '../knex/knex.service';
import { CeyPassApiError, CeyPassApiService } from './ceypass-api.service';
import { CeyPassEventsService } from './ceypass-events.service';
import { CeyPassKycService } from './ceypass-kyc.service';
import type { CeyPassState } from './ceypass-state';

/** The CeyPass events about the account itself; each one re-reads its status */
export const ACCOUNT_EVENTS = [
  'consent.revoked',
  'user.deleted',
  'user.suspended',
  'user.restored',
] as const;

/**
 * Keeps `user.ceypass_state` in step with CeyPass's account (ceypass-state.ts).
 *
 * Every account event (`consent.revoked`, `user.deleted`, `user.suspended`,
 * `user.restored`) only says something changed: we read
 * `GET /v1/user/status` and save what it says now, so events that arrive
 * twice or out of order land on the same answer.
 * - active: null
 * - suspended: on_hold
 * - revoked (they stopped sharing) or deleted: needs_reconnect
 *
 * A live read that answers the link is gone (404 `link_not_found`) or the
 * account is suspended (403 `user_suspended`) checks the status the same way,
 * in case a webhook was missed. A status CeyPass can't give (no answer, or
 * 404: it doesn't know the link for us) changes nothing.
 */
@Injectable()
export class CeyPassAccountService implements OnModuleInit {
  private readonly logger = new Logger(CeyPassAccountService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly knexService: KnexService,
    private readonly kyc: CeyPassKycService,
    private readonly events: CeyPassEventsService,
  ) {}

  onModuleInit(): void {
    for (const type of ACCOUNT_EVENTS) {
      this.events.on(type, async (userId, linkId) => {
        await this.sync(userId, linkId);
      });
    }
    this.api.onLinkError(async (linkId) => {
      try {
        const userId = await this.kyc.memberFor(linkId);
        if (userId) await this.sync(userId, linkId);
      } catch (error) {
        this.logger.warn(
          `CeyPass status check for ${linkId} failed: ${errorMessage(error)}`,
        );
      }
    });
  }

  /**
   * Which CeyPass account a member who must connect again (needs_reconnect)
   * may use, from their old link's status:
   * - 'any': the old account is gone (deleted), or CeyPass doesn't know the
   *   old link (404): it can never come back, so a new account is the only way
   * - 'same': anything else (they stopped sharing, the old account still
   *   exists): only that account, which CeyPass links with the same link id
   * Throws when CeyPass doesn't answer.
   *
   * Known gap: an account deleted after the member stopped sharing still
   * reads 'revoked' (CeyPass tells a product nothing after it stops sharing),
   * so that member can't reconnect on their own: support.
   */
  async reconnectRule(oldLinkId: string): Promise<'any' | 'same'> {
    try {
      const status = await this.api.getUserStatus(oldLinkId);
      return status.reason === 'deleted' ? 'any' : 'same';
    } catch (error) {
      if (
        error instanceof CeyPassApiError &&
        error.status === 404 &&
        error.code === 'link_not_found'
      ) {
        return 'any';
      }
      throw error;
    }
  }

  /**
   * Reads the member's account status on CeyPass and saves it. Returns the
   * state now saved, or undefined when it was left as it was (CeyPass doesn't
   * know the link, or it is no longer this member's). Throws when CeyPass
   * doesn't answer (the webhook answers 503 so CeyPass sends it again).
   */
  async sync(
    userId: string,
    linkId: string,
  ): Promise<CeyPassState | null | undefined> {
    let next: CeyPassState | null;
    try {
      const status = await this.api.getUserStatus(linkId);
      next = status.active
        ? null
        : status.reason === 'suspended'
          ? 'on_hold'
          : 'needs_reconnect';
    } catch (error) {
      if (
        error instanceof CeyPassApiError &&
        error.status === 404 &&
        error.code === 'link_not_found'
      ) {
        // Not a link CeyPass knows for us (e.g. the wrong API key): never
        // read that as "they left"
        this.logger.warn(`CeyPass doesn't know link ${linkId} for ${userId}`);
        return undefined;
      }
      throw error;
    }
    // Only while the link is still theirs (a reconnect may have replaced it)
    const updated = await this.knexService
      .knex('user')
      .where({ id: userId, ceypass_link_id: linkId })
      .update({ ceypass_state: next });
    if (updated === 0) return undefined;
    await this.kyc.forget(linkId);
    this.logger.log(
      `CeyPass account of ${userId}: ${next ?? 'active'} (link ${linkId})`,
    );
    return next;
  }
}
