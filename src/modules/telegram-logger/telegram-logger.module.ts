import { Module } from '@nestjs/common';
import { TelegramLoggerService } from './telegram-logger.service';
import { UserIdentityService } from './user-identity.service';

@Module({
  providers: [TelegramLoggerService, UserIdentityService],
  exports: [TelegramLoggerService],
})
export class TelegramLoggerModule {}
