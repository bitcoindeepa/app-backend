import { Injectable, Logger } from '@nestjs/common';
import { UserService } from '../user/user.service';
import {
  CeyPassApiError,
  CeyPassApiService,
  type CeyPassSignIn,
} from '../ceypass/ceypass-api.service';
import { ceypassScopes } from './ceypass-oidc.service';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';

/**
 * Where the member is with CeyPass after a Mini App launch, for the app:
 * - off: CeyPass isn't set up here (show nothing)
 * - connected: linked to CeyPass
 * - connect_required: not linked, or CeyPass needs them to allow more: the app
 *   sends them to CeyPass (Connect CeyPass)
 * - conflict: that CeyPass account is another member's, or this member has another
 * - unavailable: CeyPass didn't answer; the next launch tries again
 */
export type CeyPassMiniAppState =
  | { status: 'off' | 'connected' | 'connect_required' | 'unavailable' }
  | {
      status: 'conflict';
      code: 'ceypass_in_use' | 'ceypass_other_account';
    };

/**
 * At Mini App launch, links members CeyPass already knows by their Telegram
 * account (e.g. migrated members) without a screen: DCA passes the initData
 * it verified to CeyPass and saves the `link_id`. Anyone else connects on
 * CeyPass's own pages (email, code, consent). Never blocks the DCA login.
 */
@Injectable()
export class CeyPassMiniAppService {
  private readonly logger = new Logger(CeyPassMiniAppService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly userService: UserService,
    private readonly telegramLogger: TelegramLoggerService,
  ) {}

  async afterLogin(
    userId: string,
    initData: string,
  ): Promise<CeyPassMiniAppState> {
    if (!this.api.isEnabled()) return { status: 'off' };
    const user = await this.userService.getUserOrThrow(userId);
    // Linked already (here, or on CeyPass's pages): nothing to ask
    if (user.ceypass_link_id) return { status: 'connected' };

    let result: CeyPassSignIn;
    try {
      result = await this.api.signInWithTelegram(initData);
    } catch (error) {
      this.logger.warn(
        `CeyPass Mini App check failed for user ${userId}: ${describe(error)}`,
      );
      return { status: 'unavailable' };
    }
    if (result.status !== 'signed_in') return { status: 'connect_required' };
    // Allowed less than we ask for: CeyPass's consent page asks for the rest
    const missing = ceypassScopes().filter((s) => !result.scopes.includes(s));
    if (missing.length > 0) return { status: 'connect_required' };

    const linked = await this.userService.connectCeyPass(userId, result.linkId);
    if (linked === 'connected') {
      this.logger.log(`CeyPass linked to user ${userId} at Mini App launch`);
      // Like a connect: every new way to sign in is told to the member
      void this.telegramLogger.notifyUser(
        userId,
        "CeyPass was connected to your Bitcoin Deepa account, so it can now sign you in. If this wasn't you, disconnect it in Settings and contact support.",
      );
      return { status: 'connected' };
    }
    this.logger.warn(
      `CeyPass link ${result.linkId} not saved for ${userId}: ${linked}`,
    );
    return {
      status: 'conflict',
      code: linked === 'in_use' ? 'ceypass_in_use' : 'ceypass_other_account',
    };
  }
}

function describe(error: unknown): string {
  if (error instanceof CeyPassApiError) {
    return `${error.status} ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
