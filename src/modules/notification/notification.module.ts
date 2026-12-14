import { Global, Module } from '@nestjs/common';
import { InboxService } from './inbox.service';
import { PushService } from './push.service';

/**
 * Push delivery and the inbox, for any module to notify a member
 * (InboxService). Global, so the settlement, KYC, bank account and sell
 * modules use it without an import cycle through AuthModule.
 */
@Global()
@Module({
  providers: [PushService, InboxService],
  exports: [PushService, InboxService],
})
export class NotificationModule {}
