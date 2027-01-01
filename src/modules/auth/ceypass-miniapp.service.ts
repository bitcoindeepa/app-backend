import { Injectable, Logger } from '@nestjs/common';
import { UserService } from '../user/user.service';
import {
  CeyPassApiError,
  CeyPassApiService,
  type CeyPassSignIn,
} from '../ceypass/ceypass-api.service';
import { ceypassOrigin, ceypassScopes } from './ceypass-oidc.service';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { CeyPassSwitchoverService } from './ceypass-switchover.service';
import { CeyPassImportService } from '../ceypass/ceypass-import.service';
import { CeyPassAccountService } from '../ceypass/ceypass-account.service';
import { telegramIdOfMember } from '../user/member-id';
import { TelegramUnlinkService } from './telegram-unlink.service';

/** How long the launch waits for the bot balance behind `can_switch` */
export const CAN_SWITCH_BALANCE_TIMEOUT_MS = 2000;

/**
 * Where the member is with CeyPass after a Mini App launch, for the app:
 * - off: CeyPass isn't set up here (show nothing)
 * - connected: linked to CeyPass
 * - connect_required: not linked, or CeyPass needs them to allow more: the app
 *   sends them to CeyPass (Connect CeyPass). `reconnect`: they were linked,
 *   but stopped sharing with us or deleted that CeyPass account
 *   (needs_reconnect): "Connect CeyPass again"; `reason: telegram_removed`:
 *   this Telegram account was removed from their CeyPass (TelegramUnlinkService)
 * - on_hold: CeyPass suspended their account (every route but the gate's few
 *   answers 403 `account_on_hold`)
 * - conflict: that CeyPass account is another member's, or this member has another,
 *   or (ceypass_reconnect_same_account) they must connect again with the
 *   CeyPass account they used before
 * - unavailable: CeyPass didn't answer; the next launch tries again
 */
export type CeyPassMiniAppState =
  | { status: 'off' | 'connected' | 'unavailable' | 'on_hold' }
  | {
      status: 'connect_required';
      reconnect?: true;
      /** This launch's Telegram account was removed from their CeyPass */
      reason?: 'telegram_removed';
    }
  | CeyPassConflict;

/**
 * `ceypass_in_use`: CeyPass says this Telegram account is a CeyPass account
 * another member already uses. `reason` says which kind, for the app's words:
 * - other_telegram: that member has Telegram too (one person, two Telegram
 *   accounts), and this member holds data, so this Telegram account couldn't
 *   simply become one of their wallets (attachTelegramWallet).
 *   `telegram_username` is theirs (no @, null when they have
 *   none): only someone signed in to that same CeyPass account gets here.
 *   `can_switch`: this member holds nothing, so offering to connect a
 *   different CeyPass account loses nothing.
 * - web_account: that member joined on the web, and both hold data, so they
 *   weren't joined (support does it)
 * `ceypass_other_account`: this member is linked to another CeyPass account.
 * `ceypass_reconnect_same_account`: they stopped sharing with us and must
 * connect again with the CeyPass account they used before.
 */
export type CeyPassConflict =
  | {
      status: 'conflict';
      code: 'ceypass_in_use';
      reason: 'other_telegram';
      telegram_username: string | null;
      can_switch: boolean;
    }
  | { status: 'conflict'; code: 'ceypass_in_use'; reason: 'web_account' }
  | {
      status: 'conflict';
      code: 'ceypass_other_account' | 'ceypass_reconnect_same_account';
    };

/**
 * CeyPass's answer to the Mini App's initData (`POST /v1/auth/telegram`):
 * - signed_in: CeyPass knows this Telegram account, and its link is a
 *   member's here already, or allowed every scope we ask for: their link
 * - connect_required: unknown to CeyPass, or new here and allowed less (its
 *   consent page asks for the rest)
 * - unavailable: no answer
 */
export type CeyPassTelegramSignIn =
  | { kind: 'signed_in'; linkId: string }
  | { kind: 'connect_required' | 'unavailable' };

/** The state for the app, and the member to sign in as when it changed */
export type CeyPassMiniAppResult = CeyPassMiniAppState & {
  /** A switchover moved this Telegram account to another member: sign in as them */
  switchedTo?: string;
};

const ATTACHED_DM =
  "A Telegram account linked to your CeyPass account was added to Bitcoin Deepa as another wallet. If this wasn't you, contact support.";

/**
 * Sent when CeyPass is connected (a member can't disconnect it: the backend
 * answers 409 ceypass_required). HTML: "CeyPass" links to its profile page,
 * where they see their account.
 */
export function ceypassConnectedDm(): string {
  return `<a href="${ceypassOrigin()}/profile">CeyPass</a> was connected to your Bitcoin Deepa account, so it can now sign you in. If this wasn't you, contact support in this chat right away.`;
}

/**
 * At Mini App launch, links members CeyPass already knows by their Telegram
 * account (e.g. migrated members) without a screen: DCA passes the initData
 * it verified to CeyPass and saves the `link_id`. When that link is a web
 * member's (joined with Sign in with CeyPass, no Telegram), the two are one
 * person: CeyPassSwitchoverService folds the one without data into the other.
 * Anyone else connects on CeyPass's own pages (email, code, consent). Never
 * blocks the DCA login.
 */
@Injectable()
export class CeyPassMiniAppService {
  private readonly logger = new Logger(CeyPassMiniAppService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly userService: UserService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly switchover: CeyPassSwitchoverService,
    private readonly ceypassImport: CeyPassImportService,
    private readonly account: CeyPassAccountService,
    private readonly unlink: TelegramUnlinkService,
  ) {}

  isEnabled(): boolean {
    return this.api.isEnabled();
  }

  /** Ask CeyPass who this Telegram account is (never throws) */
  async signIn(initData: string): Promise<CeyPassTelegramSignIn> {
    let result: CeyPassSignIn;
    try {
      result = await this.api.signInWithTelegram(initData);
    } catch (error) {
      // Their CeyPass account has a second factor, which the Mini App
      // sign-in can't ask for: they connect on CeyPass's own pages instead
      if (
        error instanceof CeyPassApiError &&
        error.code === 'second_factor_required'
      ) {
        return { kind: 'connect_required' };
      }
      this.logger.warn(`CeyPass Mini App check failed: ${describe(error)}`);
      return { kind: 'unavailable' };
    }
    if (result.status !== 'signed_in') return { kind: 'connect_required' };
    // Allowed less than we ask for: CeyPass's consent page asks for the rest.
    // Not when the link is a member's here already (the web login dialog asks
    // for less): they are that member, and the rest is asked when it's needed
    const missing = ceypassScopes().filter((s) => !result.scopes.includes(s));
    if (
      missing.length > 0 &&
      !(await this.userService.getUserByCeyPassLink(result.linkId))
    ) {
      return { kind: 'connect_required' };
    }
    return { kind: 'signed_in', linkId: result.linkId };
  }

  /**
   * After the member is known: link them to CeyPass when it knows them.
   * `known` is CeyPass's answer when the login already asked (not asked
   * twice). `telegramId`: the Telegram account this launch is from. A linked
   * member who removed it from their CeyPass connects again
   * (TelegramUnlinkService). `viaOtherWallet`: it is only another wallet of
   * theirs. It came in through their CeyPass, so its own answer never links
   * (or links again) anything to them: only their own Telegram account, or
   * connecting it themselves, does.
   */
  async afterLogin(
    userId: string,
    initData: string,
    known?: CeyPassTelegramSignIn,
    from: { telegramId?: string; viaOtherWallet?: boolean } = {},
  ): Promise<CeyPassMiniAppResult> {
    if (!this.api.isEnabled()) return { status: 'off' };
    const { telegramId } = from;
    // Only says whether this Telegram account is still on their CeyPass
    const launchLinkId = known?.kind === 'signed_in' ? known.linkId : undefined;
    if (from.viaOtherWallet) known = { kind: 'connect_required' };
    const user = await this.userService.getUserOrThrow(userId);
    if (user.ceypass_link_id && user.ceypass_state === 'on_hold') {
      // Ask CeyPass again, in case its user.restored never reached us
      const now = await this.account
        .sync(user.id, user.ceypass_link_id)
        .catch((error: unknown) => {
          this.logger.warn(
            `CeyPass status check failed for ${userId}: ${describe(error)}`,
          );
          return undefined;
        });
      if (now === null) return { status: 'connected' };
      if (now === 'needs_reconnect')
        return this.reconnect(userId, initData, known);
      return { status: 'on_hold' };
    }
    if (user.ceypass_state === 'needs_reconnect') {
      return this.reconnect(userId, initData, known);
    }
    if (user.ceypass_link_id) {
      // A push that never got a final answer is tried again (hourly)
      void this.ceypassImport.retryPending(userId);
      // Linked already (here, or on CeyPass's pages): still with this
      // Telegram account?
      const telegram = telegramId
        ? await this.unlink
            .atLaunch(
              user.id,
              user.ceypass_link_id,
              telegramId,
              initData,
              launchLinkId,
            )
            .catch((error: unknown) => {
              this.logger.warn(
                `CeyPass Telegram check for ${userId} failed: ${describe(error)}`,
              );
              return 'linked' as const;
            })
        : 'linked';
      if (telegram === 'unlinked') {
        return {
          status: 'connect_required',
          reconnect: true,
          reason: 'telegram_removed',
        };
      }
      if (telegram === 'other_account') {
        return { status: 'conflict', code: 'ceypass_other_account' };
      }
      return { status: 'connected' };
    }
    return this.link(userId, initData, known);
  }

  /**
   * Their link is dead (needs_reconnect): linked again when CeyPass knows
   * this Telegram account (with the CeyPass account they used before, or any
   * once that one is deleted: connectCeyPass), else "Connect CeyPass again"
   */
  private async reconnect(
    userId: string,
    initData: string,
    known?: CeyPassTelegramSignIn,
  ): Promise<CeyPassMiniAppResult> {
    const result = await this.link(userId, initData, known);
    return result.status === 'connect_required'
      ? { status: 'connect_required', reconnect: true }
      : result;
  }

  private async link(
    userId: string,
    initData: string,
    known?: CeyPassTelegramSignIn,
  ): Promise<CeyPassMiniAppResult> {
    const signIn = known ?? (await this.signIn(initData));
    if (signIn.kind === 'unavailable') return { status: 'unavailable' };
    if (signIn.kind !== 'signed_in') return { status: 'connect_required' };
    // Support took this link off them: only connecting it themselves counts
    const user = await this.userService.getUserOrThrow(userId);
    if (await this.userService.ceypassLinkRemoved(user, signIn.linkId)) {
      return { status: 'connect_required' };
    }

    let linked: Awaited<ReturnType<UserService['connectCeyPass']>>;
    try {
      linked = await this.userService.connectCeyPass(userId, signIn.linkId);
    } catch (error) {
      // CeyPass couldn't say which account a reconnect may use
      this.logger.warn(
        `CeyPass connect for ${userId} failed: ${describe(error)}`,
      );
      return { status: 'unavailable' };
    }
    if (linked === 'connected') {
      this.logger.log(`CeyPass linked to user ${userId} at Mini App launch`);
      // Like a connect: every new way to sign in is told to the member
      void this.telegramLogger.notifyUser(userId, ceypassConnectedDm());
      // Push what we verified for this member to CeyPass (never blocks)
      void this.ceypassImport.push(userId);
      return { status: 'connected' };
    }
    if (linked === 'in_use') {
      const switched = await this.switchover.resolve(userId, signIn.linkId);
      if (
        switched.kind === 'kept_telegram' ||
        switched.kind === 'moved_to_web'
      ) {
        void this.telegramLogger.notifyUser(
          switched.memberId,
          ceypassConnectedDm(),
        );
        void this.ceypassImport.push(switched.memberId);
        return switched.kind === 'moved_to_web'
          ? { status: 'connected', switchedTo: switched.memberId }
          : { status: 'connected' };
      }
      // The link's member has another Telegram account: one person, several
      // Telegram accounts. This one (holding nothing) becomes their wallet
      const attached = await this.switchover
        .attachTelegramWallet(userId, signIn.linkId)
        .catch((error: unknown) => {
          this.logger.error(
            `Telegram wallet attach for ${userId} failed: ${describe(error)}`,
          );
          return null;
        });
      if (attached) {
        void this.telegramLogger.notifyUser(attached.memberId, ATTACHED_DM);
        return { status: 'connected', switchedTo: attached.memberId };
      }
    }
    this.logger.warn(
      `CeyPass link ${signIn.linkId} not saved for ${userId}: ${linked}`,
    );
    if (linked === 'in_use') return this.inUse(userId, signIn.linkId);
    return {
      status: 'conflict',
      code:
        linked === 'reconnect_same_account'
          ? 'ceypass_reconnect_same_account'
          : 'ceypass_other_account',
    };
  }

  /** Which kind of "already in use", with only what the app's words need */
  private async inUse(
    userId: string,
    linkId: string,
  ): Promise<CeyPassConflict> {
    const owner = await this.userService.getUserByCeyPassLink(linkId);
    if (owner && !telegramIdOfMember(owner)) {
      return {
        status: 'conflict',
        code: 'ceypass_in_use',
        reason: 'web_account',
      };
    }
    return {
      status: 'conflict',
      code: 'ceypass_in_use',
      reason: 'other_telegram',
      telegram_username: owner?.tg_username || null,
      // Only decides whether to offer a link: don't hold the launch for a
      // slow bot (a timeout = not empty = no link)
      can_switch: await this.switchover.isEmpty(
        userId,
        CAN_SWITCH_BALANCE_TIMEOUT_MS,
      ),
    };
  }
}

function describe(error: unknown): string {
  if (error instanceof CeyPassApiError) {
    return `${error.status} ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
