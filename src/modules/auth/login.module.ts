import { KnownBrowserService } from './known-browser.service';
import { Module } from '@nestjs/common';
import { AuthModule } from './auth.module';
import { AuthController } from './auth.controller';
import { AuthRateLimiter } from './auth-rate-limiter';
import { CeyPassDialogController } from './ceypass-dialog.controller';
import { CeyPassWebLoginService } from './ceypass-web-login.service';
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
import { TelegramOffersController } from './telegram-offers.controller';
import { TelegramOffersService } from './telegram-offers.service';
import { TelegramUnlinkService } from './telegram-unlink.service';

/** The user-app login routes (/auth/*): CeyPass, passkey, Mini App, logout */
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
  controllers: [
    AuthController,
    CeyPassDialogController,
    TelegramOffersController,
  ],
  providers: [
    CeyPassOidcService,
    CeyPassWebLoginService,
    CeyPassMiniAppService,
    CeyPassSwitchoverService,
    TelegramOffersService,
    TelegramUnlinkService,
    AuthRateLimiter,
    SessionCleanupService,
    KnownBrowserService,
  ],
})
export class LoginModule {}
