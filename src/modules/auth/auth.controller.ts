import {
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
  safeReturnTo,
} from './login-redirect';
import {
  appOrigins,
  attemptCookieName,
  ceypassAttemptCookieName,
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
  type CeyPassMiniAppResult,
  type CeyPassTelegramSignIn,
} from './ceypass-miniapp.service';
import {
  CeyPassApiError,
  CeyPassApiService,
} from '../ceypass/ceypass-api.service';
import { CeyPassImportService } from '../ceypass/ceypass-import.service';
import { AdminKeyGuard } from './admin-key.guard';
import { CeyPassSwitchoverService } from './ceypass-switchover.service';
import { AllowWithoutCeyPass, isCeyPassRequired } from './ceypass-required';
import { type WalletJoinError, walletJoinErrorOf } from './wallet-join-error';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import {
  CeyPassConnectError,
  CeyPassOidcService,
  codeChallengeOf,
  newCodeVerifier,
  withQueryParam,
} from './ceypass-oidc.service';
import {
  accountIdOf,
  isAppAccountId,
  isMemberId,
  telegramIdOfMember,
} from '../user/member-id';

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
}

const MINIAPP_CONNECT_TICKET_TTL_SECONDS = 120;

/** Redis key of a connect ticket: its hash, so a key list shows no live ticket */
function ticketKey(ticket: string): string {
  return `dca:ceypass-ticket:${createHash('sha256').update(ticket).digest('hex')}`;
}

interface WalletLink {
  walletLinked: boolean;
  /** Only known for a new wallet: false = the bot can't message the user */
  canMessage: boolean | null;
}

/** The Mini App login's wallet fields */
interface MiniAppWalletLink extends WalletLink {
  /**
   * Why joining the Telegram wallet to this member's app wallet was refused
   * (the bot's code, or `unavailable`); null when no join was tried or it
   * worked
   */
  walletJoinError: WalletJoinError | null;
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
    private readonly ceypassMiniApp: CeyPassMiniAppService,
    private readonly redis: RedisService,
    private readonly ceypassApi: CeyPassApiService,
    private readonly switchover: CeyPassSwitchoverService,
    private readonly ceypassImport: CeyPassImportService,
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
   */
  @Get('ceypass')
  ceypassStatus(): {
    enabled: boolean;
    kyc: boolean;
    bank_accounts: boolean;
    required: boolean;
  } {
    const api = this.ceypassApi.isEnabled();
    return {
      enabled: this.ceypass.isConfigured(),
      kyc: api,
      bank_accounts: api,
      required: isCeyPassRequired(),
    };
  }

  /** Sends the browser to CeyPass to sign in */
  @Get('ceypass/start')
  async ceypassStart(
    @Query('return_to') returnTo: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    try {
      await this.rateLimiter.hit('start', clientIp(req));
      const { attempt, url } = this.ceypass.start({ returnTo });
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
   * Starts connecting CeyPass to the signed-in member. A POST, so the cookie
   * session's Origin check applies (a GET could be started by any page).
   * - Web: answers the CeyPass URL with the attempt cookie set. Connecting adds
   *   a second way into the account, so like adding a passkey it needs an
   *   unlocked web session: a stolen session cookie alone can't do it. The
   *   callback checks this browser's session again.
   * - Mini App (Bearer, no cookies): answers a one-time link to
   *   /auth/ceypass/miniapp-start (2 min) that the app opens in its webview.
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
      await this.assertSameMiniAppUser(user.id, body.init_data);
      const base = process.env.BASE_URL?.replace(/\/$/, '');
      // The ticket lives in Redis: without it the link would always fail
      if (!base || !user.sessionId || !this.redis.isEnabled()) {
        throw new ServiceUnavailableException({
          code: 'not_configured',
          message: "CeyPass isn't available right now.",
        });
      }
      const ticket = randomBytes(24).toString('base64url');
      const pending: MiniAppConnectTicket = {
        userId: user.id,
        sessionId: user.sessionId,
        returnTo: safeReturnTo(body.return_to),
        codeVerifier: await this.telegramLinkTicket(body.init_data),
      };
      await this.redis.set(ticketKey(ticket), pending, {
        ttl: MINIAPP_CONNECT_TICKET_TTL_SECONDS,
      });
      return { url: `${base}/auth/ceypass/miniapp-start?ticket=${ticket}` };
    }
    const { attempt, url } = this.ceypass.start({
      returnTo: body.return_to,
      linkUserId: user.id,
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
   * its webview: takes the one-time ticket, sets the attempt cookie on this
   * page and sends it to CeyPass, like /auth/ceypass/start.
   */
  @Get('ceypass/miniapp-start')
  async ceypassMiniAppStart(
    @Query('ticket') ticket: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    try {
      await this.rateLimiter.hit('start', clientIp(req));
      const pending =
        typeof ticket === 'string' && ticket.length <= 64
          ? await this.redis.take<MiniAppConnectTicket>(ticketKey(ticket))
          : null;
      if (!pending) {
        throw new CeyPassConnectError('attempt_expired', '/');
      }
      if (!(await this.sessions.isLive(pending.sessionId, pending.userId))) {
        throw new CeyPassConnectError('signed_out', pending.returnTo);
      }
      const { attempt, url } = this.ceypass.start({
        returnTo: pending.returnTo,
        linkUserId: pending.userId,
        linkSessionId: pending.sessionId,
        codeVerifier: pending.codeVerifier,
        forceConsent: !!pending.codeVerifier,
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
   * Disconnects CeyPass from the member (unlocked web session, like adding or
   * removing a passkey) and ends their other sessions: one CeyPass opened
   * mustn't outlive it (the usual reason is "that isn't my CeyPass"). Refused
   * for a member without Telegram, for whom CeyPass is the way in.
   */
  @Delete('ceypass')
  @UseGuards(ConditionalAuthGuard, PasskeyUnlockedGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async ceypassDisconnect(
    @CurrentUser() user: RequestWithUser['user'],
  ): Promise<void> {
    const result = await this.userService.disconnectCeyPass(user.id);
    if (result === 'only_sign_in') {
      throw new ConflictException({
        code: 'ceypass_only_sign_in',
        message: 'CeyPass is how you sign in, so it stays connected.',
      });
    }
    if (result === 'disconnected') {
      const ended = await this.sessions.revokeOtherSessions(
        user.id,
        user.sessionId,
      );
      this.logger.log(
        `CeyPass disconnected from user ${user.id}; ${ended} other session(s) ended`,
      );
      void this.telegramLogger.notifyUser(
        user.id,
        "CeyPass was disconnected from your Bitcoin Deepa account, and you were logged out on your other devices. If this wasn't you, contact support.",
      );
    }
  }

  /**
   * Support (x-admin-key): disconnect a member's CeyPass after checking who
   * they are (a taken-over account, next to the passkey admin-reset). Ends
   * every session of theirs. 404 when none is connected; 409 when CeyPass is
   * their only sign-in.
   */
  @Post('ceypass/admin-disconnect/:userId')
  @UseGuards(AdminKeyGuard)
  @HttpCode(HttpStatus.OK)
  async ceypassAdminDisconnect(
    @Param('userId') userId: string,
  ): Promise<{ sessionsEnded: number }> {
    const result = await this.userService.disconnectCeyPass(userId);
    if (result === 'not_connected') {
      throw new NotFoundException('No CeyPass connected for this user');
    }
    if (result === 'only_sign_in') {
      throw new ConflictException({
        code: 'ceypass_only_sign_in',
        message: 'CeyPass is how this member signs in, so it stays connected.',
      });
    }
    const sessionsEnded = await this.sessions.revokeAllForUser(userId);
    this.logger.warn(
      `Support disconnected CeyPass from user ${userId}; ${sessionsEnded} session(s) ended`,
    );
    void this.telegramLogger.notifyUser(
      userId,
      'Support disconnected CeyPass from your Bitcoin Deepa account and logged you out everywhere. Log in with Telegram to continue.',
    );
    return { sessionsEnded };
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
    try {
      await this.rateLimiter.hit('callback', clientIp(req));
      const login = await this.ceypass.callback({
        attempt,
        code,
        state,
        error,
      });
      const linkId = login.claims.link_id;

      if (login.linkUserId) {
        if (login.linkSessionId) {
          // From the Mini App: its session must still be live (no cookie here)
          const live = await this.sessions.isLive(
            login.linkSessionId,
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
        }
        let result: 'connected' | 'in_use' | 'other_account' | 'failed' =
          await this.userService
            .connectCeyPass(login.linkUserId, linkId)
            .catch((err: unknown) => {
              this.logger.error(`CeyPass connect failed: ${errorMessage(err)}`);
              return 'failed' as const;
            });
        // The link is a web member's (no Telegram): the same person, so
        // fold the one without data into the other (ceypass-switchover)
        let memberId = login.linkUserId;
        if (result === 'in_use') {
          const switched = await this.switchover
            .resolve(login.linkUserId, linkId)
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
          }
        }
        if (result !== 'connected') {
          throw new CeyPassConnectError(
            result === 'in_use'
              ? 'ceypass_in_use'
              : result === 'other_account'
                ? 'ceypass_other_account'
                : 'exchange_failed',
            login.returnTo,
          );
        }
        this.logger.log(`CeyPass connected to user ${memberId}`);
        await this.adoptCeyPassName(memberId, login.claims.name);
        // Push what we verified for this member to CeyPass (never blocks)
        void this.ceypassImport.push(memberId);
        void this.telegramLogger.notifyUser(
          memberId,
          "CeyPass was connected to your Bitcoin Deepa account, so it can now sign you in. If this wasn't you, disconnect it in Settings and contact support.",
        );
        if (memberId !== login.linkUserId && !login.linkSessionId) {
          // This browser's member was retired into the web member: carry on
          // signed in as them (the Mini App re-exchanges its initData on the
          // 401 and finds them by Telegram ID)
          const session = await this.sessions.create(memberId, 'web', {
            userAgent: req.header('user-agent'),
            ip: req.ip,
          });
          res.cookie(
            sessionCookieName(),
            session.token,
            cookieOptions(SESSION_POLICY.web.absoluteMs),
          );
        }
        res.redirect(
          HttpStatus.FOUND,
          `${appUrl()}${withQueryParam(login.returnTo, 'ceypass', 'connected')}`,
        );
        return;
      }

      let member = await this.userService.getUserByCeyPassLink(linkId);
      if (!member) {
        member = await this.userService.createCeyPassMember({
          linkId,
          name: login.claims.name,
        });
        // Push what we verified for this member to CeyPass (never blocks)
        void this.ceypassImport.push(member.id);
      }
      await this.adoptCeyPassName(member.id, login.claims.name);
      // A member without Telegram has an app wallet (v4 account ID); a
      // Telegram member's wallet comes from /init at their Telegram login
      if (!telegramIdOfMember(member) && isAppAccountId(member.id)) {
        await this.ensureAppWallet(member.id);
      }

      // This browser's previous session ends here, as with a CeyPass sign-in
      const previous = readCookie(req, sessionCookieName());
      if (previous) await this.sessions.revokeToken(previous);
      const session = await this.sessions.create(member.id, 'web', {
        userAgent: req.header('user-agent'),
        ip: req.ip,
      });
      res.cookie(
        sessionCookieName(),
        session.token,
        cookieOptions(SESSION_POLICY.web.absoluteMs),
      );
      this.logger.log(`CeyPass web login for user ${member.id}`);
      res.redirect(HttpStatus.FOUND, `${appUrl()}${login.returnTo}`);
    } catch (err) {
      this.loginFailed(res, err);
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
    let isRegistered = await this.userService.telegramMemberExists(telegramId);
    // Nobody with this Telegram ID: maybe a member who joined with Sign in
    // with CeyPass, now opening the Mini App. CeyPass says who it is
    if (!isRegistered && this.ceypassMiniApp.isEnabled()) {
      known = await this.ceypassMiniApp.signIn(body.initData);
      if (known.kind === 'signed_in') {
        isRegistered = await this.addTelegramToWebMember(known.linkId, profile);
      }
    }
    // Finds them (by Telegram ID), else creates the Telegram member
    let member = await this.userService.upsertTelegramUser(profile);

    // The bot wallet and the CeyPass check don't depend on each other
    const [walletLink, ceypassResult] = await Promise.all([
      this.linkMiniAppWallet(member, body.initData, body.referral_code ?? null),
      // Nothing here may fail the login
      this.ceypassMiniApp
        .afterLogin(member.id, body.initData, known)
        .catch((error: unknown): CeyPassMiniAppResult => {
          this.logger.warn(
            `CeyPass check after Mini App login failed for ${member.id}: ${errorMessage(error)}`,
          );
          return { status: 'unavailable' };
        }),
    ]);
    let link = walletLink;
    const { switchedTo, ...ceypass } = ceypassResult;
    if (switchedTo) {
      // A switchover moved this Telegram account to the web member it is
      member = (await this.userService.getUserById(switchedTo)) ?? member;
      isRegistered = true;
      link = await this.linkMiniAppWallet(member, body.initData, null);
    }
    const session = await this.sessions.create(member.id, 'miniapp', {
      userAgent: req.header('user-agent'),
      ip: req.ip,
    });
    this.logger.log(`Mini App login for user ${member.id}`);

    return {
      token: session.token,
      expiresAt: session.idleExpiresAt.toISOString(),
      absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
      // The member id under its old name (the app reads `telegram_id`)
      user: { telegram_id: member.id },
      isRegistered,
      ...link,
      ceypass,
    };
  }

  /**
   * "Telegram added to a web member": CeyPass's link for this Telegram
   * account is a member without Telegram (joined with Sign in with CeyPass).
   * Saves the Telegram ID on them, so this login is theirs. False when the
   * link is nobody's, or its member already has Telegram.
   */
  private async addTelegramToWebMember(
    linkId: string,
    profile: TelegramProfile,
  ): Promise<boolean> {
    const web = await this.userService.getUserByCeyPassLink(linkId);
    if (!web || telegramIdOfMember(web)) return false;
    const added = await this.userService.attachTelegram(web.id, profile);
    if (added) {
      this.logger.log(
        `Telegram ${profile.id} added to member ${web.id} (CeyPass link ${linkId})`,
      );
    }
    return added;
  }

  /**
   * The Mini App's wallet call. A member whose account ID is an app wallet
   * (v4: joined without Telegram) gets their Telegram account joined to it
   * (POST /api/v1/wallet/telegram; idempotent, so every launch retries an
   * unfinished join); everyone else /init. Never blocks login: a refused
   * join is answered as `walletJoinError`.
   */
  private async linkMiniAppWallet(
    member: User,
    initData: string,
    referralCode: string | null,
  ): Promise<MiniAppWalletLink> {
    const memberId = member.id;
    // The stored account ID decides, never one derived from telegram_id: a
    // web member keeps their v4 account ID after Telegram is added
    const accountId = member.account_id ?? member.id;
    if (!isAppAccountId(accountId)) {
      const link = await this.linkWallet(
        memberId,
        { kind: 'initData', value: initData },
        referralCode,
      );
      return { ...link, walletJoinError: null };
    }
    if (!isP2pEnabled()) {
      return { walletLinked: false, canMessage: null, walletJoinError: null };
    }
    try {
      const result = await this.p2p.joinTelegramWallet(accountId, initData);
      this.logger.log(
        `Telegram wallet joined to ${accountId} (moved ${describeValue(result.body.moved_sats, '0')} sats, retired ${describeValue(result.body.retired_account_id, 'none')})`,
      );
      return { walletLinked: true, canMessage: null, walletJoinError: null };
    } catch (error) {
      // 409 telegram_wallet_busy, sender_not_allowed, an older bot's 404, no
      // answer...: the next launch tries again. Every launch of such a member
      // fails the same way until it's fixed, so each reason is a warning at
      // most hourly (Redis; every time without it), else debug.
      const reason = describeHttpError(error);
      const message = `Login for ${memberId}: bot wallet join failed, tried again next launch (${reason})`;
      const key = `dca:warn:wallet-join:${reason.replace(/[^\w-]+/g, '_').slice(0, 80)}`;
      if (await this.redis.setIfAbsent(key, 60 * 60)) {
        this.logger.warn(`${message} (this reason logged at most hourly)`);
      } else {
        this.logger.debug(message);
      }
      // The app tells the member how to finish linking (a pot to empty, ...)
      return {
        walletLinked: false,
        canMessage: null,
        walletJoinError: walletJoinErrorOf(error),
      };
    }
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

  /** Revokes this session (this device) */
  @Post('logout')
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

  /** The CeyPass name for a member still on the default one; never fails a login */
  private async adoptCeyPassName(memberId: string, name?: string) {
    await this.userService.adoptCeyPassName(memberId, name).catch((err) => {
      this.logger.warn(
        `CeyPass name not saved for ${memberId}: ${errorMessage(err)}`,
      );
    });
  }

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

  private async assertSameMiniAppUser(
    userId: string,
    initData?: string,
  ): Promise<void> {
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
    // Never 401: that signs the app out
    if (!telegramId || !member || telegramIdOfMember(member) !== telegramId) {
      throw new ForbiddenException({
        code: 'miniapp_reopen_required',
        message: 'Close and reopen the app, then try again.',
      });
    }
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
    if (!isP2pEnabled()) return { walletLinked: false, canMessage: null };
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
      };
    } catch (error) {
      this.logger.warn(
        `Login for ${memberId}: bot /init failed, wallet not linked (${errorMessage(error)})`,
      );
      return { walletLinked: false, canMessage: null };
    }
  }

  /**
   * The bot wallet of a member without Telegram (safe to repeat). Best
   * effort like linkWallet: an outage or a bot with app wallets off doesn't
   * block sign-in; wallet calls fail until a later sign-in creates it.
   */
  private async ensureAppWallet(accountId: string): Promise<boolean> {
    if (!isP2pEnabled()) return false;
    try {
      await this.p2p.createAppWallet(accountId);
      return true;
    } catch (error) {
      this.logger.warn(
        `CeyPass login for ${accountId}: bot wallet not created (${errorMessage(error)})`,
      );
      return false;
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

  private loginFailed(res: Response, error: unknown): void {
    // Signed out: back to the sign-in screen, the settings page would bounce there
    if (error instanceof CeyPassConnectError && error.code !== 'signed_out') {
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

const clientIp = (req: Request): string => req.ip ?? 'unknown';

/** For logs: a bot answer's field */
const describeValue = (value: unknown, none: string): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : none;

/** For logs: an HttpException's code (the bot's refusal), else the message */
function describeHttpError(error: unknown): string {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    const code =
      body && typeof body === 'object' && 'code' in body
        ? String((body as { code: unknown }).code)
        : '';
    return `${error.getStatus()} ${code}`.trim();
  }
  return errorMessage(error);
}
