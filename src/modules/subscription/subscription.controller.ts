import {
  Controller,
  Get,
  NotFoundException,
  UseGuards,
  Post,
  Body,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { SubscriptionService } from './subscription.service';
import { SubscriptionDetails } from '../../models/subscription';
import {
  ConditionalAuthGuard,
  type RequestWithUser,
} from '../auth/conditional-auth.guard';
import { requireWallet } from '../member-wallet/member-wallet';
import { PaysIntoWallet, WalletGuard } from '../member-wallet/wallet.guard';
import { KycVerifiedGuard } from '../auth/kyc-verified.guard';
import { CurrentUser } from '../auth/user.decorator';
import { JwtPayload } from '../auth/auth.service';
import { PayHereService } from '../payhere/payhere.service';
import { PackageService } from '../package/package.service';
import { MemberContactService } from '../ceypass/member-contact.service';
import { UserService } from '../user/user.service';
import { randomUUID } from 'crypto';
import { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import { PayHereLinkDto } from './dto/payhere-link.dto';
import { AllowWithoutCeyPass } from '../auth/ceypass-required';

@Controller('subscription')
export class SubscriptionController {
  private readonly logger = new Logger(SubscriptionController.name);

  constructor(
    private readonly subscriptionService: SubscriptionService,
    private readonly packageService: PackageService,
    private readonly userService: UserService,
    private readonly memberContact: MemberContactService,
    private readonly payHereService: PayHereService,
    private readonly telegramLoggerService: TelegramLoggerService,
  ) {}

  @Get('current')
  @UseGuards(ConditionalAuthGuard)
  @AllowWithoutCeyPass()
  async getCurrentSubscription(
    @CurrentUser() user: JwtPayload,
  ): Promise<SubscriptionDetails> {
    // Read-only: not logged to the ops group (page loads drown real actions)
    const subscription =
      await this.subscriptionService.getCurrentSubscriptionDetailsForUser(
        user.id,
      );
    if (!subscription) {
      throw new NotFoundException('Subscription not found');
    }
    return subscription;
  }

  @Post('payhere-link')
  @UseGuards(ConditionalAuthGuard, WalletGuard, KycVerifiedGuard)
  @PaysIntoWallet()
  async getPayHereLink(
    @CurrentUser() user: RequestWithUser['user'],
    @Body() body: PayHereLinkDto,
  ): Promise<{ link: string }> {
    // The plan pays into the request's wallet, for good (409 wallet_required
    // without one)
    const walletId = requireWallet(user)?.id;
    this.payHereService.checkoutUrls(); // 503 before storing an order nobody can pay
    return this.telegramLoggerService.trackAction(
      body.switch ? '🛒 Plan switch checkout link' : '🛒 Plan checkout link',
      user,
      async () => {
        const existingSubscription =
          await this.subscriptionService.getCurrentSubscriptionForUser(user.id);
        // A member has one plan at a time. With `switch`, the active plan is
        // retired by the webhook once this checkout's first payment succeeds.
        const replaces = existingSubscription?.is_active
          ? existingSubscription
          : undefined;
        if (replaces && !body.switch) {
          throw new ConflictException(
            'User already has an active subscription',
          );
        }
        if (replaces && replaces.package_id === body.package_id) {
          throw new ConflictException('User is already on this plan');
        }

        const _package = await this.packageService.getPackageById(
          body.package_id,
        );
        if (!_package) {
          throw new NotFoundException('Package not found');
        }

        const _user = await this.userService.getUserOrThrow(user.id);
        // 409 checkout_details_required: the app asks for them and tries again
        const contact = await this.memberContact.forCheckout(_user);

        const orderId = randomUUID();
        await this.subscriptionService.createPayHereOrder(
          orderId,
          user.id,
          _package.id,
          replaces?.payhere_sub_id,
          walletId,
        );
        const link = this.payHereService.getLink({
          user_id: user.id,
          package_id: _package.id,
          order_id: orderId,
          amount: String(_package.amount),
          currency: _package.currency,
          first_name: contact.first_name,
          last_name: contact.last_name,
          email: contact.email,
          phone: contact.phone,
          address: contact.address,
          city: contact.city,
          country: contact.country,
          items: _package.name,
          recurrence: _package.frequency === 'weekly' ? '1 Week' : '1 Month',
          duration: 'Forever',
          type: 'checkout',
        });

        this.logger.log(
          `Payment link generated for user ${user.id}, package ${_package.name} (${_package.amount} ${_package.currency}), order ${orderId}${replaces ? `, replacing ${replaces.payhere_sub_id}` : ''}`,
        );
        return { link };
      },
    );
  }

  @Post('cancel')
  @UseGuards(ConditionalAuthGuard)
  @AllowWithoutCeyPass()
  async cancelCurrentSubscription(@CurrentUser() user: JwtPayload) {
    return this.telegramLoggerService.trackAction(
      '📅 Subscription cancelled',
      user,
      async (logMessage) => {
        const subscription =
          await this.subscriptionService.getCurrentSubscriptionForUser(user.id);
        if (!subscription?.is_active) {
          throw new NotFoundException('Subscription not found');
        }

        await this.telegramLoggerService.appendToMessage(
          logMessage,
          `Subscription: #SUB${subscription.payhere_sub_id}`,
        );
        await this.subscriptionService.cancelPayHereSubscription(
          subscription.payhere_sub_id,
        );

        this.logger.log(
          `Subscription ${subscription.payhere_sub_id} cancelled for user ${user.id}`,
        );
        return { message: 'Subscription cancelled successfully' };
      },
    );
  }
}
