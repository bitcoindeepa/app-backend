import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';

// The WebAuthn responses are checked by @simplewebauthn/server, not here:
// these only make sure an object was sent.

export class RegisterPasskeyDto {
  @IsObject()
  response!: RegistrationResponseJSON;

  /** Shown in settings, e.g. "iPhone"; defaults to "Passkey" */
  @IsOptional()
  @IsString()
  @Length(1, 64)
  @Matches(/^[^\p{C}]+$/u, { message: 'name has invalid characters' })
  name?: string;
}

export class PasskeySettingsDto {
  /** Ask for the passkey each time the web app opens */
  @IsBoolean()
  lock_on_open!: boolean;
}

export class UnlockDto {
  @IsObject()
  response!: AuthenticationResponseJSON;
}

/**
 * The action an approval is for: a send (same fields as POST /p2p/send), a
 * move between own wallets (as POST /wallets/move), an invoice payment (same
 * fields as POST /p2p/invoice/pay) or a sale payment (POST
 * /sell/orders/:id/pay)
 */
export class ApprovalOptionsDto {
  @IsIn(['p2p_send', 'wallet_move', 'p2p_invoice', 'sell_pay'])
  action!: 'p2p_send' | 'wallet_move' | 'p2p_invoice' | 'sell_pay';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  to_telegram_id?: number;

  @IsOptional()
  @IsUUID()
  to_wallet_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  amount?: number;

  @IsOptional()
  @IsString()
  @Length(1, 128)
  idempotency_key?: string;

  @IsOptional()
  @IsUUID('4')
  order_id?: string;

  @IsOptional()
  @IsString()
  @Length(1, 4096)
  invoice?: string;
}
