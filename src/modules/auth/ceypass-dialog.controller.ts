import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { errorMessage } from '../../common/error-message';
import {
  CeyPassApiError,
  CeyPassApiService,
} from '../ceypass/ceypass-api.service';
import { liveCeyPassLink } from '../ceypass/ceypass-state';
import { UserService } from '../user/user.service';
import { AuthRateLimiter, AuthRateLimitedError } from './auth-rate-limiter';
import {
  CeyPassOidcService,
  ceypassDialogScopes,
} from './ceypass-oidc.service';
import { CeyPassDialogErrorFilter } from './ceypass-dialog-error.filter';
import { CeyPassWebLoginService } from './ceypass-web-login.service';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from './conditional-auth.guard';
import {
  appOrigins,
  ceypassDialogCookieName,
  cookieOptions,
  readCookie,
} from './cookies';
import { CeyPassCodeDto, CeyPassEmailDto } from './dto/telegram-auth.dto';
import { LOGIN_ATTEMPT_TTL_MS } from './login-redirect';
import { CurrentUser } from './user.decorator';

/** The dialog's step in progress, kept only in its sealed HttpOnly cookie */
interface DialogStep {
  /** A code was sent: CeyPass's token for it */
  loginToken?: string;
  /** Logged in, and asked to Allow: CeyPass's token for that, and for what */
  consent?: { token: string; memberId: string; scopes: string[] };
  expiresAt: number;
}

const STEP_PURPOSE = 'ceypass_dialog.v1';

/**
 * CeyPass's login dialog and profile box (`@ceypass/sdk/browser`) on the web
 * app's own pages. `<ceypass-sign-in>` calls email, code and allow;
 * `<ceypass-profile>` calls profile. Their `start` and `logout` are in
 * AuthController. Errors are in the shape those read:
 * `{ error, attempts_left?, retry_after? }`.
 */
@Controller('auth/ceypass')
@UseFilters(CeyPassDialogErrorFilter)
export class CeyPassDialogController {
  private readonly logger = new Logger(CeyPassDialogController.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly ceypass: CeyPassOidcService,
    private readonly webLogin: CeyPassWebLoginService,
    private readonly userService: UserService,
    private readonly rateLimiter: AuthRateLimiter,
  ) {}

  /** Emails a code that works only for a login here */
  @Post('email')
  @HttpCode(HttpStatus.OK)
  async email(
    @Body() body: CeyPassEmailDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    assertFromApp(req);
    return this.answer(async () => {
      await this.rateLimiter.hit('ceypassEmail', req.ip ?? 'unknown');
      const loginToken = await this.api.startEmailLogin(body.email);
      this.keep(res, { loginToken });
      return { ok: true };
    });
  }

  /**
   * Checks the code and signs the member in, like the redirect sign-in.
   * Typing it lets us know who they are and nothing more, so what we don't
   * see yet is asked next (`allow`), in the dialog. Only when CeyPass trusts
   * us to show that step ourselves (it answers a consent token).
   */
  @Post('code')
  @HttpCode(HttpStatus.OK)
  async code(
    @Body() body: CeyPassCodeDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ allow?: string[]; new_member: boolean }> {
    assertFromApp(req);
    return this.answer(async () => {
      await this.rateLimiter.hit('ceypassCode', req.ip ?? 'unknown');
      const loginToken = this.step(req)?.loginToken;
      if (!loginToken) throw dialogError(404, 'login_not_found');
      const login = await this.api.verifyEmailLogin(loginToken, body.code);
      const { memberId, isNewMember } = await this.webLogin.signIn(req, res, {
        linkId: login.linkId,
      });
      const missing = ceypassDialogScopes().filter(
        (scope) => !login.scopes.includes(scope),
      );
      if (!login.consentToken || missing.length === 0) {
        res.clearCookie(ceypassDialogCookieName(), cookieOptions());
        return { new_member: isNewMember };
      }
      this.keep(res, {
        consent: { token: login.consentToken, memberId, scopes: missing },
      });
      return { allow: missing, new_member: isNewMember };
    });
  }

  /** They pressed Allow in the dialog, right after logging in */
  @Post('allow')
  @UseGuards(ConditionalAuthGuard)
  @HttpCode(HttpStatus.OK)
  async allow(
    @CurrentUser() user: RequestWithUser['user'],
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    return this.answer(async () => {
      const consent = this.step(req)?.consent;
      // Someone else signed in on this browser since
      if (!consent || consent.memberId !== user.id) {
        throw dialogError(404, 'consent_token_not_found');
      }
      await this.api.grantConsent(consent.token, consent.scopes);
      res.clearCookie(ceypassDialogCookieName(), cookieOptions());
      const member = await this.userService.getUserOrThrow(user.id);
      const linkId = liveCeyPassLink(member);
      if (linkId) {
        // Allowed already: the name not read now is taken at a later sign-in
        const shared = await this.api.getUser(linkId).catch(() => null);
        await this.webLogin.detailsShared(
          user.id,
          linkId,
          shared?.name ?? undefined,
        );
      }
      return { ok: true };
    });
  }

  /** What the profile box shows: only what the member lets us see */
  @Get('profile')
  @UseGuards(ConditionalAuthGuard)
  @Header('Cache-Control', 'no-store')
  async profile(@CurrentUser() user: RequestWithUser['user']) {
    return this.answer(async () => {
      const member = await this.userService.getUserOrThrow(user.id);
      const linkId = liveCeyPassLink(member);
      if (!linkId) throw dialogError(409, 'ceypass_required');
      const [profile, kyc] = await Promise.all([
        this.api.getUser(linkId),
        this.api.getKyc(linkId).catch((error: unknown) => {
          if (
            error instanceof CeyPassApiError &&
            error.code === 'insufficient_scope'
          ) {
            return null;
          }
          throw error;
        }),
      ]);
      return {
        name: profile.name,
        email: profile.email,
        picture: profile.picture,
        id_verified: kyc?.status === 'VERIFIED',
        // Offers "Show my details", which asks on CeyPass
        can_ask: !profile.sharesProfile || !kyc,
      };
    });
  }

  private keep(res: Response, step: Omit<DialogStep, 'expiresAt'>): void {
    res.cookie(
      ceypassDialogCookieName(),
      this.ceypass.seal(
        { ...step, expiresAt: Date.now() + LOGIN_ATTEMPT_TTL_MS },
        STEP_PURPOSE,
      ),
      cookieOptions(LOGIN_ATTEMPT_TTL_MS),
    );
  }

  private step(req: Request): DialogStep | null {
    const step = this.ceypass.unseal(
      readCookie(req, ceypassDialogCookieName()),
      STEP_PURPOSE,
    ) as DialogStep | null;
    return step && step.expiresAt > Date.now() ? step : null;
  }

  /** Runs a step, with its failure in the shape the dialog reads */
  private async answer<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof AuthRateLimitedError) {
        throw dialogError(429, 'rate_limited', { retry_after: 60 });
      }
      if (error instanceof HttpException) throw error;
      // The person's own mistake or limit; the rest (our key, no answer, a
      // CeyPass error) is never theirs to fix. Never 401: the app signs out
      if (
        error instanceof CeyPassApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 401
      ) {
        const { attempts_left, retry_after } = error.details;
        throw dialogError(error.status, error.code, {
          attempts_left,
          retry_after,
        });
      }
      this.logger.error(`CeyPass dialog step failed: ${errorMessage(error)}`);
      throw dialogError(502, 'ceypass_unavailable');
    }
  }
}

const dialogError = (
  status: number,
  error: string,
  details: Record<string, unknown> = {},
) => new HttpException({ error, ...details }, status);

/** No session yet to check the Origin of: another site may not start a login */
function assertFromApp(req: Request): void {
  const origin = req.header('origin');
  if (!origin || !appOrigins().includes(origin)) {
    throw new ForbiddenException('Invalid origin');
  }
}
