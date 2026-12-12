import { Module, forwardRef } from '@nestjs/common';
import { KnexModule } from '../knex/knex.module';
import { DiditModule } from '../didit/didit.module';
import { StorageModule } from '../storage/storage.module';
import { TelegramLoggerModule } from '../telegram-logger/telegram-logger.module';
import { CeyPassApiService } from './ceypass-api.service';
import { CeyPassEventsService } from './ceypass-events.service';
import { CeyPassKycService } from './ceypass-kyc.service';
import { CeyPassImportService } from './ceypass-import.service';
import { MemberContactService } from './member-contact.service';
import { CeyPassWebhookController } from './ceypass-webhook.controller';

/** CeyPass's server API (Mini App sign-in, KYC, bank accounts) and its webhook */
@Module({
  imports: [
    KnexModule,
    // DiditModule → UserModule → this module
    forwardRef(() => DiditModule),
    StorageModule,
    TelegramLoggerModule,
  ],
  providers: [
    CeyPassApiService,
    CeyPassKycService,
    CeyPassEventsService,
    CeyPassImportService,
    MemberContactService,
  ],
  controllers: [CeyPassWebhookController],
  exports: [
    CeyPassApiService,
    CeyPassKycService,
    CeyPassEventsService,
    CeyPassImportService,
    MemberContactService,
  ],
})
export class CeyPassModule {}
