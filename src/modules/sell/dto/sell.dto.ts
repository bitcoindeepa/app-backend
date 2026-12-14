import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class SellQuoteDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_100_000_000_000_000)
  sats!: number;

  /**
   * The wallet the screen shows (GET /wallets). Required on the web when the
   * member has several wallets; 409 wallet_mismatch when it isn't the
   * session's (WalletMatchGuard)
   */
  @IsOptional()
  @IsUUID('all')
  wallet_id?: string;
}
