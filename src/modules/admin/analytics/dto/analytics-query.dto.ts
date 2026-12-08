import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { BUYERS_PERIODS, type BuyersPeriod } from '../buyers-vs-price.periods';

export const ANALYTICS_RANGES = [7, 30, 90] as const;

export class DailyAnalyticsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsIn(ANALYTICS_RANGES)
  days: number = 30;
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
