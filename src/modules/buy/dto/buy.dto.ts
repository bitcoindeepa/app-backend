import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class BuyLinkDto {
  /** Whole rupees. Min/max/daily limits are checked by the service. */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000_000)
  amount_lkr!: number;

  /**
   * The wallet the screen shows (GET /wallets). Required on the web when the
   * member has several wallets; 409 wallet_mismatch when it isn't the
   * session's (WalletMatchGuard)
   */
  @IsOptional()
  @IsUUID('all')
  wallet_id?: string;
}
