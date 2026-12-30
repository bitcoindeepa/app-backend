import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { BUYERS_PERIODS, type BuyersPeriod } from '../buyers-vs-price.periods';

export const ANALYTICS_RANGES = [7, 30, 90, 'all'] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export class DailyAnalyticsQueryDto {
  /** Days, today included, or 'all' (from the first member, payment or sale) */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'all' ? value : Number(value),
  )
  @IsIn(ANALYTICS_RANGES)
  days: AnalyticsRange = 30;
}

export class BuyersVsPriceQueryDto {
  @IsOptional()
  @IsIn(BUYERS_PERIODS)
  period: BuyersPeriod = 'dip';

  /** Leave out recurring (DCA) buys */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  oneTimeOnly: boolean = false;
}
