import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';
import {
  TelegramLoggerService,
  truncateText,
} from '../telegram-logger/telegram-logger.service';
import { errorMessage } from '../../common/error-message';
import { escapeHtml } from '../../common/escape-html';
import { SellStatus } from '../sell/sell.constants';
import { MAX_SETTLEMENT_ATTEMPTS } from '../transaction/transaction.service';
import { describeFailure } from './settlement-failure';
import { userLabel } from '../telegram-logger/user-identity.service';

/** How often the reminder goes out while anything is waiting */
export const REMINDER_INTERVAL_HOURS = 3;
/** Newer items were alerted moments ago; give a human time to act first */
const MIN_AGE_MINUTES = 30;
/**
 * Buys drop out of the reminder after this long. Nothing marks a held buy
 * that was refunded in PayHere, or a forged payment that will never settle,
 * as dealt with, so they would be repeated forever. Sales stay until their
 * status is changed: the member's sats are with us.
 */
const BUY_MAX_AGE_DAYS = 7;
/** Rows listed per group (Telegram messages are capped at 4096 characters) */
const LISTED_PER_GROUP = 8;
/**
 * Reasons are unbounded text (upstream error messages): cut them so every
 * group still fits. 3 groups x 8 lines with a 60-character reason stay well
 * under Telegram's 4096 characters in the plain fallback (logAlert also cuts
 * the whole text to fit, but that would drop the last groups); the rich
 * table has room for more
 */
const PLAIN_REASON_CHARS = 60;
const RICH_REASON_CHARS = 200;
const plainReason = (reason: string | null) =>
  reason ? ` - ${truncateText(reason, PLAIN_REASON_CHARS)}` : '';
const richReason = (reason: string | null) =>
  truncateText(reason ?? '', RICH_REASON_CHARS);

interface Group {
  /** Short name, the rich message's section heading */
  heading: string;
  /** What to do about it */
  hint: string;
  total: number;
  /** One per listed row, for the plain text */
  lines: string[];
  /** The same rows as table cells, for the rich message */
  columns: string[];
  rows: string[][];
}

const cell = (tag: 'th' | 'td', value: string) =>
  `<${tag}>${escapeHtml(value)}</${tag}>`;

/** The reminder as a rich message: per group a heading, the hint and a table */
function richReminder(total: number, groups: Group[]): string {
  return [
    `<p><b>${total} item(s)</b> still waiting for a human.</p>`,
    ...groups.map((group) => {
      const more = group.total - group.rows.length;
      return [
        `<h4>${escapeHtml(group.heading)} (${group.total})</h4>`,
        `<p>${escapeHtml(group.hint)}</p>`,
        '<table bordered striped compact>',
        `<tr>${group.columns.map((c) => cell('th', c)).join('')}</tr>`,
        ...group.rows.map(
          (row) => `<tr>${row.map((v) => cell('td', v)).join('')}</tr>`,
        ),
        '</table>',
        ...(more > 0 ? [`<p>and ${more} more</p>`] : []),
      ].join('');
    }),
    `<footer>Repeated every ${REMINDER_INTERVAL_HOURS}h while anything waits</footer>`,
  ].join('');
}

const num = (value: string | number) => Number(value).toLocaleString('en-US');

/**
 * Everything that waits for a human is alerted exactly once, when it happens,
 * and Telegram alerts are best effort: if that one message is lost (Telegram
 * down), or the process died before sending it, nothing else would ever
 * mention the order again. This repeats what is still open:
 *
 *   - sales in NEEDS_REVIEW
 *   - held one-time buys
 *   - payments whose settlement stopped (attempts used up, e.g. a crash
 *     during the last attempt or an unknown transfer outcome)
 *   - plans we ended after a switch or a duplicate checkout that PayHere
 *     hasn't confirmed it stopped billing (the member may be charged twice)
 */
@Injectable()
export class ReviewReminderService {
  private readonly logger = new Logger(ReviewReminderService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly redisService: RedisService,
    private readonly telegramLogger: TelegramLoggerService,
  ) {}

  @Cron(`0 */${REMINDER_INTERVAL_HOURS} * * *`)
  async remind(): Promise<void> {
    try {
      const groups = (
        await Promise.all([
          this.salesInReview(),
          this.heldBuys(),
          this.stoppedSettlements(),
          this.plansStillBilling(),
        ])
      ).filter((group) => group.total > 0);
      if (groups.length === 0) return;

      // One reminder per interval, whichever instance gets there first
      const first = await this.redisService.setIfAbsent(
        'dca:alert:review-reminder',
        REMINDER_INTERVAL_HOURS * 3600 - 300,
      );
      if (!first) return;

      const total = groups.reduce((sum, group) => sum + group.total, 0);
      const text = [
        `${total} item(s) still waiting for a human (repeated every ${REMINDER_INTERVAL_HOURS}h):`,
        ...groups.map((group) => {
          const more = group.total - group.lines.length;
          return [
            `\n${group.heading} (${group.hint}) (${group.total}):`,
            ...group.lines.map((line) => `- ${line}`),
            ...(more > 0 ? [`- and ${more} more`] : []),
          ].join('\n');
        }),
      ].join('\n');
      await this.telegramLogger.logAlert('Waiting for review', text, {
        level: 'reminder',
        richHtml: richReminder(total, groups),
      });
    } catch (error) {
      this.logger.error(`Review reminder failed: ${errorMessage(error)}`);
    }
  }

  private async salesInReview(): Promise<Group> {
    const query = () =>
      this.knexService
        .knex('sell_order')
        .where('status', SellStatus.NEEDS_REVIEW)
        .whereRaw(
          `updated_at <= now() - interval '${MIN_AGE_MINUTES} minutes'`,
        );
    const rows = await query()
      .select<
        {
          id: string;
          user_id: string;
          sats: string;
          amount_lkr: string;
          failure_reason: string | null;
        }[]
      >('id', 'user_id', 'sats', 'amount_lkr', 'failure_reason')
      .orderBy('updated_at')
      .limit(LISTED_PER_GROUP);
    const who = await this.users(rows);
    return {
      heading: 'Sales in NEEDS_REVIEW',
      hint: 'sats collected, check before refunding',
      total: await this.count(query()),
      lines: rows.map(
        (row) =>
          `${row.id}: ${num(row.sats)} sats for ${row.amount_lkr} LKR, ${who(row.user_id)}` +
          plainReason(row.failure_reason),
      ),
      columns: ['Order', 'Sats', 'LKR', 'User', 'Reason'],
      rows: rows.map((row) => [
        row.id,
        num(row.sats),
        row.amount_lkr,
        who(row.user_id),
        richReason(row.failure_reason),
      ]),
    };
  }

  private async heldBuys(): Promise<Group> {
    const query = () =>
      this.knexService
        .knex('transaction')
        .where({ status: 'SUCCESS', settled: false })
        .whereNotNull('hold_reason')
        .whereRaw(`created_at <= now() - interval '${MIN_AGE_MINUTES} minutes'`)
        .whereRaw(`created_at >= now() - interval '${BUY_MAX_AGE_DAYS} days'`);
    const rows = await query()
      .select<
        {
          payhere_pay_id: string;
          user_id: string | null;
          gross_amount: string | null;
          hold_reason: string;
        }[]
      >('payhere_pay_id', 'user_id', 'gross_amount', 'hold_reason')
      .orderBy('created_at')
      .limit(LISTED_PER_GROUP);
    const who = await this.users(rows);
    return {
      heading: 'Held one-time buys',
      hint: 'POST /transaction/release-hold/<id>, or refund in PayHere',
      total: await this.count(query()),
      lines: rows.map(
        (row) =>
          `${row.payhere_pay_id}: ${row.gross_amount ?? '?'} LKR, ${who(row.user_id)}` +
          plainReason(row.hold_reason),
      ),
      columns: ['Payment', 'LKR', 'User', 'Reason'],
      rows: rows.map((row) => [
        row.payhere_pay_id,
        row.gross_amount ?? '?',
        who(row.user_id),
        richReason(row.hold_reason),
      ]),
    };
  }

  /**
   * Stays until PayHere confirms (a successful cancel, or its own "stopped"
   * notification) or POST /transaction/payhere-cancel/<id> records it: the
   * member keeps being charged meanwhile.
   */
  private async plansStillBilling(): Promise<Group> {
    const query = () =>
      this.knexService
        .knex('subscription')
        .where('is_active', false)
        .whereIn('ended_reason', ['SWITCHED', 'DUPLICATE'])
        .whereNull('payhere_cancelled_at')
        .whereRaw(`ended_at <= now() - interval '${MIN_AGE_MINUTES} minutes'`);
    const rows = await query()
      .select<
        {
          payhere_sub_id: string;
          user_id: string;
          ended_reason: string;
          replaced_by_payhere_sub_id: string | null;
        }[]
      >(
        'payhere_sub_id',
        'user_id',
        'ended_reason',
        'replaced_by_payhere_sub_id',
      )
      .orderBy('ended_at')
      .limit(LISTED_PER_GROUP);
    const who = await this.users(rows);
    const why = (row: (typeof rows)[number]) =>
      row.ended_reason === 'SWITCHED'
        ? `replaced by ${row.replaced_by_payhere_sub_id ?? '?'}`
        : 'duplicate checkout';
    return {
      heading: 'Ended plans PayHere may still bill',
      hint: 'POST /transaction/payhere-cancel/<id>, or ?already_cancelled=true after cancelling it in PayHere',
      total: await this.count(query()),
      lines: rows.map(
        (row) => `${row.payhere_sub_id}: ${why(row)}, ${who(row.user_id)}`,
      ),
      columns: ['Plan', 'Why it ended', 'User'],
      rows: rows.map((row) => [row.payhere_sub_id, why(row), who(row.user_id)]),
    };
  }

  private async stoppedSettlements(): Promise<Group> {
    const query = () =>
      this.knexService
        .knex('transaction')
        .where({ status: 'SUCCESS', settled: false })
        .whereNull('hold_reason')
        // Awaiting approval in the bot: followed by pollAwaitingApprovals
        .whereNull('bot_send_id')
        .whereNotNull('satoshis_purchased')
        .where('retry_count', '>=', MAX_SETTLEMENT_ATTEMPTS)
        .whereRaw(
          `last_retry_at <= now() - interval '${MIN_AGE_MINUTES} minutes'`,
        )
        .whereRaw(
          `last_retry_at >= now() - interval '${BUY_MAX_AGE_DAYS} days'`,
        );
    const rows = await query()
      .select<
        {
          payhere_pay_id: string;
          user_id: string | null;
          satoshis_purchased: string;
          settlement_failure: string | null;
        }[]
      >('payhere_pay_id', 'user_id', 'satoshis_purchased', 'settlement_failure')
      .orderBy('last_retry_at')
      .limit(LISTED_PER_GROUP);
    const who = await this.users(rows);
    return {
      // Refusals retrying can't fix stop after one attempt: the Reason says why
      heading: 'Paid but not settled (retries stopped)',
      hint: 'check PayHere and BitcoinDeepa before POST /transaction/reset-retry-count/<id>',
      total: await this.count(query()),
      lines: rows.map(
        (row) =>
          `${row.payhere_pay_id}: ${num(row.satoshis_purchased)} sats, ${who(row.user_id)}` +
          plainReason(
            row.settlement_failure
              ? describeFailure(row.settlement_failure)
              : null,
          ),
      ),
      columns: ['Payment', 'Sats', 'User', 'Reason'],
      rows: rows.map((row) => [
        row.payhere_pay_id,
        num(row.satoshis_purchased),
        who(row.user_id),
        richReason(
          row.settlement_failure
            ? describeFailure(row.settlement_failure)
            : null,
        ),
      ]),
    };
  }

  /** The rows' members, looked up together: user id → userLabel */
  private async users(
    rows: ReadonlyArray<{ user_id: string | null }>,
  ): Promise<(id: string | null) => string> {
    const found = await this.telegramLogger.describeUsers(
      rows.map((row) => row.user_id),
    );
    return (id) => {
      const identity = id ? found.get(id) : undefined;
      return identity ? userLabel(identity) : `#UID${id ?? '?'}`;
    };
  }

  private async count(query: Knex.QueryBuilder): Promise<number> {
    const [row] = await query.count<{ total: string }[]>('* as total');
    return Number(row?.total ?? 0);
  }
}
