import { KnownBrowserService } from './known-browser.service';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  GoneException,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { createHash, randomBytes } from 'crypto';
import { RedisService } from '../redis/redis.service';
import { AuthService, JwtPayload } from './auth.service';
import {
  CeyPassConnectDto,
  PasskeyLoginDto,
  TelegramAuthDto,
  TelegramMiniAppLoginDto,
  TelegramOidcAuthDto,
} from './dto/telegram-auth.dto';
import {
  UserService,
  type TelegramProfile,
  type User,
} from '../user/user.service';
import { SESSION_POLICY, SessionService } from './session.service';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from './conditional-auth.guard';
import { AuthRateLimiter, AuthRateLimitedError } from './auth-rate-limiter';
import {
  LOGIN_ATTEMPT_TTL_MS,
  LoginError,
  NEW_MEMBER_PARAM,
  safeReturnTo,
} from './login-redirect';
import {
  appOrigins,
  attemptCookieName,
  ceypassAttemptCookieName,
  ceypassConnectCookieName,
  cookieOptions,
  readCookie,
  sessionCookieName,
} from './cookies';
import { CurrentUser } from './user.decorator';
import { P2pService, type P2pLoginCredential } from '../p2p/p2p.service';
import { isP2pEnabled } from '../../common/p2p-enabled';
import { errorMessage } from '../../common/error-message';
import { PasskeyService } from '../passkey/passkey.service';
import { PasskeyUnlockedGuard } from './passkey-unlocked.guard';
import {
  CeyPassMiniAppService,
  ceypassConnectedDm,
  type CeyPassMiniAppResult,
  type CeyPassTelegramSignIn,
} from './ceypass-miniapp.service';
import {
  CeyPassApiError,
  CeyPassApiService,
} from '../ceypass/ceypass-api.service';
import { CeyPassImportService } from '../ceypass/ceypass-import.service';
import { sendConnectConfirmPage } from './connect-confirm-page';
import { AdminKeyGuard } from './admin-key.guard';
import { TelegramLinkHintService } from '../user/telegram-link-hint.service';
import { CeyPassSwitchoverService } from './ceypass-switchover.service';
import { AllowWithoutCeyPass, isCeyPassRequired } from './ceypass-required';
import { MemberWalletService } from '../member-wallet/member-wallet.service';
import { telegramWalletLabel } from '../member-wallet/member-wallet';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import {
  CeyPassConnectError,
  CeyPassDialogError,
  CeyPassOidcService,
  dialogTripOfState,
  type DialogTrip,
  codeChallengeOf,
  newCodeVerifier,
  withQueryParam,
} from './ceypass-oidc.service';
import { accountIdOf, isMemberId, telegramIdOfMember } from '../user/member-id';
import { TelegramUnlinkService } from './telegram-unlink.service';
import { CeyPassWebLoginService } from './ceypass-web-login.service';
import { liveCeyPassLink } from '../ceypass/ceypass-state';

interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
}

/** A Mini App's CeyPass connect, between POST /auth/ceypass/connect and its link */
interface MiniAppConnectTicket {
  userId: string;
  sessionId: string;
  returnTo: string;
  /**
   * Set when CeyPass took a Telegram link ticket for this connect: the PKCE
   * verifier whose challenge it was sent with (single use, 2 min, like the
   * ticket itself), so the attempt uses that challenge and asks for consent.
   */
  codeVerifier?: string;
  /** "Use a different CeyPass account": CeyPass asks who signs in */
  switchAccount?: boolean;
  /** This launch's Telegram account (checked on CeyPass once connected) */
  telegramId?: string;
  /** Asked from another Telegram wallet of theirs: renews their link only */
  sameLinkOnly?: boolean;
  /**
   * Hash of the cookie set on the webview that asked. Without it the link
   * would work in any browser: sent to somebody signed in to CeyPass, it
   * would connect their CeyPass to the sender's member, or join the two
   */
  browser: string;
  /**
   * This Telegram account's name. Without that cookie (the phone's browser,
   * or a webview that dropped it: iOS when app and API are different sites)
   * the person is first asked whether it is theirs (connect-confirm-page.ts),
   * with the same risk in mind
   */
  askIn: string;
  /** Opens in the phone's browser (`in_browser`): always asked */
  inBrowser: boolean;
}

const MINIAPP_CONNECT_TICKET_TTL_SECONDS = 120;

/**
 * Where a Mini App connect opened in the phone's browser ends (`in_browser`):
 * the app's "go back to Telegram" page, with ?ceypass=connected or
 * ?ceypass_error=<code>. That browser has no session of this member, so the
 * page they started from would only show the sign-in screen.
 */
export const MINIAPP_BROWSER_DONE_PATH = '/ceypass-connected';

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

/** What Continue on the confirm page carries: for this link and that cookie */
const confirmationOf = (ticket: string, cookie: string): string =>
  sha256(`ok.${ticket}.${cookie}`);

/** Redis key of a connect ticket: its hash, so a key list shows no live ticket */
function ticketKey(ticket: string): string {
  return `dca:ceypass-ticket:${sha256(ticket)}`;
}

interface WalletLink {
  walletLinked: boolean;
  /** Only known for a new wallet: false = the bot can't message the user */
  canMessage: boolean | null;
  /** How the bot names the wallet /init found (null: no answer) */
  accountId: string | null;
}

/** The Mini App login's wallet fields */
interface MiniAppWalletLink extends Omit<WalletLink, 'accountId'> {
  /**
   * Kept for the app: always null (the Telegram wallet isn't joined to a web
   * wallet any more; it is a wallet of its own)
   */
  /** Always null: wallets are never joined (older apps read it) */
  walletJoinError: null;
  /** Our row of this Telegram account's wallet: the session's */
  walletId: string | null;
}

/** The user app's origin: the web login returns there (APP_URL, first entry) */
const appUrl = (): string => appOrigins()[0] ?? '';

/**
 * User-app login. Each login checks its credential once, links the member's
 * bot wallet and creates a server-side session; the credential is then
 * dropped.
 * - web: Sign in with CeyPass (redirect) or a passkey (cookie); Log In with
 *   Telegram on the web was removed (its old links redirect with
 *   ?login_error=telegram_web_login_removed)
 * - Mini App: POST telegram/miniapp { initData } at launch (Bearer token)
 * Legacy JWT logins (POST telegram, telegram-oidc) answer 410 once
 * LEGACY_JWT_ISSUE=false.
 */
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly userService: UserService,
    private readonly sessions: SessionService,
    private readonly p2p: P2pService,
    private readonly rateLimiter: AuthRateLimiter,
    private readonly passkeys: PasskeyService,
    private readonly ceypass: CeyPassOidcService,
    private readonly telegramLogger: TelegramLoggerService,
    private readonly knownBrowsers: KnownBrowserService,
    private readonly ceypassMiniApp: CeyPassMiniAppService,
    private readonly redis: RedisService,
    private readonly ceypassApi: CeyPassApiService,
    private readonly switchover: CeyPassSwitchoverService,
    private readonly ceypassImport: CeyPassImportService,
    private readonly telegramLinkHint: TelegramLinkHintService,
    private readonly memberWallets: MemberWalletService,
    private readonly telegramUnlink: TelegramUnlinkService,
    private readonly ceypassWebLogin: CeyPassWebLoginService,
  ) {}

  // ---- Web: Log In with Telegram (removed) ----

  /**
   * The web is CeyPass + passkey only. An old link or bookmark to the
   * Telegram web login (or Telegram sending a browser back to it) lands on
   * the app with a code it can explain, never a 404/500.
   */
  @Get(['telegram/start', 'telegram/callback'])
  telegramWebLoginRemoved(@Res() res: Response): void {
    res.clearCookie(attemptCookieName(), cookieOptions());
    res.redirect(
      HttpStatus.FOUND,
      `${appUrl()}/?login_error=telegram_web_login_removed`,
    );
  }

  // ---- Web: Sign in with CeyPass (the shared Ceylon Cash account) ----

  /**
   * What CeyPass does here, so the app shows only what works. Public: it
   * says nothing about anyone.
   * - enabled: Sign in with CeyPass (`CEYPASS_CLIENT_ID` set)
   * - kyc: identity verification runs on CeyPass (`CEYPASS_API_KEY` too)
   * - bank_accounts: linked members add bank accounts on CeyPass (same)
   * - required: Mini App members must connect CeyPass first
   *   (whenever `enabled` and the API is on, as `kyc`; until they do,
   *   403 ceypass_required)
   * - manage_url: CeyPass's profile page, where members change their details
   *   and bank accounts (null while Sign in with CeyPass is off)
   */
  @Get('ceypass')
  ceypassStatus(): {
    enabled: boolean;
    kyc: boolean;
    bank_accounts: boolean;
    required: boolean;
    manage_url: string | null;
  } {
    const api = this.ceypassApi.isEnabled();
    const enabled = this.ceypass.isConfigured();
    return {
      enabled,
      kyc: api,
      bank_accounts: api,
      required: isCeyPassRequired(),
      manage_url: enabled ? `${this.ceypass.baseUrl()}/profile` : null,
    };
  }

  /**
   * Sends the browser to CeyPass to sign in. With `method` the login dialog
   * (a second factor is needed) or the profile box ("Show my details":
   * `details`) asked, and the browser goes back to the app with `?ceypass=`.
   */
  @Get('ceypass/start')
  async ceypassStart(
    @Query('return_to') returnTo: unknown,
    @Query('method') method: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const dialog: DialogTrip | undefined = method
      ? { detailsFor: null }
      : undefined;
    try {
      await this.rateLimiter.hit('start', clientIp(req));
      if (dialog && method === 'details') {
        const current = await this.webSession(req);
        if (!current) throw new LoginError('signed_out');
        dialog.detailsFor = current.id;
      }
      const { attempt, url } = this.ceypass.start({ returnTo, dialog });
      res.cookie(
        ceypassAttemptCookieName(),
        attempt,
        cookieOptions(LOGIN_ATTEMPT_TTL_MS),
      );
      res.redirect(HttpStatus.FOUND, url);
    } catch (error) {
      this.loginFailed(res, error, dialog);
    }
  }

  /**
   * Starts connecting CeyPass to the signed-in member. A POST, so the cookie
   * session's Origin check applies (a GET could be started by any page).
   * - Web: answers the CeyPass URL with the attempt cookie set. Connecting adds
   *   a second way into the account, so like adding a passkey it needs an
   *   unlocked web session: a stolen session cookie alone can't do it. The
   *   callback checks this browser's session again.
   * - Mini App (Bearer): answers a one-time link to
   *   /auth/ceypass/miniapp-start (2 min) that the app opens in its webview,
   *   and only there (a cookie set by this answer).
   *   The Bearer token alone isn't enough (it lives 7 days in sessionStorage):
   *   the request carries this launch's initData, signed by Telegram for the
   *   session's member and at most 15 min old, so it comes from inside their
   *   own Telegram (whose passcode is the Mini App's gate). The callback
   *   checks that session is still live.
   */
  @Post('ceypass/connect')
  @AllowWithoutCeyPass()
  @UseGuards(ConditionalAuthGuard, PasskeyUnlockedGuard)
  @HttpCode(HttpStatus.OK)
  async ceypassConnect(
    @CurrentUser() user: RequestWithUser['user'],
    @Body() body: CeyPassConnectDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ url: string }> {
    if (user.sessionKind !== 'web' && user.sessionKind !== 'miniapp') {
      throw new ForbiddenException({
        code: 'web_session_required',
        message: 'Connect CeyPass from the web app.',
      });
    }
    try {
      await this.rateLimiter.hit('start', clientIp(req));
    } catch (error) {
      if (error instanceof AuthRateLimitedError) {
        throw new HttpException(
          {
            code: 'rate_limited',
            message: 'Too many attempts. Try again in a minute.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw error;
    }
    if (!this.ceypass.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'not_configured',
        message: "CeyPass isn't available right now.",
      });
    }
    if (user.sessionKind === 'miniapp') {
      const from = await this.assertSameMiniAppUser(user.id, body.init_data);
      const base = process.env.BASE_URL?.replace(/\/$/, '');
      // The ticket lives in Redis: without it the link would always fail
      if (!base || !user.sessionId || !this.redis.isEnabled()) {
        throw new ServiceUnavailableException({
          code: 'not_configured',
          message: "CeyPass isn't available right now.",
        });
      }
      const ticket = randomBytes(24).toString('base64url');
      const browser = randomBytes(24).toString('base64url');
      const inBrowser = body.in_browser === true;
      const pending: MiniAppConnectTicket = {
        userId: user.id,
        sessionId: user.sessionId,
        returnTo: inBrowser
          ? MINIAPP_BROWSER_DONE_PATH
          : safeReturnTo(body.return_to),
        codeVerifier: await this.telegramLinkTicket(body.init_data),
        switchAccount: body.switch_account === true,
        // Checked just above (assertSameMiniAppUser)
        telegramId: this.verifiedMiniAppUser(
          body.init_data ?? '',
        ).id.toString(),
        sameLinkOnly: from === 'other_wallet',
        browser: sha256(browser),
        askIn: this.telegramNameOf(body.init_data),
        inBrowser,
      };
      await this.redis.set(ticketKey(ticket), pending, {
        ttl: MINIAPP_CONNECT_TICKET_TTL_SECONDS,
      });
      if (inBrowser) {
        // `browser=1`: an expired link still ends on the browser's done page
        return {
          url: `${base}/auth/ceypass/miniapp-start?ticket=${ticket}&browser=1`,
        };
      }
      res.cookie(
        ceypassConnectCookieName(),
        browser,
        cookieOptions(MINIAPP_CONNECT_TICKET_TTL_SECONDS * 1000),
      );
      return { url: `${base}/auth/ceypass/miniapp-start?ticket=${ticket}` };
    }
    const { attempt, url } = this.ceypass.start({
      returnTo: body.return_to,
      linkUserId: user.id,
      switchAccount: body.switch_account === true,
    });
    res.cookie(
      ceypassAttemptCookieName(),
      attempt,
      cookieOptions(LOGIN_ATTEMPT_TTL_MS),
    );
    return { url };
  }

  /**
   * The Mini App's connect link (from POST /auth/ceypass/connect), opened in
   * its webview or (`in_browser`) the phone's browser, where passkeys work:
   * takes the one-time ticket, sets the attempt cookie on this page and sends
   * it to CeyPass, like /auth/ceypass/start. The webview must be the one that
   * asked (a cookie); without it, and always in the phone's browser, the
   * person is first asked whose Telegram account this is. The callback checks the Mini App session, not a cookie.
   */
  @Get('ceypass/miniapp-start')
  async ceypassMiniAppStart(
    @Query('ticket') ticket: unknown,
    @Query('browser') inBrowser: unknown,
    @Query('ok') ok: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    try {
      await this.rateLimiter.hit('start', clientIp(req));
      const key =
        typeof ticket === 'string' && ticket.length <= 64
          ? ticketKey(ticket)
          : null;
      const cookie = readCookie(req, ceypassConnectCookieName());
      // Continue was pressed on the page below, in this browser: only a
      // holder of the cookie it set can know the answer
      const confirmed =
        !!key && !!cookie && ok === confirmationOf(ticket as string, cookie);
      const sameWebview = (t: MiniAppConnectTicket) =>
        !t.inBrowser && !!cookie && sha256(cookie) === t.browser;
      if (key && !confirmed) {
        const asked = await this.redis.get<MiniAppConnectTicket>(key);
        if (asked && !sameWebview(asked)) {
          const fresh = randomBytes(24).toString('base64url');
          res.cookie(
            ceypassConnectCookieName(),
            fresh,
            cookieOptions(MINIAPP_CONNECT_TICKET_TTL_SECONDS * 1000),
          );
          sendConnectConfirmPage(res, {
            telegram: asked.askIn,
            continueUrl: `?ticket=${ticket as string}${asked.inBrowser ? '&browser=1' : ''}&ok=${confirmationOf(ticket as string, fresh)}`,
          });
          return;
        }
      }
      const pending = key
        ? await this.redis.take<MiniAppConnectTicket>(key)
        : null;
      res.clearCookie(ceypassConnectCookieName(), cookieOptions());
      if (!pending || !(confirmed || sameWebview(pending))) {
        throw new CeyPassConnectError(
          'attempt_expired',
          inBrowser === '1' ? MINIAPP_BROWSER_DONE_PATH : '/',
        );
      }
      if (!(await this.sessions.isLive(pending.sessionId, pending.userId))) {
        throw new CeyPassConnectError('signed_out', pending.returnTo);
      }
      const { attempt, url } = this.ceypass.start({
        returnTo: pending.returnTo,
        linkUserId: pending.userId,
        linkSessionId: pending.sessionId,
        linkTelegramId: pending.telegramId ?? null,
        linkSameOnly: pending.sameLinkOnly === true,
        codeVerifier: pending.codeVerifier,
        forceConsent: !!pending.codeVerifier,
        switchAccount: pending.switchAccount === true,
      });
      res.cookie(
        ceypassAttemptCookieName(),
        attempt,
        cookieOptions(LOGIN_ATTEMPT_TTL_MS),
      );
      res.redirect(HttpStatus.FOUND, url);
    } catch (error) {
      this.loginFailed(res, error);
    }
  }

  /**
   * Members can't disconnect CeyPass: it holds their identity, contact
   * details, KYC and bank accounts. Kept so older apps get a clear answer.
   * Support can still disconnect one (admin-disconnect, below).
   */
  @Delete('ceypass')
  @UseGuards(ConditionalAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  ceypassDisconnect(): never {
    throw new ConflictException({
      code: 'ceypass_required',
      message:
        'CeyPass stays connected: it holds your details, verification and bank accounts.',
    });
  }

  /**
   * Support (x-admin-key): disconnect a member's CeyPass after checking who
   * they are (a taken-over account, next to the passkey admin-reset). Other
   * Telegram accounts that came in through it stop being their wallets. Ends
   * every session of theirs. 404 when none is connected; 409 when CeyPass is
   * their only sign-in. A member who joined on the web: `?keep=telegram` or
   * `?keep=ceypass`, after checking which of the two is really theirs (409
   * `choose_sign_in` without it).
   */
  @Post('ceypass/admin-disconnect/:userId')
  @UseGuards(AdminKeyGuard)
  @HttpCode(HttpStatus.OK)
  async ceypassAdminDisconnect(
    @Param('userId') userId: string,
    @Query('keep') keep?: string,
  ): Promise<{ sessionsEnded: number; joinedMembers: string[] }> {
    if (keep !== undefined && keep !== 'telegram' && keep !== 'ceypass') {
      throw new BadRequestException('keep must be telegram or ceypass');
    }
    const result = await this.userService.disconnectCeyPass(userId, keep);
    if (result === 'choose') {
      throw new ConflictException({
        code: 'choose_sign_in',
        message:
          'This member joined on the web, so their Telegram came in through CeyPass too. Check which is theirs, then add ?keep=telegram or ?keep=ceypass.',
      });
    }
    if (result === 'only_telegram') {
      throw new ConflictException({
        code: 'telegram_member',
        message: 'This member joined with Telegram, so that stays.',
      });
    }
    if (result === 'not_connected') {
      throw new NotFoundException('No CeyPass connected for this user');
    }
    if (result === 'only_sign_in') {
      throw new ConflictException({
        code: 'ceypass_only_sign_in',
        message: 'CeyPass is how this member signs in, so it stays connected.',
      });
    }
    const { sessionsEnded } = result;
    this.logger.warn(
      `Support disconnected ${keep === 'ceypass' ? 'Telegram' : 'CeyPass'} from user ${userId}; ${sessionsEnded} session(s) ended`,
    );
    // (nobody to tell with keep=ceypass: their Telegram is gone)
    void this.telegramLogger.notifyUser(
      userId,
      'Support disconnected CeyPass from your Bitcoin Deepa account and logged you out everywhere. Log in with Telegram to continue.',
    );
    // Members joined into this one before, with their wallets, payments and
    // plans: support checks whether those are really this person's
    const joinedMembers = await this.userService.membersJoinedInto(userId);
    return { sessionsEnded, joinedMembers };
  }

  /**
   * Support (x-admin-key): a Telegram account taken off a CeyPass account by
   * admin-disconnect is really its owner's (e.g. their second Telegram): its
   * next launch links it again
   */
  @Post('ceypass/admin-allow-telegram/:telegramId')
  @UseGuards(AdminKeyGuard)
  @HttpCode(HttpStatus.OK)
  async ceypassAdminAllowTelegram(
    @Param('telegramId') telegramId: string,
  ): Promise<{ allowed: number }> {
    if (!/^\d{1,16}$/.test(telegramId)) {
      throw new BadRequestException('Not a Telegram ID');
    }
    const allowed = await this.userService.allowCeyPassLinksOf(telegramId);
    this.logger.warn(
      `Support allowed CeyPass on Telegram ${telegramId} again (${allowed})`,
    );
    return { allowed };
  }

  /**
   * Back from CeyPass. The member is the ID token's link_id: the member
   * connected to it, else a new member without Telegram (their own account
   * ID and bot wallet). Starts a web session like the Telegram login; it is
   * locked like any other while the member has a passkey.
   */
  @Get('ceypass/callback')
  async ceypassCallback(
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Query('error') error: unknown,
    @Query('error_description') errorDescription: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const attempt = readCookie(req, ceypassAttemptCookieName());
    res.clearCookie(ceypassAttemptCookieName(), cookieOptions());
    if (error && error !== 'access_denied') {
      await this.alertCeyPassOAuthError(error, errorDescription);
    }
    // A connect goes back to where it started, whatever goes wrong after
    // CeyPass answered (e.g. the database down): not to the sign-in screen
    let connectReturnTo: string | undefined;
    // Until the attempt is opened: a trip that took too long has none
    let dialog = dialogTripOfState(state);
    try {
      await this.rateLimiter.hit('callback', clientIp(req));
      const login = await this.ceypass.callback({
        attempt,
        code,
        state,
        error,
      });
      const linkId = login.claims.link_id;
      dialog = login.dialog ?? undefined;

      if (dialog?.detailsFor) {
        // Only adds what they share with us: the session goes on as it is,
        // and someone else's CeyPass changes nothing
        const current = await this.webSession(req);
        const member =
          current?.id === dialog.detailsFor
            ? await this.userService.getUserOrThrow(current.id)
            : null;
        if (!member || liveCeyPassLink(member) !== linkId) {
          throw new LoginError('ceypass_other_account');
        }
        await this.ceypassWebLogin.detailsShared(
          member.id,
          linkId,
          login.claims.name,
        );
        res.redirect(HttpStatus.FOUND, dialogReturn(dialog, 'signed_in'));
        return;
      }

      if (login.linkUserId) {
        connectReturnTo = login.returnTo;
        let connectSession = login.linkSessionId;
        if (connectSession) {
          // From the Mini App: its session must still be live (no cookie here)
          const live = await this.sessions.isLive(
            connectSession,
            login.linkUserId,
          );
          if (!live) {
            throw new CeyPassConnectError('signed_out', login.returnTo);
          }
        } else {
          // The browser must still hold that member's session, unlocked: a
          // logout, an expiry or a lock since the connect started ends it
          const token = readCookie(req, sessionCookieName());
          const current = token ? await this.sessions.validate(token) : null;
          if (
            !current ||
            current.sessionKind !== 'web' ||
            current.id !== login.linkUserId
          ) {
            throw new CeyPassConnectError('signed_out', login.returnTo);
          }
          if (current.locked) {
            throw new CeyPassConnectError('passkey_required', login.returnTo);
          }
          connectSession = current.sessionId;
        }
        // Already connected to this CeyPass account (e.g. adding Telegram
        // back): no new way in, so no "CeyPass was connected" message
        const before = await this.userService.getUserOrThrow(login.linkUserId);
        const alreadyLinked =
          before.ceypass_link_id === linkId &&
          before.ceypass_state !== 'needs_reconnect';
        let result:
          | 'connected'
          | 'in_use'
          | 'other_account'
          | 'reconnect_same_account'
          | 'signed_out'
          | 'failed' = await this.userService
          .connectCeyPass(login.linkUserId, linkId, {
            sessionId: connectSession,
            sameLinkOnly: login.linkSameOnly,
          })
          .catch((err: unknown) => {
            this.logger.error(`CeyPass connect failed: ${errorMessage(err)}`);
            return 'failed' as const;
          });
        // The link is a web member's (no Telegram): the same person, so
        // fold the one without data into the other (ceypass-switchover)
        let memberId = login.linkUserId;
        if (result === 'in_use') {
          const switched = await this.switchover
            .resolve(login.linkUserId, linkId, {
              byMember: true,
              sessionId: connectSession,
            })
            .catch((err: unknown) => {
              this.logger.error(
                `CeyPass switchover failed: ${errorMessage(err)}`,
              );
              return { kind: 'conflict' as const };
            });
          if (
            switched.kind === 'kept_telegram' ||
            switched.kind === 'moved_to_web'
          ) {
            result = 'connected';
            memberId = switched.memberId;
          } else {
            // The link's member has another Telegram account: this one
            // becomes one of their wallets
            const attached = await this.switchover
              .attachTelegramWallet(login.linkUserId, linkId, {
                byMember: true,
                sessionId: connectSession,
              })
              .catch((err: unknown) => {
                this.logger.error(
                  `Telegram wallet attach failed: ${errorMessage(err)}`,
                );
                return null;
              });
            if (attached) {
              result = 'connected';
              memberId = attached.memberId;
            }
          }
        }
        if (result !== 'connected') {
          throw new CeyPassConnectError(
            result === 'in_use'
              ? 'ceypass_in_use'
              : result === 'other_account'
                ? 'ceypass_other_account'
                : result === 'reconnect_same_account'
                  ? 'ceypass_reconnect_same_account'
                  : result === 'signed_out'
                    ? 'signed_out'
                    : 'exchange_failed',
            login.returnTo,
          );
        }
        this.logger.log(`CeyPass connected to user ${memberId}`);
        await this.ceypassWebLogin.adoptName(memberId, login.claims.name);
        // Push what we verified for this member to CeyPass (never blocks)
        void this.ceypassImport.push(memberId);
        if (!alreadyLinked || memberId !== login.linkUserId) {
          void this.telegramLogger.notifyUser(memberId, ceypassConnectedDm());
        }
        if (memberId !== login.linkUserId && !login.linkSessionId) {
          // This browser's member was retired into the web member: carry on
          // signed in as them (the Mini App re-exchanges its initData on the
          // 401 and finds them by Telegram ID)
          const session = await this.sessions.createIf(
            (m) => Promise.resolve(m.ceypass_link_id === linkId),
            memberId,
            'web',
            { userAgent: req.header('user-agent'), ip: req.ip },
          );
          if (!session) {
            throw new CeyPassConnectError('signed_out', login.returnTo);
          }
          res.cookie(
            sessionCookieName(),
            session.token,
            cookieOptions(SESSION_POLICY.web.absoluteMs),
          );
        }
        // Connected, but their gate (this launch's Telegram account removed
        // from their CeyPass) stays while it isn't added back: unticked
        // "Link Telegram" on CeyPass's page. Say so, not "connected".
        if (
          login.linkTelegramId &&
          (await this.telegramUnlink
            .afterConnect(memberId, linkId, login.linkTelegramId)
            .catch((err: unknown) => {
              this.logger.warn(
                `CeyPass Telegram check after connect failed: ${errorMessage(err)}`,
              );
              return 'unknown' as const;
            })) === 'not_linked'
        ) {
          res.redirect(
            HttpStatus.FOUND,
            `${appUrl()}${withQueryParam(login.returnTo, 'ceypass_error', 'telegram_not_linked')}`,
          );
          return;
        }
        res.redirect(
          HttpStatus.FOUND,
          `${appUrl()}${withQueryParam(login.returnTo, 'ceypass', 'connected')}`,
        );
        return;
      }

      const { isNewMember } = await this.ceypassWebLogin.signIn(req, res, {
        linkId,
        name: login.claims.name,
      });
      if (dialog) {
        res.redirect(
          HttpStatus.FOUND,
          dialogReturn(dialog, 'signed_in', isNewMember),
        );
        return;
      }
      const returnTo = isNewMember
        ? withQueryParam(login.returnTo, NEW_MEMBER_PARAM, '1')
        : login.returnTo;
      res.redirect(HttpStatus.FOUND, `${appUrl()}${returnTo}`);
    } catch (err) {
      if (connectReturnTo !== undefined && !(err instanceof LoginError)) {
        this.logger.error(`CeyPass connect failed: ${errorMessage(err)}`);
        this.loginFailed(
          res,
          new CeyPassConnectError('exchange_failed', connectReturnTo),
        );
        return;
      }
      this.loginFailed(res, err, dialog);
    }
  }

  // ---- Web: Sign in with passkey (a member who added one in settings) ----

  /** Options for the browser's passkey prompt, with the attempt to answer */
  @Post('passkey/options')
  @HttpCode(HttpStatus.OK)
  async passkeyLoginOptions(@Req() req: Request) {
    await this.rateLimiter.hit('passkey', clientIp(req));
    return this.passkeys.loginOptions();
  }

  /**
   * Check the passkey and start a web session (cookie), like Sign in with
   * CeyPass. The session starts unlocked: the member just used their
   * passkey. No Telegram credential here, so the bot wallet link isn't
   * needed: the bot names the member by X-BDB-User with no expiry. (A
   * member without a bot wallet yet gets 403 relogin_required from wallet
   * calls, or their app wallet made on the spot.)
   */
  @Post('passkey/login')
  @HttpCode(HttpStatus.OK)
  async passkeyLogin(
    @Body() body: PasskeyLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.rateLimiter.hit('passkey', clientIp(req));
    const memberId = await this.passkeys.login(body.attempt_id, body.response);

    // This browser's previous session ends here, as with a CeyPass sign-in
    const previous = readCookie(req, sessionCookieName());
    if (previous) await this.sessions.revokeToken(previous);
    const session = await this.sessions.create(memberId, 'web', {
      userAgent: req.header('user-agent'),
      ip: req.ip,
    });
    await this.sessions.markUnlocked(session.sessionId);
    res.cookie(
      sessionCookieName(),
      session.token,
      cookieOptions(SESSION_POLICY.web.absoluteMs),
    );
    this.logger.log(`Passkey web login for user ${memberId}`);
    await this.knownBrowsers.afterWebSignIn(
      req,
      res,
      memberId,
      session.sessionId,
    );
    // `telegram_id` is the member id under its old name (the app reads it)
    return { user: { telegram_id: memberId } };
  }

  // ---- Mini App: initData exchanged once at launch ----

  @Post('telegram/miniapp')
  @HttpCode(HttpStatus.OK)
  async telegramMiniApp(
    @Body() body: TelegramMiniAppLoginDto,
    @Req() req: Request,
  ) {
    await this.rateLimiter.hit('miniapp', clientIp(req));
    const userData = this.verifiedMiniAppUser(body.initData);
    const telegramId = userData.id.toString();
    await this.rateLimiter.hit('miniappUser', telegramId);
    const profile = {
      id: telegramId,
      first_name: userData.first_name || 'Telegram User',
      last_name: userData.last_name,
      tg_username: userData.username,
    };
    let known: CeyPassTelegramSignIn | undefined;
    // This Telegram account may be another wallet of a member (one CeyPass
    // account, several Telegram accounts): sign in as that member
    let member = await this.walletHolder(telegramId);
    const viaOtherWallet = !!member;
    let isRegistered =
      !!member || (await this.userService.telegramMemberExists(telegramId));
    // Nobody with this Telegram ID: maybe a member who joined with Sign in
    // with CeyPass, or who uses another Telegram account. CeyPass says who
    if (!isRegistered && this.ceypassMiniApp.isEnabled()) {
      known = await this.ceypassMiniApp.signIn(body.initData);
      if (
        known.kind === 'signed_in' &&
        !(await this.userService.ceypassLinkRemovedFrom(
          telegramId,
          known.linkId,
        ))
      ) {
        member = await this.addTelegramToCeyPassMember(known.linkId, profile);
        isRegistered = !!member;
      }
    }
    // Finds them (by Telegram ID), else creates the Telegram member
    member ??= await this.userService.upsertTelegramUser(profile);
    const loggedIn = member;

    // The bot wallet and the CeyPass check don't depend on each other
    const [walletLink, ceypassResult] = await Promise.all([
      this.linkMiniAppWallet(
        loggedIn,
        profile,
        body.initData,
        body.referral_code ?? null,
      ),
      // Nothing here may fail the login
      this.ceypassMiniApp
        .afterLogin(loggedIn.id, body.initData, known, {
          telegramId,
          viaOtherWallet,
        })
        .catch((error: unknown): CeyPassMiniAppResult => {
          this.logger.warn(
            `CeyPass check after Mini App login failed for ${loggedIn.id}: ${errorMessage(error)}`,
          );
          return { status: 'unavailable' };
        }),
    ]);
    let link = walletLink;
    const { switchedTo, ...ceypass } = ceypassResult;
    if (switchedTo) {
      // A switchover moved this Telegram account to the member it is (or
      // made it one of their wallets)
      member = (await this.userService.getUserById(switchedTo)) ?? member;
      isRegistered = true;
      link = await this.linkMiniAppWallet(member, profile, body.initData, null);
    }
    // Opened from the web "Link your Telegram wallet" step: tell that web
    // member when this Telegram account is linked to another CeyPass account
    await this.telegramLinkHint.afterMiniAppLogin(
      new URLSearchParams(body.initData).get('start_param') ?? undefined,
      member.id,
    );
    // The session works with this Telegram account's wallet, for good
    const { walletId, ...walletFields } = link;
    const session = await this.sessions.createIf(
      // This Telegram account is still theirs (support may have just taken
      // another one than their own off them)
      async (m, trx) =>
        telegramIdOfMember(m) === telegramId ||
        (await this.memberWallets.telegramWallet(telegramId, trx))?.user_id ===
          m.id,
      member.id,
      'miniapp',
      { userAgent: req.header('user-agent'), ip: req.ip },
      walletId,
    );
    if (!session) {
      throw new UnauthorizedException('Open the app again to continue.');
    }
    this.logger.log(`Mini App login for user ${member.id}`);

    return {
      token: session.token,
      expiresAt: session.idleExpiresAt.toISOString(),
      absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
      // The member id under its old name (the app reads `telegram_id`)
      user: { telegram_id: member.id },
      isRegistered,
      ...walletFields,
      ceypass,
    };
  }

  /**
   * The member this Telegram account is a wallet of, when it isn't their
   * own Telegram ID (another Telegram account of the same CeyPass account,
   * attached before); undefined otherwise (the usual Telegram lookup finds
   * them and refreshes their profile).
   */
  private async walletHolder(telegramId: string): Promise<User | undefined> {
    const wallet = await this.memberWallets.telegramWallet(telegramId);
    if (!wallet) return undefined;
    const holder = await this.userService.getUserById(wallet.user_id);
    if (!holder || holder.retired_at) return undefined;
    return telegramIdOfMember(holder) === telegramId ? undefined : holder;
  }

  /**
   * A Telegram account nobody here has, that CeyPass says is link
   * `linkId`'s (CeyPass verified it is theirs):
   * - "Telegram added to a web member": that member has no Telegram (joined
   *   with Sign in with CeyPass). Their Telegram ID is saved on them.
   * - they have another Telegram account: this one becomes another of their
   *   wallets.
   * Returns that member; undefined when the link is nobody's (or it
   * couldn't be saved).
   */
  private async addTelegramToCeyPassMember(
    linkId: string,
    profile: TelegramProfile,
  ): Promise<User | undefined> {
    const owner = await this.userService.getUserByCeyPassLink(linkId);
    if (!owner) return undefined;
    if (!telegramIdOfMember(owner)) {
      if (!(await this.userService.attachTelegram(owner.id, profile))) {
        return undefined;
      }
      this.logger.log(
        `Telegram ${profile.id} added to member ${owner.id} (CeyPass link ${linkId})`,
      );
      return (await this.userService.getUserById(owner.id)) ?? owner;
    }
    const wallet = await this.memberWallets.attachTelegram(
      owner.id,
      profile.id,
      telegramWalletLabel(profile.tg_username),
      linkId,
    );
    if (!wallet) return undefined;
    this.logger.log(
      `Telegram ${profile.id} added to member ${owner.id} as a wallet (CeyPass link ${linkId})`,
    );
    void this.telegramLogger.notifyUser(
      owner.id,
      "Another Telegram account linked to your CeyPass account was added to Bitcoin Deepa as a wallet. If this wasn't you, contact support.",
    );
    return owner;
  }

  /**
   * The Mini App's wallet: the bot's wallet of this Telegram account, made
   * or found by /init with the initData (never blocks login: walletLinked
   * false), and our row for it, which the session works with. Wallets are
   * kept apart: a member who joined on the web gets a second wallet here
   * (no join into their web wallet any more). A Telegram account the bot
   * joined to their web wallet before (/init names it by that wallet's
   * account ID) keeps using that web wallet.
   */
  private async linkMiniAppWallet(
    member: User,
    profile: TelegramProfile,
    initData: string,
    referralCode: string | null,
  ): Promise<MiniAppWalletLink> {
    const link = await this.linkWallet(
      member.id,
      { kind: 'initData', value: initData },
      referralCode,
    );
    const wallet = await this.miniAppWallet(member, profile, link.accountId);
    return {
      walletLinked: link.walletLinked,
      canMessage: link.canMessage,
      // Nothing is joined any more (kept for the app)
      walletJoinError: null,
      walletId: wallet?.id ?? null,
    };
  }

  private async miniAppWallet(
    member: User,
    profile: TelegramProfile,
    botAccountId: string | null,
  ) {
    const telegramId = profile.id;
    const web = await this.memberWallets.webWalletOf(member.id);
    if (web) {
      // A Telegram account the bot joined to the web wallet before
      if (botAccountId && botAccountId === web.app_account_id) return web;
      // The bot didn't answer, and we have no wallet of this Telegram account
      // yet: it may be one the bot joined to the web wallet. Don't guess, or
      // the app would show one wallet for the other: the next launch knows
      if (
        !botAccountId &&
        !(await this.memberWallets.telegramWallet(telegramId))
      ) {
        return undefined;
      }
    }
    return this.memberWallets.attachTelegram(
      member.id,
      telegramId,
      telegramWalletLabel(profile.tg_username),
    );
  }

  // ---- Session ----

  @Get('me')
  @AllowWithoutCeyPass()
  @UseGuards(ConditionalAuthGuard)
  me(@CurrentUser() user: RequestWithUser['user']) {
    // A CeyPass import push that never got a final answer is tried again
    // (hourly, never waited for)
    if (isMemberId(user.id)) void this.ceypassImport.retryPending(user.id);
    return {
      user: {
        // The member id. `telegram_id` is its old name, kept because the app
        // reads it; for a member without Telegram it is their account ID.
        id: user.id,
        telegram_id: user.id,
        // null for the ENABLE_AUTH=false mock user (not a member ID)
        account_id: isMemberId(user.id) ? accountIdOf(user.id) : null,
        username: user.username ?? null,
      },
      session: { kind: user.sessionKind ?? 'legacy' },
    };
  }

  /** Revokes this session (this device); the second path is the profile box's */
  @Post(['logout', 'ceypass/logout'])
  @AllowWithoutCeyPass()
  @UseGuards(ConditionalAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @CurrentUser() user: RequestWithUser['user'],
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    if (user.sessionId) await this.sessions.revoke(user.sessionId);
    res.clearCookie(sessionCookieName(), cookieOptions());
  }

  /** Revokes every session of the user (all devices) */
  @Post('logout-all')
  @AllowWithoutCeyPass()
  @UseGuards(ConditionalAuthGuard)
  @HttpCode(HttpStatus.OK)
  async logoutAll(
    @CurrentUser() user: RequestWithUser['user'],
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ revoked: number }> {
    const revoked = await this.sessions.revokeAllForUser(user.id);
    res.clearCookie(sessionCookieName(), cookieOptions());
    this.logger.log(`User ${user.id} logged out of ${revoked} session(s)`);
    return { revoked };
  }

  // ---- Legacy JWT logins (until LEGACY_JWT_ISSUE=false, then 410) ----

  @Post('telegram')
  validateTelegramAuth(@Body() body: TelegramAuthDto) {
    this.assertLegacyIssuing();
    // The old app exchanged initData up to 1 h old for a 7-day JWT
    const userData = this.verifiedMiniAppUser(body.initData, 60 * 60);
    return this.legacyLogin(
      userData.id.toString(),
      userData.username,
      userData.first_name,
      userData.last_name,
    );
  }

  @Post('telegram-oidc')
  async validateTelegramOidcAuth(@Body() body: TelegramOidcAuthDto) {
    this.assertLegacyIssuing();
    const clientId = process.env.TELEGRAM_OIDC_CLIENT_ID;
    if (!clientId || !body?.id_token) {
      throw new UnauthorizedException('Invalid Telegram login data');
    }
    const claims = await this.authService.verifyTelegramOidcIdToken(
      body.id_token,
      clientId,
    );
    return this.legacyLogin(
      claims.id,
      claims.preferred_username,
      claims.given_name || claims.name,
      claims.family_name,
    );
  }

  // ---- helpers ----

  /**
   * A Mini App connect: this launch's initData, for the session's member
   * (their `telegram_id`, never `user.id`, which is their account ID)
   */
  /**
   * Before a Mini App connect: asks CeyPass to offer linking this Telegram
   * account (this launch's initData, already checked) on its consent screen.
   * Answers the PKCE verifier the ticket is bound to, or undefined when
   * CeyPass's API isn't set up or said no (`identity_in_use`, no answer, ...):
   * the connect then goes on exactly as without it.
   */
  private async telegramLinkTicket(
    initData: string | undefined,
  ): Promise<string | undefined> {
    if (!initData || !this.ceypassApi.isEnabled()) return undefined;
    const codeVerifier = newCodeVerifier();
    try {
      await this.ceypassApi.telegramLinkTicket(
        initData,
        codeChallengeOf(codeVerifier),
      );
      return codeVerifier;
    } catch (error) {
      const code =
        error instanceof CeyPassApiError
          ? `${error.status} ${error.code}`
          : errorMessage(error);
      // An account already on another CeyPass account is expected: debug only
      if (error instanceof CeyPassApiError && error.status === 409) {
        this.logger.debug(`No Telegram link ticket: ${code}`);
      } else {
        this.logger.warn(`No Telegram link ticket: ${code}`);
      }
      return undefined;
    }
  }

  /** The Telegram account of this (already checked) launch, for the person */
  private telegramNameOf(initData?: string): string {
    const user = this.verifiedMiniAppUser(initData ?? '');
    // A name can be anything; the ID next to it can't
    return user.username
      ? `@${user.username}`
      : `${user.first_name ?? 'Telegram'} (Telegram ID ${user.id})`;
  }

  private async assertSameMiniAppUser(
    userId: string,
    initData?: string,
  ): Promise<'own' | 'other_wallet'> {
    let telegramId: string | null = null;
    try {
      if (initData)
        telegramId = this.verifiedMiniAppUser(initData).id.toString();
    } catch {
      telegramId = null;
    }
    const member = telegramId
      ? await this.userService.getUserById(userId)
      : undefined;
    if (telegramId && member) {
      if (telegramIdOfMember(member) === telegramId) return 'own';
      // Another of their wallets may only renew the link they have
      // (connectCeyPass, sameLinkOnly): without one there is nothing to renew
      if (
        member.ceypass_link_id &&
        (await this.memberWallets.telegramWallet(telegramId))?.user_id ===
          member.id
      ) {
        return 'other_wallet';
      }
    }
    // Never 401: that signs the app out
    throw new ForbiddenException({
      code: 'miniapp_reopen_required',
      message: 'Close and reopen the app, then try again.',
    });
  }

  private verifiedMiniAppUser(
    initData: string,
    maxAgeSeconds?: number,
  ): TelegramUser {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      this.logger.error('Bot token not configured - authentication failed');
      throw new UnauthorizedException('Bot token not configured');
    }
    if (
      !this.authService.verifyTelegramMiniAppInitData(
        initData,
        botToken,
        maxAgeSeconds,
      )
    ) {
      throw new UnauthorizedException('Invalid Telegram init data');
    }
    const raw = this.authService.parseTelegramInitData(initData)?.user;
    try {
      const user = raw ? (JSON.parse(raw) as TelegramUser) : null;
      if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) {
        throw new Error('no user id');
      }
      return user;
    } catch {
      throw new UnauthorizedException('Invalid user data in init data');
    }
  }

  /**
   * Link the user on the bot with the credential we just verified, so later
   * P2P calls can name them with X-BDB-User. A bot outage must not block
   * login: the session is still created, and wallet calls answer
   * relogin_required until a later login links them.
   */
  private async linkWallet(
    memberId: string,
    credential: P2pLoginCredential,
    referralCode: string | null,
  ): Promise<WalletLink> {
    if (!isP2pEnabled()) {
      return { walletLinked: false, canMessage: null, accountId: null };
    }
    try {
      const result = await this.p2p.init(
        memberId,
        credential,
        referralCode ? { referral_code: referralCode } : {},
      );
      return {
        walletLinked: true,
        canMessage:
          typeof result.body.can_message === 'boolean'
            ? result.body.can_message
            : null,
        accountId:
          typeof result.body.account_id === 'string'
            ? result.body.account_id
            : null,
      };
    } catch (error) {
      this.logger.warn(
        `Login for ${memberId}: bot /init failed, wallet not linked (${errorMessage(error)})`,
      );
      return { walletLinked: false, canMessage: null, accountId: null };
    }
  }

  /**
   * CeyPass sent the browser back with an OAuth error other than the member
   * saying no (invalid_scope, unauthorized_client, server_error, ...): our
   * client setup or CeyPass itself, so every sign-in fails until fixed. The
   * member sees `ceypass_unavailable`; ops get an alert (at most hourly).
   */
  private async alertCeyPassOAuthError(
    error: unknown,
    description: unknown,
  ): Promise<void> {
    const text = (value: unknown) =>
      typeof value === 'string' ? value.slice(0, 300) : String(value);
    this.logger.warn(
      `CeyPass refused the sign-in: ${text(error)}${description ? ` (${text(description)})` : ''}`,
    );
    try {
      if (
        await this.redis.setIfAbsent('dca:alert:ceypass-oauth-error', 60 * 60)
      ) {
        await this.telegramLogger.logAlert(
          'CeyPass',
          'CeyPass refused a sign-in or connect with an OAuth error: every CeyPass sign-in may be failing. Check the CeyPass client (scopes, redirect URI, client ID). (Reported at most hourly.)',
          {
            level: 'config',
            title: 'Sign-in refused',
            fields: [
              ['Error', text(error), 'code'],
              ['Description', description ? text(description) : '-'],
            ],
          },
        );
      }
    } catch (alertError) {
      this.logger.warn(
        `CeyPass OAuth error alert failed: ${errorMessage(alertError)}`,
      );
    }
  }

  /** This browser's live web session */
  private async webSession(req: Request) {
    const token = readCookie(req, sessionCookieName());
    const current = token ? await this.sessions.validate(token) : null;
    return current?.sessionKind === 'web' ? current : null;
  }

  private loginFailed(
    res: Response,
    error: unknown,
    dialog?: DialogTrip,
  ): void {
    const trip = error instanceof CeyPassDialogError ? error.trip : dialog;
    if (trip) {
      const denied = error instanceof LoginError && error.code === 'cancelled';
      if (!denied) {
        this.logger.warn(`CeyPass dialog trip failed: ${errorMessage(error)}`);
      }
      res.redirect(
        HttpStatus.FOUND,
        dialogReturn(trip, denied ? 'denied' : 'failed'),
      );
      return;
    }
    // Signed out: back to the sign-in screen, the settings page would bounce
    // there (the browser's done page says it instead)
    if (
      error instanceof CeyPassConnectError &&
      (error.code !== 'signed_out' ||
        error.returnTo === MINIAPP_BROWSER_DONE_PATH)
    ) {
      res.redirect(
        HttpStatus.FOUND,
        `${appUrl()}${withQueryParam(error.returnTo, 'ceypass_error', error.code)}`,
      );
      return;
    }
    const code =
      error instanceof LoginError
        ? error.code
        : error instanceof AuthRateLimitedError
          ? 'rate_limited'
          : 'exchange_failed';
    if (
      !(error instanceof LoginError || error instanceof AuthRateLimitedError)
    ) {
      this.logger.error(`Web login failed: ${errorMessage(error)}`);
    }
    res.redirect(
      HttpStatus.FOUND,
      `${appUrl()}/?login_error=${encodeURIComponent(code)}`,
    );
  }

  private assertLegacyIssuing(): void {
    if (process.env.LEGACY_JWT_ISSUE === 'false') {
      throw new GoneException({
        code: 'login_moved',
        message: 'Please update the app and log in again.',
      });
    }
  }

  private async legacyLogin(
    telegramId: string,
    username: string | undefined,
    firstName: string | undefined,
    lastName: string | undefined,
  ) {
    // Another wallet of a member: only the Mini App signs in as that member.
    // This token can't be ended before its 7 days, so it would outlive support
    // taking the account off them
    if (await this.walletHolder(telegramId)) {
      throw new UnauthorizedException(
        'Open Bitcoin Deepa from Telegram to continue.',
      );
    }
    const isRegistered =
      await this.userService.telegramMemberExists(telegramId);
    const member = await this.userService.upsertTelegramUser({
      id: telegramId,
      first_name: firstName || 'Telegram User',
      last_name: lastName,
      tg_username: username,
    });
    const payload: JwtPayload = { id: member.id, username };
    return {
      token: this.authService.generateJwt(payload),
      // The member id under its old name
      user: { telegram_id: member.id, username },
      isRegistered,
    };
  }
}

/** Back to the page with the login dialog, or the one with the profile box */
const dialogReturn = (
  trip: DialogTrip,
  result: 'signed_in' | 'denied' | 'failed',
  isNewMember = false,
): string => {
  const page = trip.detailsFor ? '/dashboard/profile' : '/';
  const path = withQueryParam(page, 'ceypass', result);
  return `${appUrl()}${isNewMember ? withQueryParam(path, NEW_MEMBER_PARAM, '1') : path}`;
};

const clientIp = (req: Request): string => req.ip ?? 'unknown';
