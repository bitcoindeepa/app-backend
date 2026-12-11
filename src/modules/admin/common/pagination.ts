import type { Knex } from 'knex';
import { isAccountId, telegramIdOfMember } from '../../user/member-id';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

export const PAGE_SIZES = [10, 20, 50, 100] as const;

/** ?page=&pageSize= shared by the admin list endpoints. */
export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsIn(PAGE_SIZES)
  pageSize: number = 20;
}

/** Optional trimmed search text; blank means no search. */
export function SearchQuery(): PropertyDecorator {
  return (target, key) => {
    IsOptional()(target, key);
    IsString()(target, key);
    MaxLength(100)(target, key);
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? value.trim() || undefined : value,
    )(target, key);
  };
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
}

export function toPage<T>(
  items: T[],
  total: number,
  { page, pageSize }: PaginationQueryDto,
): Page<T> {
  return {
    items,
    total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/** Escape LIKE wildcards so a search for "100%" matches literally. */
export const likeEscape = (value: string) => value.replace(/[\\%_]/g, '\\$&');

/** What `telegram_id` may be compared with (a bigint column) */
const TELEGRAM_ID_SEARCH = /^[1-9][0-9]{0,17}$/;

/**
 * Search a member (joined as `alias`) by member id (account ID), Telegram
 * ID, name, Telegram username or Bitcoin Deepa @username. A leading @ is
 * ignored for the usernames. Adds OR conditions: call it inside a
 * `where((w) => ...)` group.
 */
export function orWhereMemberMatches(
  w: Knex.QueryBuilder,
  q: string,
  alias = 'u',
): Knex.QueryBuilder {
  const like = `%${likeEscape(q)}%`;
  void w.orWhere(`${alias}.id`, q);
  // Typed columns: compare only what fits them (Postgres refuses the rest)
  if (isAccountId(q)) void w.orWhere(`${alias}.account_id`, q);
  if (TELEGRAM_ID_SEARCH.test(q)) void w.orWhere(`${alias}.telegram_id`, q);
  void w.orWhereRaw(
    `concat_ws(' ', ${alias}.first_name, ${alias}.last_name) ilike ?`,
    [like],
  );
  // A bare "@" leaves nothing to match: '%%' would match every username
  const bare = q.replace(/^@/, '');
  if (!bare) return w;
  const handle = `%${likeEscape(bare)}%`;
  return w
    .orWhereILike(`${alias}.tg_username`, handle)
    .orWhereILike(`${alias}.username`, handle);
}

/**
 * The member's Telegram ID for an admin view (`telegramId`): their
 * `user.telegram_id`, or an old-shape `user.id`; null without Telegram.
 */
export const adminTelegramId = (
  userId: string | null,
  telegramId: string | number | null | undefined,
): string | null =>
  userId ? telegramIdOfMember({ id: userId, telegram_id: telegramId }) : null;

/** `retiredAt` / `retiredInto` for an admin view (the "Retired" badge) */
export const adminRetired = (row: {
  retired_at?: Date | string | null;
  retired_into?: string | null;
}): { retiredAt: string | null; retiredInto: string | null } => ({
  retiredAt: row.retired_at ? new Date(row.retired_at).toISOString() : null,
  retiredInto: row.retired_into ?? null,
});
