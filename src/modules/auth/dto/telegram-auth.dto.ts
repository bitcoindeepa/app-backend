import {
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';

export class TelegramAuthDto {
  @IsString()
  @IsNotEmpty()
  initData: string;
}

export class TelegramOidcAuthDto {
  @IsString()
  @IsNotEmpty()
  id_token: string;
}

export class TelegramMiniAppLoginDto {
  /** The raw Telegram.WebApp.initData string (never initDataUnsafe) */
  @IsString()
  @IsNotEmpty()
  @MaxLength(8192)
  initData: string;

  /** Recorded like a /start payload, for new bot wallets only */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/, {
    message: 'referral_code must be 1-64 letters, digits, _ or -',
  })
  referral_code?: string;
}

/** POST /auth/passkey/login: the attempt from /auth/passkey/options and the browser's answer */
export class PasskeyLoginDto {
  @IsUUID('4')
  attempt_id!: string;

  @IsObject()
  response!: AuthenticationResponseJSON;
}

/** POST /auth/ceypass/connect: where CeyPass sends the member back to (a same-app path) */
export class CeyPassConnectDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  return_to?: string;

  /** Mini App only: Telegram's initData of this launch (the member is in their own Telegram) */
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  init_data?: string;

  /**
   * Sign in to CeyPass again (`prompt=login`) instead of going on as the
   * account this browser is signed in to: "Use a different CeyPass account"
   */
  @IsOptional()
  @IsBoolean()
  switch_account?: boolean;

  /**
   * Mini App only: its link opens in the phone's browser, not the webview
   * (Telegram's webview can't use passkeys), so it ends on the app's
   * "go back to Telegram" page instead of `return_to`
   */
  @IsOptional()
  @IsBoolean()
  in_browser?: boolean;
}

/** POST /auth/ceypass/email (the login dialog); CeyPass checks the address */
export class CeyPassEmailDto {
  @IsString()
  @MaxLength(254)
  email!: string;
}

/** POST /auth/ceypass/code */
export class CeyPassCodeDto {
  @IsString()
  @MaxLength(16)
  code!: string;
}
