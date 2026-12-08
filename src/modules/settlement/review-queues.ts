import type { Knex } from 'knex';
import { SellStatus } from '../sell/sell.constants';
import { MAX_SETTLEMENT_ATTEMPTS } from './settlement.constants';

/**
 * What waits for a human, as one query per queue. Shared by the 3-hourly
 * reminder (Telegram) and the admin dashboard's review page, so the two never
 * disagree about what is waiting. Exception: refunds awaiting bot approval
 * are dashboard-only (the sell cron alerts on them, not the reminder).
 *
 * The window is the reminder's: it leaves out items alerted moments ago
 * (`minAgeMinutes`) and stopped or held buys older than `maxAgeDays`. The
 * dashboard lists everything; a held buy refunded in PayHere leaves both once
 * an admin marks it refunded (`refunded_at`).
 */
export interface QueueWindow {
  minAgeMinutes?: number;
  maxAgeDays?: number;
}

const notNewerThan = (column: string, window: QueueWindow) =>
  window.minAgeMinutes
    ? `${column} <= now() - interval '${Math.floor(window.minAgeMinutes)} minutes'`
    : null;
const notOlderThan = (column: string, window: QueueWindow) =>
  window.maxAgeDays
    ? `${column} >= now() - interval '${Math.floor(window.maxAgeDays)} days'`
    : null;

function within(
  query: Knex.QueryBuilder,
  conditions: (string | null)[],
): Knex.QueryBuilder {
  for (const condition of conditions) {
    if (condition) void query.whereRaw(condition);
  }
  return query;
}

/** Sales in NEEDS_REVIEW: the member's sats are with us. No age limit. */
export function salesInReviewQuery(
  knex: Knex,
  window: QueueWindow = {},
): Knex.QueryBuilder {
  return within(
    knex('sell_order').where('sell_order.status', SellStatus.NEEDS_REVIEW),
    [notNewerThan('sell_order.updated_at', window)],
  );
}

/** One-time buys held for a manual check, not yet released or refunded */
export function heldBuysQuery(
  knex: Knex,
  window: QueueWindow = {},
): Knex.QueryBuilder {
  return within(
    knex('transaction')
      .where({ 'transaction.status': 'SUCCESS', 'transaction.settled': false })
      .whereNotNull('transaction.hold_reason')
      .whereNull('transaction.refunded_at'),
    [
      notNewerThan('transaction.created_at', window),
      notOlderThan('transaction.created_at', window),
    ],
  );
}

/**
 * Paid, not settled, and settlement used all its attempts (or stopped at once
 * on a refusal retrying can't fix). Payments waiting for approval in the bot
 * are followed by pollAwaitingApprovals, so they are not here.
 */
export function stoppedSettlementsQuery(
  knex: Knex,
  window: QueueWindow = {},
): Knex.QueryBuilder {
  return within(
    knex('transaction')
      .where({ 'transaction.status': 'SUCCESS', 'transaction.settled': false })
      .whereNull('transaction.hold_reason')
      .whereNull('transaction.bot_send_id')
      .whereNotNull('transaction.satoshis_purchased')
      .where('transaction.retry_count', '>=', MAX_SETTLEMENT_ATTEMPTS),
    [
      notNewerThan('transaction.last_retry_at', window),
      notOlderThan('transaction.last_retry_at', window),
    ],
  );
}

/**
 * Plans we ended after a switch or a duplicate checkout that PayHere hasn't
 * confirmed it stopped billing. No age limit: the member is charged meanwhile.
 */
export function plansStillBillingQuery(
  knex: Knex,
  window: QueueWindow = {},
): Knex.QueryBuilder {
  return within(
    knex('subscription')
      .where('subscription.is_active', false)
      .whereIn('subscription.ended_reason', ['SWITCHED', 'DUPLICATE'])
      .whereNull('subscription.payhere_cancelled_at'),
    [notNewerThan('subscription.ended_at', window)],
  );
}

/**
 * Refunds of failed sales waiting for approval in the bot (REFUNDING with the
 * bot's transaction id). A human approves them in Telegram; until then the
 * member's sats are with us. No age limit. The sell cron follows each one
 * and alerts once a day when overdue (REFUND_APPROVAL_OVERDUE_HOURS), so the
 * Telegram reminder leaves them out.
 */
export function refundsAwaitingApprovalQuery(
  knex: Knex,
  window: QueueWindow = {},
): Knex.QueryBuilder {
  return within(
    knex('sell_order')
      .where('sell_order.status', SellStatus.REFUNDING)
      .whereNotNull('sell_order.refund_send_id'),
    [notNewerThan('sell_order.updated_at', window)],
  );
}
