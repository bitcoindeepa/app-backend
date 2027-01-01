import {
  Controller,
  Post,
  Body,
  UseGuards,
  Get,
  Patch,
  Query,
  Put,
  GoneException,
  BadRequestException,
  HttpException,
  HttpStatus,
  ConflictException,
  ServiceUnavailableException,
  HttpCode,
  Logger,
} from '@nestjs/common';
import { UserService, type User } from './user.service';
import {
  CeyPassKycService,
  isOutOfKycCredit,
} from '../ceypass/ceypass-kyc.service';
import { CeyPassApiError } from '../ceypass/ceypass-api.service';
import { liveCeyPassLink } from '../ceypass/ceypass-state';
import { telegramIdOfMember } from './member-id';
import { CurrentUser } from '../auth/user.decorator';
import { JwtPayload } from '../auth/auth.service';
import { ConditionalAuthGuard } from '../auth/conditional-auth.guard';
import { AllowWithoutCeyPass } from '../auth/ceypass-required';
import { CheckoutDetailsDto } from './dto/checkout-details.dto';
import { KycInitiateDto } from './dto/kyc-initiate.dto';
import { MemberContactService } from '../ceypass/member-contact.service';
import { SetAvatarDto } from './dto/set-avatar.dto';
import { TelegramQuestionDto } from './dto/telegram-question.dto';
import { ClaimUsernameDto, UsernameQueryDto } from './dto/claim-username.dto';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { KycStatus } from './enums/kyc-status.enum';
import { TelegramLinkHintService } from './telegram-link-hint.service';
import type { RequestWithUser } from '../auth/conditional-auth.guard';
import { requestWallet, walletView } from '../member-wallet/member-wallet';
import { ReadsWallet, WalletGuard } from '../member-wallet/wallet.guard';

@Controller('user')
export class UserController {
  private readonly logger = new Logger(UserController.name);

  constructor(
    private readonly userService: UserService,
    private readonly telegramLoggerService: TelegramLoggerService,
    private readonly ceypassKyc: CeyPassKycService,
    private readonly memberContact: MemberContactService,
    private readonly telegramLinkHint: TelegramLinkHintService,
  ) {}

  /**
   * The old profile form. Name, email and address live in CeyPass now, and
   * the phone is asked for at checkout (PUT /user/checkout-details), so this
   * saves nothing: 410 for older apps.
   */
  @Post()
  @UseGuards(ConditionalAuthGuard)
  updateProfile(): never {
    throw new GoneException({
      code: 'profile_managed_by_ceypass',
      message:
        'Your details are managed in CeyPass. Bitcoin Deepa asks for anything else at checkout.',
    });
  }

  /**
   * The checkout step: a PayHere checkout answered 409
   * `checkout_details_required` with `missing`; the app asks for the phone
   * and/or address, saves them here, then tries the checkout again. Returns
   * what is still missing (`email` = confirm it on CeyPass).
   */
  @Put('checkout-details')
  @UseGuards(ConditionalAuthGuard)
  async saveCheckoutDetails(
    @CurrentUser() user: JwtPayload,
    @Body() body: CheckoutDetailsDto,
  ) {
    if (!body.address !== !body.city) {
      throw new BadRequestException('Give the address and city together');
    }
    await this.userService.getUserOrThrow(user.id);
    await this.userService.saveCheckoutDetails(user.id, body);
    const member = await this.userService.getUserOrThrow(user.id);
    const contact = await this.memberContact.contactFor(member);
    return { missing: contact.missing };
  }

  @Get('me')
  @AllowWithoutCeyPass()
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  async getMe(@CurrentUser() user: RequestWithUser['user']) {
    const wallet = requestWallet(user);
    const currentUser = await this.userService.getUserOrThrow(user.id);
    // Internal (a retired member can't sign in anyway)
    const profile: Partial<User> = { ...currentUser };
    // Their name and email on CeyPass, read live. The name falls back to our
    // copy; the email never does (it may be an old one): null instead
    const ceypass = await this.memberContact.profileFor(currentUser);
    if (ceypass?.name) Object.assign(profile, ceypass.name);
    if (this.memberContact.isOn()) profile.email = ceypass?.email ?? null;
    if (this.ceypassKyc.isEnabled()) {
      // KYC is CeyPass's: same fields, read live (never the stored copies).
      // The profile loads even while CeyPass can't be read (the app needs
      // it to show anything): then the KYC fields are null, never old ones
      const kyc = await this.ceypassKyc.kycFor(currentUser).catch(() => null);
      Object.assign(profile, {
        kyc_status: kyc?.status ?? null,
        kyc_verified_at: kyc?.verified_at ?? null,
        kyc_rejection_reason: kyc?.rejection_reason ?? null,
        kyc_full_name: kyc?.full_name ?? null,
        kyc_session_id: null,
        kyc_provider: 'ceypass',
      });
    }
    delete profile.retired_at;
    delete profile.retired_into;
    // The web "Link your Telegram wallet" step's launch ended on a Telegram
    // account linked to another CeyPass account (see TelegramLinkHintService)
    const telegramLink = await this.telegramLinkHint
      .hintFor(currentUser)
      .catch(() => null);

    return {
      ...profile,
      // Rows from before the column have none until the next login: an
      // old-shape id is the Telegram ID, so null only means "no Telegram"
      telegram_id: telegramIdOfMember(currentUser),
      // 'pending': ask whether they also use Telegram (POST
      // /user/telegram-question answers it); never asked once they have it
      telegram_question:
        currentUser.telegram_question === 'pending' &&
        !telegramIdOfMember(currentUser)
          ? 'pending'
          : null,
      telegram_link: telegramLink,
      // 'none': a web member without a wallet yet: the app shows "Set up
      // your wallet" (Link Telegram, or Use a web wallet) and money actions
      // answer 409 wallet_required. `wallet`: the one this request works
      // with (the Mini App's Telegram account, or the web tab's X-Wallet-Id,
      // else the member's first wallet)
      wallet_status: wallet === null ? 'none' : 'ready',
      wallet: wallet ? walletView(wallet) : null,
      // Kept for older apps: there is no profile form any more (CeyPass
      // holds the details; the checkout asks for anything missing)
      is_profile_complete: true,
    };
  }

  /**
   * The answer to "do you also use Telegram?" (asked of members who joined
   * with Sign in with CeyPass). Either answer clears the question. Returns
   * the profile like GET /user/me.
   */
  @Post('telegram-question')
  // Answers /user/me, which shows the request's wallet
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  // Answers /user/me; moves no sats, so the Mini App's web wallet may be picked
  @ReadsWallet()
  @HttpCode(HttpStatus.OK)
  async answerTelegramQuestion(
    @CurrentUser() user: JwtPayload,
    @Body() body: TelegramQuestionDto,
  ) {
    await this.userService.getUserOrThrow(user.id);
    await this.userService.answerTelegramQuestion(user.id);
    this.logger.log(
      `Member ${user.id} answered the Telegram question: ${body.answer}`,
    );
    return this.getMe(user);
  }

  /**
   * Web only: a one-time Mini App start param for the "Link your Telegram
   * wallet" step (30 min). The launch it opens tells this member when their
   * Telegram account is linked to another CeyPass account (`telegram_link`
   * in GET /user/me). `start_param` is null once the member has Telegram.
   */
  @Post('telegram-link-ticket')
  @UseGuards(ConditionalAuthGuard)
  @HttpCode(HttpStatus.OK)
  async telegramLinkTicket(@CurrentUser() user: RequestWithUser['user']) {
    if (user.sessionKind !== 'web') {
      throw new BadRequestException({
        code: 'web_only',
        message: 'Only on the web.',
      });
    }
    if (!this.telegramLinkHint.isEnabled()) return { start_param: null };
    const member = await this.userService.getUserOrThrow(user.id);
    return { start_param: await this.telegramLinkHint.startParamFor(member) };
  }

  /** Save the user's avatar seed (the app draws the picture). Returns the profile like GET /user/me. */
  @Patch('avatar')
  // Answers /user/me, which shows the request's wallet
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  // Answers /user/me; moves no sats, so the Mini App's web wallet may be picked
  @ReadsWallet()
  async setAvatar(@CurrentUser() user: JwtPayload, @Body() body: SetAvatarDto) {
    await this.userService.getUserOrThrow(user.id);
    await this.userService.setAvatarSeed(user.id, body.seed);
    return this.getMe(user);
  }

  /** Whether a username can be claimed, and if not why (for the hint while typing) */
  @Get('username/availability')
  @UseGuards(ConditionalAuthGuard)
  async usernameAvailability(@Query() query: UsernameQueryDto) {
    const reason = await this.userService.usernameUnavailableReason(
      query.username,
    );
    return { username: query.username, available: !reason, reason };
  }

  /** Claim the user's Bitcoin Deepa @username (once, permanent). Returns the profile like GET /user/me. */
  @Post('username')
  // Answers /user/me, which shows the request's wallet
  @UseGuards(ConditionalAuthGuard, WalletGuard)
  // Answers /user/me; moves no sats, so the Mini App's web wallet may be picked
  @ReadsWallet()
  async claimUsername(
    @CurrentUser() user: JwtPayload,
    @Body() body: ClaimUsernameDto,
  ) {
    await this.userService.claimUsername(user.id, body.username);
    return this.getMe(user);
  }

  /**
   * Start (or resume) identity verification: only on CeyPass. Bitcoin
   * Deepa's own Didit start is off: while CeyPass isn't set up this answers
   * 410 `kyc_moved_to_ceypass`.
   */
  @Post('kyc/initiate')
  @UseGuards(ConditionalAuthGuard)
  async initiateKyc(
    @CurrentUser() user: JwtPayload,
    @Body() body: KycInitiateDto,
  ) {
    const member = await this.userService.getUserOrThrow(user.id);
    if (!this.ceypassKyc.isEnabled()) {
      throw new GoneException({
        code: 'kyc_moved_to_ceypass',
        message: 'Identity verification runs on CeyPass.',
      });
    }
    return this.initiateCeyPassKyc(user, member, body?.returnTo);
  }

  /** `{ status, verified_at, rejection_reason, session_id, url }`, read live from CeyPass */
  @Get('kyc/status')
  @UseGuards(ConditionalAuthGuard)
  async getKycStatus(@CurrentUser() user: JwtPayload) {
    // CeyPass's session link is the member's only, never kept here
    return {
      ...(await this.userService.getKycStatus(user.id)),
      session_id: null,
      url: null,
    };
  }

  /**
   * KYC through CeyPass: the member must have connected CeyPass (409
   * ceypass_required: the app sends them to Connect CeyPass). Resumes their
   * unfinished CeyPass session, else starts one.
   */
  private async initiateCeyPassKyc(
    user: JwtPayload,
    member: User,
    returnTo?: string,
  ) {
    const linkId = liveCeyPassLink(member);
    if (!linkId) {
      throw new ConflictException({
        code: 'ceypass_required',
        message: 'Connect CeyPass to verify your identity.',
      });
    }
    const kyc = await this.ceypassKyc.kycFor(member).catch(() => null);
    if (kyc?.status === KycStatus.APPROVED) {
      throw new HttpException('KYC already verified', HttpStatus.BAD_REQUEST);
    }
    if (kyc?.status === KycStatus.IN_REVIEW) {
      throw new HttpException(
        'KYC verification is under review',
        HttpStatus.BAD_REQUEST,
      );
    }
    // CeyPass would start one anyway, and we would never see the result
    if (kyc?.not_shared) throw consentRequired();
    return this.telegramLoggerService.trackAction(
      '🪪 KYC started (CeyPass)',
      user,
      async () => {
        try {
          return await this.ceypassKyc.start(linkId, returnTo);
        } catch (error) {
          if (
            error instanceof CeyPassApiError &&
            error.status === 403 &&
            error.code === 'insufficient_scope'
          ) {
            throw consentRequired();
          }
          if (
            error instanceof CeyPassApiError &&
            error.code === 'already_verified'
          ) {
            throw new HttpException(
              'KYC already verified',
              HttpStatus.BAD_REQUEST,
            );
          }
          if (isOutOfKycCredit(error)) {
            // Ours to fix (support was alerted), not the member's
            throw new ServiceUnavailableException({
              code: 'kyc_paused',
              message:
                'Identity verification is paused for a short while. Please try again later.',
            });
          }
          throw new ServiceUnavailableException({
            code: 'ceypass_unavailable',
            message: 'Verification is not available right now. Try again soon.',
          });
        }
      },
    );
  }
}

/**
 * They don't share their verification with us (linked before it was asked
 * for, or Not now in the login dialog): connecting again asks for it
 */
const consentRequired = () =>
  new ConflictException({
    code: 'ceypass_consent_required',
    message: 'Allow Bitcoin Deepa on CeyPass to verify your identity.',
  });
