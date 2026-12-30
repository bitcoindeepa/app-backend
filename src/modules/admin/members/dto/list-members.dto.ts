import { IsIn, IsOptional } from 'class-validator';
import { PaginationQueryDto, SearchQuery } from '../../common/pagination';

export const SUBSCRIPTION_FILTERS = ['active', 'none'] as const;
export type SubscriptionFilter = (typeof SUBSCRIPTION_FILTERS)[number];

/**
 * A member's CeyPass link: connected (and fine), not connected yet, connected
 * but dead (they stopped sharing or deleted their account) or held by CeyPass
 */
export const CEYPASS_STATUSES = [
  'connected',
  'not_connected',
  'needs_reconnect',
  'on_hold',
] as const;
export type CeyPassStatus = (typeof CEYPASS_STATUSES)[number];

export class ListMembersQueryDto extends PaginationQueryDto {
  // No KYC filter: KYC is read live from CeyPass per row, so a filter on the
  // old stored status would disagree with what the list shows

  @IsOptional()
  @IsIn(CEYPASS_STATUSES)
  ceypass?: CeyPassStatus;

  /** active = has an active subscription, none = has none */
  @IsOptional()
  @IsIn(SUBSCRIPTION_FILTERS)
  subscription?: SubscriptionFilter;

  /** Telegram id, name, email or phone */
  @SearchQuery()
  q?: string;
}
