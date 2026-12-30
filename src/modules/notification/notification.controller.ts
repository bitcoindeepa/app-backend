import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from '../auth/conditional-auth.guard';
import { SessionRequiredGuard } from '../auth/session-required.guard';
import { CurrentUser } from '../auth/user.decorator';
import { RedisService } from '../redis/redis.service';
import {
  MarkReadDto,
  NotificationListQueryDto,
  PushEndpointDto,
  RegisterPushDto,
  UpdatePushDto,
} from './dto/notification.dto';
import { InboxService } from './inbox.service';
import { PushService } from './push.service';

type RequestUser = RequestWithUser['user'];

/** Seconds between two test pushes for one member */
const TEST_PUSH_GAP_SECONDS = 20;

/**
 * Web Push registration for the web/PWA app (like CeyFi's /ceyfi/push) and
 * the member's notification inbox. Writes need a real session (a legacy JWT
 * gets 403 relogin_required).
 */
@Controller()
@UseGuards(ConditionalAuthGuard)
export class NotificationController {
  constructor(
    private readonly push: PushService,
    private readonly inbox: InboxService,
    private readonly redis: RedisService,
  ) {}

  /** `key` is null when push isn't configured on this server: the app then hides the switch */
  @Get('push/key')
  key() {
    return { key: this.push.publicKey() };
  }

  /**
   * Register this device (upsert by endpoint; the app calls it on every
   * start). Returns its category switches. An endpoint registered to another
   * member moves here with every category on.
   */
  @Post('push')
  @UseGuards(SessionRequiredGuard)
  @HttpCode(HttpStatus.OK)
  register(@CurrentUser() user: RequestUser, @Body() dto: RegisterPushDto) {
    // The device follows this session: pushes stop when it ends
    if (!user.sessionId) {
      throw new ForbiddenException({
        code: 'relogin_required',
        message: 'Log in again to turn on notifications',
      });
    }
    return this.push.subscribe(user.id, user.sessionId, dto);
  }

  /** Turn categories on or off for this device */
  @Patch('push')
  @UseGuards(SessionRequiredGuard)
  update(@CurrentUser() user: RequestUser, @Body() dto: UpdatePushDto) {
    return this.push.updateCategories(user.id, dto.endpoint, {
      MONEY: dto.money,
      ACCOUNT: dto.account,
    });
  }

  /**
   * Stop push to this device (sign-out, or switched off). Idempotent. A POST,
   * not DELETE with a body: some proxies drop a DELETE's body.
   */
  @Post('push/remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@CurrentUser() user: RequestUser, @Body() dto: PushEndpointDto) {
    await this.push.unsubscribe(user.id, dto.endpoint);
  }

  /** A sample notification to this device */
  @Post('push/test')
  @UseGuards(SessionRequiredGuard)
  @HttpCode(HttpStatus.OK)
  async test(@CurrentUser() user: RequestUser, @Body() dto: PushEndpointDto) {
    if (
      !(await this.redis.setIfAbsent(
        `dca:push:test:${user.id}`,
        TEST_PUSH_GAP_SECONDS,
      ))
    ) {
      throw new HttpException(
        {
          code: 'rate_limited',
          message: 'Wait a few seconds before sending another test',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return this.push.sendTest(user.id, dto.endpoint);
  }

  /** The member's notifications, newest first, with the unread count */
  @Get('notifications')
  list(
    @CurrentUser() user: RequestUser,
    @Query() query: NotificationListQueryDto,
  ) {
    return this.inbox.list(user.id, query.before, query.limit ?? 20);
  }

  /** Mark some (or, without ids, all) read; returns the unread count left */
  @Post('notifications/read')
  @HttpCode(HttpStatus.OK)
  markRead(@CurrentUser() user: RequestUser, @Body() dto: MarkReadDto) {
    return this.inbox.markRead(user.id, dto.ids);
  }
}
