import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../../knex/knex.service';
import { toApiNumberOrNull } from '../../../common/money';
import { REFUND_APPROVAL_OVERDUE_HOURS } from '../../sell/sell.constants';
import {
  heldBuysQuery,
  plansStillBillingQuery,
  refundsAwaitingApprovalQuery,
  salesInReviewQuery,
  stoppedSettlementsQuery,
} from '../../settlement/review-queues';
import { describeFailure } from '../../settlement/settlement-failure';
import { adminRetired, adminTelegramId } from '../common/pagination';

/** Rows returned per queue; `total` says how many are waiting */
const LISTED = 100;

interface Member {
  id: string;
  /** Telegram ID; null for a member without Telegram */
  telegramId: string | null;
  /** Retired (folded into another member by the CeyPass switchover): when; null = active */
  retiredAt: string | null;
  /** The member it was folded into */
  retiredInto: string | null;
  name: string;
  /** Telegram username at the last login */
  tgUsername: string | null;
  /** Bitcoin Deepa @username */
  username: string | null;
}

export interface StoppedSettlement {
  paymentId: string;
  kind: 'RECURRING' | 'ONE_TIME';
  member: Member | null;
  grossLkr: number | null;
  satoshis: number | null;
  /** settlement_failure: LOW_BALANCE, AUTH, UNKNOWN, ... (null = not recorded) */
  failure: string | null;
  /** What the failure means and what to check */
  failureHint: string | null;
  retryCount: number;
  lastRetryAt: string | null;
  createdAt: string;
}

export interface HeldBuy {
  paymentId: string;
  member: Member | null;
  grossLkr: number | null;
  satoshis: number | null;
  holdReason: string;
  createdAt: string;
}

export interface SaleInReview {
  orderId: string;
  member: Member | null;
  satoshis: number | null;
  amountLkr: number | null;
  failureReason: string | null;
  updatedAt: string;
}

export interface RefundAwaitingApproval {
  orderId: string;
  member: Member | null;
  satoshis: number | null;
  amountLkr: number | null;
  /** The bot transaction to approve in Telegram */
  botTransactionId: string;
  /** Why the payout failed */
  failureReason: string | null;
  /** When the refund started waiting */
  waitingSince: string;
  /** Waited over REFUND_APPROVAL_OVERDUE_HOURS */
  overdue: boolean;
}

export interface PlanStillBilling {
  subscriptionId: string;
  member: Member | null;
  endedReason: 'SWITCHED' | 'DUPLICATE';
  replacedBy: string | null;
  endedAt: string | null;
}

interface Queue<T> {
  total: number;
  items: T[];
}

export interface SettlementReviews {
  /** Every item waiting, over all queues */
  total: number;
  stoppedSettlements: Queue<StoppedSettlement>;
  heldBuys: Queue<HeldBuy>;
  salesInReview: Queue<SaleInReview>;
  refundsAwaitingApproval: Queue<RefundAwaitingApproval> & {
    /** How many have waited over overdueAfterHours */
    overdue: number;
    overdueAfterHours: number;
  };
  plansStillBilling: Queue<PlanStillBilling>;
}

type MemberColumns = {
  user_id: string | null;
  telegram_id: string | null;
  retired_at: Date | null;
  retired_into: string | null;
  first_name: string | null;
  last_name: string | null;
  tg_username: string | null;
  username: string | null;
};

const memberOf = (row: MemberColumns): Member | null =>
  row.user_id
    ? {
        id: row.user_id,
        telegramId: adminTelegramId(row.user_id, row.telegram_id),
        ...adminRetired(row),
        name:
          [row.first_name, row.last_name].filter(Boolean).join(' ') ||
          row.user_id,
        tgUsername: row.tg_username,
        username: row.username,
      }
    : null;

/** SQL for "this many hours ago" (a whole number: never user input) */
const knexInterval = (hours: number) =>
  `now() - interval '${Math.floor(hours)} hours'`;

const iso = (value: Date | null) => (value ? value.toISOString() : null);

type StoppedRow = MemberColumns & {
  payhere_pay_id: string;
  kind: 'RECURRING' | 'ONE_TIME';
  gross_amount: string | null;
  satoshis_purchased: string | null;
  settlement_failure: string | null;
  retry_count: number;
  last_retry_at: Date | null;
  created_at: Date;
};
type HeldRow = MemberColumns & {
  payhere_pay_id: string;
  gross_amount: string | null;
  satoshis_purchased: string | null;
  hold_reason: string;
  created_at: Date;
};
type SaleRow = MemberColumns & {
  id: string;
  sats: string;
  amount_lkr: string;
  failure_reason: string | null;
  updated_at: Date;
};
type RefundRow = MemberColumns & {
  id: string;
  sats: string;
  amount_lkr: string;
  refund_send_id: string;
  failure_reason: string | null;
  updated_at: Date;
  is_overdue: boolean;
};
type PlanRow = MemberColumns & {
  payhere_sub_id: string;
  ended_reason: 'SWITCHED' | 'DUPLICATE';
  replaced_by_payhere_sub_id: string | null;
  ended_at: Date | null;
};

/**
 * The review page: the same queues as the 3-hourly Telegram reminder
 * (settlement/review-queues.ts), without its age window, so a new item shows
 * at once and an old one never silently drops off. Plus refunds awaiting bot
 * approval, which only the dashboard lists (the sell cron alerts on them
 * instead of the reminder), so the badge can count them while the reminder
 * reports nothing.
 */
@Injectable()
export class AdminSettlementReviewsService {
  constructor(private readonly knexService: KnexService) {}

  async list(): Promise<SettlementReviews> {
    const [
      stoppedSettlements,
      heldBuys,
      salesInReview,
      refundsAwaitingApproval,
      plansStillBilling,
    ] = await Promise.all([
      this.stoppedSettlements(),
      this.heldBuys(),
      this.salesInReview(),
      this.refundsAwaitingApproval(),
      this.plansStillBilling(),
    ]);
    return {
      total:
        stoppedSettlements.total +
        heldBuys.total +
        salesInReview.total +
        refundsAwaitingApproval.total +
        plansStillBilling.total,
      stoppedSettlements,
      heldBuys,
      salesInReview,
      refundsAwaitingApproval,
      plansStillBilling,
    };
  }

  /** For the sidebar badge */
  async pendingCount(): Promise<{ pending: number }> {
    const knex = this.knexService.knex;
    const counts = await Promise.all(
      [
        stoppedSettlementsQuery(knex),
        heldBuysQuery(knex),
        salesInReviewQuery(knex),
        refundsAwaitingApprovalQuery(knex),
        plansStillBillingQuery(knex),
      ].map((query) => this.count(query)),
    );
    return { pending: counts.reduce((sum, n) => sum + n, 0) };
  }

  private withMember(query: Knex.QueryBuilder, userColumn: string) {
    return query
      .leftJoin('user as u', 'u.id', userColumn)
      .select(
        `${userColumn} as user_id`,
        'u.telegram_id',
        'u.retired_at',
        'u.retired_into',
        'u.first_name',
        'u.last_name',
        'u.tg_username',
        'u.username',
      );
  }

  private async stoppedSettlements(): Promise<Queue<StoppedSettlement>> {
    const query = () => stoppedSettlementsQuery(this.knexService.knex);
    const rows = (await this.withMember(query(), 'transaction.user_id')
      .select(
        'transaction.payhere_pay_id',
        'transaction.kind',
        'transaction.gross_amount',
        'transaction.satoshis_purchased',
        'transaction.settlement_failure',
        'transaction.retry_count',
        'transaction.last_retry_at',
        'transaction.created_at',
      )
      .orderBy('transaction.last_retry_at', 'asc')
      .limit(LISTED)) as StoppedRow[];
    return {
      total: await this.count(query()),
      items: rows.map((row) => ({
        paymentId: row.payhere_pay_id,
        kind: row.kind,
        member: memberOf(row),
        // gross LKR (2 dp) and whole sats: exact as doubles
        grossLkr: toApiNumberOrNull(row.gross_amount),
        satoshis: toApiNumberOrNull(row.satoshis_purchased),
        failure: row.settlement_failure,
        failureHint: row.settlement_failure
          ? describeFailure(row.settlement_failure)
          : null,
        retryCount: Number(row.retry_count),
        lastRetryAt: iso(row.last_retry_at),
        createdAt: row.created_at.toISOString(),
      })),
    };
  }

  private async heldBuys(): Promise<Queue<HeldBuy>> {
    const query = () => heldBuysQuery(this.knexService.knex);
    const rows = (await this.withMember(query(), 'transaction.user_id')
      .select(
        'transaction.payhere_pay_id',
        'transaction.gross_amount',
        'transaction.satoshis_purchased',
        'transaction.hold_reason',
        'transaction.created_at',
      )
      .orderBy('transaction.created_at', 'asc')
      .limit(LISTED)) as HeldRow[];
    return {
      total: await this.count(query()),
      items: rows.map((row) => ({
        paymentId: row.payhere_pay_id,
        member: memberOf(row),
        grossLkr: toApiNumberOrNull(row.gross_amount),
        satoshis: toApiNumberOrNull(row.satoshis_purchased),
        holdReason: row.hold_reason,
        createdAt: row.created_at.toISOString(),
      })),
    };
  }

  private async salesInReview(): Promise<Queue<SaleInReview>> {
    const query = () => salesInReviewQuery(this.knexService.knex);
    const rows = (await this.withMember(query(), 'sell_order.user_id')
      .select(
        'sell_order.id',
        'sell_order.sats',
        'sell_order.amount_lkr',
        'sell_order.failure_reason',
        'sell_order.updated_at',
      )
      .orderBy('sell_order.updated_at', 'asc')
      .limit(LISTED)) as SaleRow[];
    return {
      total: await this.count(query()),
      items: rows.map((row) => ({
        orderId: row.id,
        member: memberOf(row),
        satoshis: toApiNumberOrNull(row.sats),
        amountLkr: toApiNumberOrNull(row.amount_lkr),
        failureReason: row.failure_reason,
        updatedAt: row.updated_at.toISOString(),
      })),
    };
  }

  private async refundsAwaitingApproval(): Promise<
    SettlementReviews['refundsAwaitingApproval']
  > {
    const query = () => refundsAwaitingApprovalQuery(this.knexService.knex);
    const overdueSince = knexInterval(REFUND_APPROVAL_OVERDUE_HOURS);
    const rows = (await this.withMember(query(), 'sell_order.user_id')
      .select(
        'sell_order.id',
        'sell_order.sats',
        'sell_order.amount_lkr',
        'sell_order.refund_send_id',
        'sell_order.failure_reason',
        'sell_order.updated_at',
        // Postgres' clock, like the overdue count below
        this.knexService.knex.raw(
          `sell_order.updated_at <= ${overdueSince} as is_overdue`,
        ),
      )
      .orderBy('sell_order.updated_at', 'asc')
      .limit(LISTED)) as RefundRow[];
    const [total, overdue] = await Promise.all([
      this.count(query()),
      this.count(query().whereRaw(`sell_order.updated_at <= ${overdueSince}`)),
    ]);
    return {
      total,
      overdue,
      overdueAfterHours: REFUND_APPROVAL_OVERDUE_HOURS,
      items: rows.map((row) => ({
        orderId: row.id,
        member: memberOf(row),
        satoshis: toApiNumberOrNull(row.sats),
        amountLkr: toApiNumberOrNull(row.amount_lkr),
        botTransactionId: row.refund_send_id,
        failureReason: row.failure_reason,
        // The order's updated_at isn't touched while the refund waits
        waitingSince: row.updated_at.toISOString(),
        overdue: row.is_overdue,
      })),
    };
  }

  private async plansStillBilling(): Promise<Queue<PlanStillBilling>> {
    const query = () => plansStillBillingQuery(this.knexService.knex);
    const rows = (await this.withMember(query(), 'subscription.user_id')
      .select(
        'subscription.payhere_sub_id',
        'subscription.ended_reason',
        'subscription.replaced_by_payhere_sub_id',
        'subscription.ended_at',
      )
      .orderBy('subscription.ended_at', 'asc')
      .limit(LISTED)) as PlanRow[];
    return {
      total: await this.count(query()),
      items: rows.map((row) => ({
        subscriptionId: row.payhere_sub_id,
        member: memberOf(row),
        endedReason: row.ended_reason,
        replacedBy: row.replaced_by_payhere_sub_id,
        endedAt: iso(row.ended_at),
      })),
    };
  }

  private async count(query: Knex.QueryBuilder): Promise<number> {
    const [row] = await query.count<{ total: string }[]>('* as total');
    return Number(row?.total ?? 0);
  }
}
