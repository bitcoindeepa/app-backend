import { Module } from '@nestjs/common';
import { AuthModule } from './auth.module';
import { AuthController } from './auth.controller';
import { AuthRateLimiter } from './auth-rate-limiter';
import { TelegramOidcService } from './telegram-oidc.service';
import { CeyPassOidcService } from './ceypass-oidc.service';
import { CeyPassModule } from '../ceypass/ceypass.module';
import { CeyPassMiniAppService } from './ceypass-miniapp.service';
import { SessionCleanupService } from './session-cleanup.service';
import { UserModule } from '../user/user.module';
import { P2pModule } from '../p2p/p2p.module';
import { PasskeyModule } from '../passkey/passkey.module';
import { TelegramLoggerModule } from '../telegram-logger/telegram-logger.module';
import { BitcoinDeepaModule } from '../bitcoindeepa/bitcoindeepa.module';
import { CeyPassSwitchoverService } from './ceypass-switchover.service';

/** The user-app login routes (/auth/*): web OIDC, passkey, Mini App, logout */
@Module({
  imports: [
    AuthModule,
    UserModule,
    P2pModule,
    PasskeyModule,
    TelegramLoggerModule,
    CeyPassModule,
    BitcoinDeepaModule,
  ],
  controllers: [AuthController],
  providers: [
    TelegramOidcService,
    CeyPassOidcService,
    CeyPassMiniAppService,
    CeyPassSwitchoverService,
    AuthRateLimiter,
    SessionCleanupService,
  ],
})
export class LoginModule {}
