import { Module, forwardRef } from '@nestjs/common';
import { UserService } from './user.service';
import { KycExpiryReminderService } from './kyc-expiry-reminder.service';
import { UserController } from './user.controller';
import { AuthModule } from '../auth/auth.module';
import { KnexModule } from '../knex/knex.module';
import { TelegramLoggerModule } from '../telegram-logger/telegram-logger.module';
import { DiditModule } from '../didit/didit.module';
import { LarkModule } from '../lark/lark.module';
import { CeyPassModule } from '../ceypass/ceypass.module';
import { TelegramLinkHintService } from './telegram-link-hint.service';

@Module({
  imports: [
    forwardRef(() => AuthModule),
    KnexModule,
    TelegramLoggerModule,
    LarkModule,
    // CeyPassModule → DiditModule → this module
    forwardRef(() => CeyPassModule),
    forwardRef(() => DiditModule),
  ],
  providers: [UserService, TelegramLinkHintService, KycExpiryReminderService],
  exports: [UserService, TelegramLinkHintService],
  controllers: [UserController],
})
export class UserModule {}
