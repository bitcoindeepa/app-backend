import { IsEnum, IsISO8601, IsOptional, Matches } from 'class-validator';
import { SellStatus } from '../../../sell/sell.constants';
import { PaginationQueryDto, SearchQuery } from '../../common/pagination';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class ListSellsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsEnum(SellStatus)
  status?: SellStatus;

  /** First day to include, YYYY-MM-DD in Sri Lanka time */
  @IsOptional()
  @Matches(DAY, { message: 'from must be YYYY-MM-DD' })
  @IsISO8601({ strict: true }, { message: 'from must be a real date' })
  from?: string;

  /** Last day to include, YYYY-MM-DD in Sri Lanka time */
  @IsOptional()
  @Matches(DAY, { message: 'to must be YYYY-MM-DD' })
  @IsISO8601({ strict: true }, { message: 'to must be a real date' })
  to?: string;

  /** Order id, member Telegram id or member name */
  @SearchQuery()
  q?: string;
}
