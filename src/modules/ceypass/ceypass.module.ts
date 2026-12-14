import { Module } from '@nestjs/common';
import { KnexModule } from '../knex/knex.module';
import { CeyPassAccountService } from './ceypass-account.service';
import { CeyPassApiService } from './ceypass-api.service';
import { CeyPassEventsService } from './ceypass-events.service';
import { CeyPassKycService } from './ceypass-kyc.service';
import { MemberContactService } from './member-contact.service';
import { CeyPassWebhookController } from './ceypass-webhook.controller';

/** CeyPass's server API (Mini App sign-in, KYC, bank accounts, account status) and its webhook */
@Module({
  imports: [KnexModule],
  providers: [
    CeyPassAccountService,
    CeyPassApiService,
    CeyPassKycService,
    CeyPassEventsService,
    MemberContactService,
  ],
  controllers: [CeyPassWebhookController],
  exports: [
    CeyPassAccountService,
    CeyPassApiService,
    CeyPassKycService,
    CeyPassEventsService,
    MemberContactService,
  ],
})
export class CeyPassModule {}
