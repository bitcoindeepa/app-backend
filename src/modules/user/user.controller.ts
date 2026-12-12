import {
  Controller,
  Post,
  Body,
  UseGuards,
  Get,
  Param,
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
import { CeyPassKycService } from '../ceypass/ceypass-kyc.service';
import { CeyPassApiError } from '../ceypass/ceypass-api.service';
import { telegramIdOfMember } from './member-id';
import { CurrentUser } from '../auth/user.decorator';
import { JwtPayload } from '../auth/auth.service';
import { ConditionalAuthGuard } from '../auth/conditional-auth.guard';
import { AllowWithoutCeyPass } from '../auth/ceypass-required';
import { CheckoutDetailsDto } from './dto/checkout-details.dto';
import { MemberContactService } from '../ceypass/member-contact.service';
import { SetAvatarDto } from './dto/set-avatar.dto';
import { TelegramQuestionDto } from './dto/telegram-question.dto';
import { ClaimUsernameDto, UsernameQueryDto } from './dto/claim-username.dto';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { DiditService } from '../didit/didit.service';
import { KycStatus } from './enums/kyc-status.enum';

@Controller('user')
export class UserController {
  private readonly logger = new Logger(UserController.name);

  constructor(
    private readonly userService: UserService,
    private readonly telegramLoggerService: TelegramLoggerService,
    private readonly diditService: DiditService,
    private readonly ceypassKyc: CeyPassKycService,
    private readonly memberContact: MemberContactService,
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
  @UseGuards(ConditionalAuthGuard)
  async getMe(@CurrentUser() user: JwtPayload) {
    const currentUser = await this.userService.getUserOrThrow(user.id);
    // Internal (a retired member can't sign in anyway)
    const profile: Partial<User> = { ...currentUser };
    delete profile.retired_at;
    delete profile.retired_into;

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
  @UseGuards(ConditionalAuthGuard)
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

  /** Save the user's avatar seed (the app draws the picture). Returns the profile like GET /user/me. */
  @Patch('avatar')
  @UseGuards(ConditionalAuthGuard)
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
  @UseGuards(ConditionalAuthGuard)
  async claimUsername(
    @CurrentUser() user: JwtPayload,
    @Body() body: ClaimUsernameDto,
  ) {
    await this.userService.claimUsername(user.id, body.username);
    return this.getMe(user);
  }

  @Get('exists/:telegramId')
  async checkUserExists(@Param('telegramId') telegramId: string) {
    const exists = await this.userService.telegramMemberExists(telegramId);
    return { registered: exists };
  }

  @Post('kyc/initiate')
  @UseGuards(ConditionalAuthGuard)
  async initiateKyc(@CurrentUser() user: JwtPayload) {
    const member = await this.userService.getUserOrThrow(user.id);
    if (this.ceypassKyc.isEnabled()) {
      return this.initiateCeyPassKyc(user, member);
    }
    const currentStatus = this.userService.toKycStatus(member);
    if (currentStatus.status === KycStatus.APPROVED) {
      throw new HttpException('KYC already verified', HttpStatus.BAD_REQUEST);
    }

    if (currentStatus.status === KycStatus.IN_REVIEW) {
      throw new HttpException(
        'KYC verification is under review',
        HttpStatus.BAD_REQUEST,
      );
    }

    // IN_PROGRESS can get stuck if Didit's final webhook never arrives. Resume
    // the existing session if Didit says it is still open; otherwise start a
    // new one instead of blocking the user forever.
    if (
      currentStatus.status === KycStatus.IN_PROGRESS &&
      currentStatus.session_id
    ) {
      const existing = await this.diditService
        .getSession(currentStatus.session_id)
        .catch(() => null);
      if (
        existing?.url &&
        (existing.status === 'Not Started' || existing.status === 'In Progress')
      ) {
        return { session_id: currentStatus.session_id, url: existing.url };
      }

      // Didit already finished this session but its webhook never reached
      // us. Record the result; a new session would throw away a passed (or
      // pending) verification, and Didit's retried webhook for the old
      // session would no longer find the user.
      if (existing?.status === 'Approved' || existing?.status === 'In Review') {
        await this.userService.applyDiditResult(user.id, currentStatus.status, {
          status: existing.status,
          verifiedName: existing.verifiedName,
          session_id: currentStatus.session_id,
        });
        throw new HttpException(
          existing.status === 'Approved'
            ? 'KYC already verified'
            : 'KYC verification is under review',
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    return this.telegramLoggerService.trackAction(
      '🪪 KYC started',
      user,
      async () => {
        const session = await this.diditService.createVerificationSession(
          user.id,
        );
        await this.userService.updateKycSessionId(user.id, session.session_id);
        return { session_id: session.session_id, url: session.url };
      },
    );
  }

  @Get('kyc/status')
  @UseGuards(ConditionalAuthGuard)
  async getKycStatus(@CurrentUser() user: JwtPayload) {
    if (this.ceypassKyc.isEnabled()) {
      // CeyPass runs it: its session link is the member's only, never kept here
      const member = await this.userService.getUserOrThrow(user.id);
      if (member.ceypass_link_id) {
        await this.ceypassKyc.refresh(member.id, member.ceypass_link_id);
      }
      return {
        ...(await this.userService.getKycStatus(user.id)),
        session_id: null,
        url: null,
      };
    }
    const status = await this.userService.getKycStatus(user.id);

    let url: string | null = null;

    if (status.session_id) {
      const session = await this.diditService
        .getSession(status.session_id)
        .catch(() => null);
      url = session?.url ?? null;
    }

    return {
      ...status,
      url,
    };
  }

  /**
   * KYC through CeyPass: the member must have connected CeyPass (409
   * ceypass_required: the app sends them to Connect CeyPass). Resumes their
   * unfinished CeyPass session, else starts one.
   */
  private async initiateCeyPassKyc(user: JwtPayload, member: User) {
    if (!member.ceypass_link_id) {
      throw new ConflictException({
        code: 'ceypass_required',
        message: 'Connect CeyPass to verify your identity.',
      });
    }
    const linkId = member.ceypass_link_id;
    const kyc = await this.ceypassKyc.sync(member.id, linkId).catch(() => null);
    if (kyc?.status === 'VERIFIED') {
      throw new HttpException('KYC already verified', HttpStatus.BAD_REQUEST);
    }
    if (kyc?.status === 'IN_REVIEW') {
      throw new HttpException(
        'KYC verification is under review',
        HttpStatus.BAD_REQUEST,
      );
    }
    return this.telegramLoggerService.trackAction(
      '🪪 KYC started (CeyPass)',
      user,
      async () => {
        try {
          return await this.ceypassKyc.start(member.id, linkId);
        } catch (error) {
          if (
            error instanceof CeyPassApiError &&
            error.status === 403 &&
            error.code === 'insufficient_scope'
          ) {
            // Linked before KYC was asked for: connecting again asks for it
            throw new ConflictException({
              code: 'ceypass_consent_required',
              message:
                'Allow Bitcoin Deepa on CeyPass to verify your identity.',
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
