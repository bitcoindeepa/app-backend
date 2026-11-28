import { IsIn, IsISO8601, IsOptional, Matches } from 'class-validator';
import { Transform } from 'class-transformer';
import {
  AUDIT_ACTIONS,
  AUDIT_SOURCES,
  type AuditAction,
  type AuditSource,
} from '../../../audit/audit.constants';
import { PaginationQueryDto, SearchQuery } from '../../common/pagination';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class ListAuditLogQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsIn(AUDIT_SOURCES)
  source?: AuditSource;

  @IsOptional()
  @IsIn(AUDIT_ACTIONS)
  action?: AuditAction;

  /** true = only what went through, false = only what was refused or failed */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsIn([true, false])
  succeeded?: boolean;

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

  /** Admin email or name, entity id, IP, request path or MCP SQL */
  @SearchQuery()
  q?: string;
}
