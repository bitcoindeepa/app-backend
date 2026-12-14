import type { Knex } from 'knex';
import { accountIdForTelegramId, isTelegramId } from './member-id';

/**
 * Moves Telegram members from the old member id (their Telegram ID) to their
 * account ID, so every `user.id` is an account ID (member-id.ts). One member
 * at a time, each in its own short transaction:
 *   1. lock the row (5 s at most: a member busy in a sale is skipped and
 *      picked up by the next run)
 *   2. fill what the row lacks: `account_id` (uuidv5 of the Telegram ID),
 *      `telegram_id`, and `avatar_seed` = the old id when none was chosen
 *      (the app drew the avatar from it, so it stays the same picture)
 *   3. `UPDATE "user" SET id = account_id`: every foreign key follows (ON
 *      UPDATE CASCADE, migration 20261214000004), sessions included, so the
 *      member stays signed in
 * Idempotent: a re-keyed member's id is no longer a Telegram ID, so a second
 * run finds nothing to do. Never changes a row that doesn't add up (an
 * `account_id` or `telegram_id` that isn't this Telegram ID's, or the account
 * ID already taken): those are reported for a human.
 */
export interface RekeyResult {
  oldId: string;
  newId: string | null;
  outcome: 'rekeyed' | 'would_rekey' | 'skipped' | 'busy' | 'gone';
  reason?: string;
}

interface MemberRow {
  id: string;
  account_id: string | null;
  telegram_id: string | null;
  avatar_seed: string | null;
}

/** Members whose user.id is still their Telegram ID, oldest first */
export async function membersToRekey(knex: Knex): Promise<string[]> {
  const rows = await knex('user')
    .whereRaw(`id ~ '^[1-9][0-9]{0,15}$'`)
    // A retired member (CeyPass switchover) gave its Telegram ID away: its
    // row stays as it is
    .whereNull('retired_at')
    .orderBy([
      { column: 'created_at', order: 'asc' },
      { column: 'id', order: 'asc' },
    ])
    .select<{ id: string }[]>('id');
  return rows.map((r) => r.id).filter(isTelegramId);
}

/** Why this row can't be re-keyed safely, or null */
function problemWith(row: MemberRow): string | null {
  const accountId = accountIdForTelegramId(row.id);
  if (row.telegram_id !== null && String(row.telegram_id) !== row.id) {
    return `telegram_id ${row.telegram_id} is not its id`;
  }
  if (row.account_id !== null && row.account_id !== accountId) {
    return `account_id ${row.account_id} is not uuidv5 of its Telegram ID (${accountId})`;
  }
  return null;
}

export async function rekeyMember(
  knex: Knex,
  oldId: string,
  { execute }: { execute: boolean },
): Promise<RekeyResult> {
  if (!isTelegramId(oldId)) {
    return {
      oldId,
      newId: null,
      outcome: 'skipped',
      reason: 'not a Telegram ID',
    };
  }
  const newId = accountIdForTelegramId(oldId);
  try {
    return await knex.transaction(async (trx) => {
      await trx.raw("SET LOCAL lock_timeout = '5s'");
      const row = await trx<MemberRow>('user')
        .where('id', oldId)
        .forUpdate()
        .first('id', 'account_id', 'telegram_id', 'avatar_seed');
      // Re-keyed meanwhile (another run), or removed
      if (!row) return { oldId, newId, outcome: 'gone' as const };
      const problem = problemWith(row);
      if (problem) {
        return { oldId, newId, outcome: 'skipped' as const, reason: problem };
      }
      const taken = await trx('user')
        .whereNot('id', oldId)
        .where((w) => {
          void w
            .where('id', newId)
            .orWhere('account_id', newId)
            .orWhere('telegram_id', oldId);
        })
        .first<{ id: string } | undefined>('id');
      if (taken) {
        return {
          oldId,
          newId,
          outcome: 'skipped' as const,
          reason: `member ${taken.id} already has this account ID or Telegram ID`,
        };
      }
      if (!execute) return { oldId, newId, outcome: 'would_rekey' as const };
      await trx('user')
        .where('id', oldId)
        .update({
          id: newId,
          account_id: newId,
          telegram_id: oldId,
          avatar_seed: trx.raw('COALESCE(avatar_seed, ?)', [oldId]),
        });
      return { oldId, newId, outcome: 'rekeyed' as const };
    });
  } catch (error) {
    // 55P03 lock_not_available: the member is busy (a sale holds their row)
    if ((error as { code?: string })?.code === '55P03') {
      return { oldId, newId, outcome: 'busy', reason: 'row locked, try again' };
    }
    throw error;
  }
}
