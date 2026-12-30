import { toApiNumber } from '../../../common/money';
import { Injectable } from '@nestjs/common';
import { KnexService } from '../../knex/knex.service';
import type { AnalyticsRange } from './dto/analytics-query.dto';

/** Days are bucketed in Sri Lanka time. */
const TZ = 'Asia/Colombo';

export interface AnalyticsSummary {
  users: {
    total: number;
    /** Stored (pre-CeyPass) KYC status: no longer updated. Use ceypassConnected */
    kycApproved: number;
    /** Linked to CeyPass and fine (not needs_reconnect / on_hold) */
    ceypassConnected: number;
    newLast30Days: number;
  };
  subscriptions: { active: number; total: number };
  payments: {
    successful: number;
    grossLkr: number;
    netLkr: number;
    bitcoindeepaFeesLkr: number;
    /** Platform fees of payments made in the last 30 days */
    bitcoindeepaFeesLkrLast30Days: number;
    satoshis: number;
    grossLkrLast30Days: number;
  };
  /** SUCCESS payments whose sats were not sent (yet): awaiting settlement,
   *  never confirmed by PayHere, or stopped after the last attempt */
  unsettled: { count: number; grossLkr: number; satoshis: number };
  /** Sell orders; the totals are COMPLETED sales */
  sells: {
    completed: number;
    /** LKR paid out to members, after the fee and bank charge */
    paidOutLkr: number;
    paidOutLkrLast30Days: number;
    grossLkr: number;
    feesLkr: number;
    /** Fees of sales completed in the last 30 days */
    feesLkrLast30Days: number;
    /** Sats collected by completed sales */
    satoshis: number;
    /** Collecting, sats collected, payout pending, refunding */
    inFlight: number;
    needsReview: number;
  };
}

export interface DailyPoint {
  date: string; // YYYY-MM-DD (Asia/Colombo)
  /** Settled SUCCESS payments */
  grossLkr: number;
  payments: number;
  /** SUCCESS payments not settled */
  unsettledGrossLkr: number;
  newUsers: number;
  /** LKR paid out by sales completed that day */
  soldLkr: number;
  sales: number;
}

export interface AnalyticsBreakdowns {
  /** Every member, per stored (pre-CeyPass) KYC status: no longer updated */
  kyc: { status: string; count: number }[];
  /**
   * Every member, per CeyPass status (connected, not_connected,
   * needs_reconnect, on_hold: as on the members list)
   */
  ceypass: { status: string; count: number }[];
  /** Active subscriptions, per package */
  activePlans: {
    packageId: string | null;
    name: string;
    frequency: string | null;
    amountLkr: number | null;
    count: number;
  }[];
  /** Sell orders created in the window, per status */
  sellStatuses: { status: string; count: number }[];
}

/** A COUNT(*) */
const num = (value: unknown): number => Number(value ?? 0);
/** A SUM of a money/sats column: summed in SQL (numeric), serialized here */
const amount = (value: unknown): number =>
  toApiNumber(value as string | number | null);

/**
 * Read-only aggregates for the admin dashboard. "Collected" means SETTLED
 * SUCCESS payments (the member got their sats). SUCCESS payments not settled
 * (awaiting payout, never confirmed by PayHere, stopped) are reported apart,
 * so a forged or stuck payment never inflates revenue. Chargebacks, pending
 * and failed payments are excluded. Member counts leave out retired members
 * (folded into another by the CeyPass switchover; they never hold data).
 */
@Injectable()
export class AdminAnalyticsService {
  constructor(private readonly knexService: KnexService) {}

  private get knex() {
    return this.knexService.knex;
  }

  async summary(): Promise<AnalyticsSummary> {
    const { rows } = await this.knex.raw<{
      rows: Record<string, string | null>[];
    }>(`
      select
        (select count(*) from "user" where retired_at is null) as users_total,
        (select count(*) from "user" where retired_at is null and kyc_status = 'APPROVED') as users_kyc_approved,
        (select count(*) from "user" where retired_at is null and ceypass_link_id is not null and ceypass_state is null) as users_ceypass_connected,
        (select count(*) from "user" where retired_at is null and created_at >= now() - interval '30 days') as users_new_30d,
        (select count(*) from subscription where is_active) as subs_active,
        (select count(*) from subscription) as subs_total,
        s.*,
        p.*
      from (
        select
          count(*) filter (where status = 'COMPLETED') as sells_completed,
          coalesce(sum(amount_lkr) filter (where status = 'COMPLETED'), 0) as sells_paid_out,
          coalesce(sum(amount_lkr) filter (where status = 'COMPLETED' and completed_at >= now() - interval '30 days'), 0) as sells_paid_out_30d,
          coalesce(sum(gross_lkr) filter (where status = 'COMPLETED'), 0) as sells_gross,
          coalesce(sum(fee_lkr) filter (where status = 'COMPLETED'), 0) as sells_fees,
          coalesce(sum(fee_lkr) filter (where status = 'COMPLETED' and completed_at >= now() - interval '30 days'), 0) as sells_fees_30d,
          coalesce(sum(sats) filter (where status = 'COMPLETED'), 0) as sells_sats,
          count(*) filter (where status in ('COLLECTING', 'SATS_COLLECTED', 'PAYOUT_PENDING', 'REFUNDING')) as sells_in_flight,
          count(*) filter (where status = 'NEEDS_REVIEW') as sells_needs_review
        from sell_order
      ) s, (
        select
          count(*) filter (where settled) as successful,
          coalesce(sum(gross_amount) filter (where settled), 0) as gross,
          coalesce(sum(net_amount) filter (where settled), 0) as net,
          coalesce(sum(bitcoindeepa_fee_amount) filter (where settled), 0) as bitcoindeepa_fees,
          coalesce(sum(bitcoindeepa_fee_amount) filter (where settled and created_at >= now() - interval '30 days'), 0) as bitcoindeepa_fees_30d,
          coalesce(sum(satoshis_purchased) filter (where settled), 0) as satoshis,
          coalesce(sum(gross_amount) filter (where settled and created_at >= now() - interval '30 days'), 0) as gross_30d,
          count(*) filter (where not settled and refunded_at is null) as unsettled,
          coalesce(sum(gross_amount) filter (where not settled and refunded_at is null), 0) as unsettled_gross,
          coalesce(sum(satoshis_purchased) filter (where not settled and refunded_at is null), 0) as unsettled_satoshis
        from "transaction"
        where status = 'SUCCESS'
      ) p
    `);
    const r = rows[0];

    return {
      users: {
        total: num(r.users_total),
        kycApproved: num(r.users_kyc_approved),
        ceypassConnected: num(r.users_ceypass_connected),
        newLast30Days: num(r.users_new_30d),
      },
      subscriptions: {
        active: num(r.subs_active),
        total: num(r.subs_total),
      },
      payments: {
        successful: num(r.successful),
        grossLkr: amount(r.gross),
        netLkr: amount(r.net),
        bitcoindeepaFeesLkr: amount(r.bitcoindeepa_fees),
        bitcoindeepaFeesLkrLast30Days: amount(r.bitcoindeepa_fees_30d),
        satoshis: amount(r.satoshis),
        grossLkrLast30Days: amount(r.gross_30d),
      },
      unsettled: {
        count: num(r.unsettled),
        grossLkr: amount(r.unsettled_gross),
        satoshis: amount(r.unsettled_satoshis),
      },
      sells: {
        completed: num(r.sells_completed),
        paidOutLkr: amount(r.sells_paid_out),
        paidOutLkrLast30Days: amount(r.sells_paid_out_30d),
        grossLkr: amount(r.sells_gross),
        feesLkr: amount(r.sells_fees),
        feesLkrLast30Days: amount(r.sells_fees_30d),
        satoshis: amount(r.sells_sats),
        inFlight: num(r.sells_in_flight),
        needsReview: num(r.sells_needs_review),
      },
    };
  }

  /**
   * A range in days. 'all' runs from the day (Sri Lanka time) of the first
   * member, payment or sale to today, so the daily series starts with the
   * first activity; 1 when there is none yet.
   */
  async rangeDays(range: AnalyticsRange): Promise<number> {
    if (range !== 'all') return range;
    const { rows } = await this.knex.raw<{ rows: { days: string | null }[] }>(
      `
      select greatest(1, (now() at time zone :tz)::date - (least(
        (select min(created_at) from "user"),
        (select min(created_at) from "transaction"),
        (select min(completed_at) from sell_order)
      ) at time zone :tz)::date + 1) as days
      `,
      { tz: TZ },
    );
    return num(rows[0]?.days ?? 1);
  }

  /** One row per day (zero-filled) for the last `days` days, today included. */
  async daily(days: number): Promise<DailyPoint[]> {
    const { rows } = await this.knex.raw<{
      rows: {
        date: string;
        gross: string;
        payments: string;
        unsettled_gross: string;
        new_users: string;
        sold: string;
        sales: string;
      }[];
    }>(
      `
      with days as (
        select generate_series(
          (now() at time zone :tz)::date - (:days::int - 1),
          (now() at time zone :tz)::date,
          interval '1 day'
        )::date as date
      ),
      payments as (
        select (created_at at time zone :tz)::date as date,
               coalesce(sum(gross_amount) filter (where settled), 0) as gross,
               count(*) filter (where settled) as payments,
               coalesce(sum(gross_amount) filter (where not settled and refunded_at is null), 0) as unsettled_gross
        from "transaction"
        where status = 'SUCCESS'
          and created_at >= now() - make_interval(days => :days::int + 1)
        group by 1
      ),
      users as (
        select (created_at at time zone :tz)::date as date, count(*) as new_users
        from "user"
        where retired_at is null
          and created_at >= now() - make_interval(days => :days::int + 1)
        group by 1
      ),
      sales as (
        select (completed_at at time zone :tz)::date as date,
               coalesce(sum(amount_lkr), 0) as sold,
               count(*) as sales
        from sell_order
        where status = 'COMPLETED'
          and completed_at >= now() - make_interval(days => :days::int + 1)
        group by 1
      )
      select to_char(d.date, 'YYYY-MM-DD') as date,
             coalesce(p.gross, 0) as gross,
             coalesce(p.payments, 0) as payments,
             coalesce(p.unsettled_gross, 0) as unsettled_gross,
             coalesce(u.new_users, 0) as new_users,
             coalesce(s.sold, 0) as sold,
             coalesce(s.sales, 0) as sales
      from days d
      left join payments p using (date)
      left join users u using (date)
      left join sales s using (date)
      order by d.date
      `,
      { tz: TZ, days },
    );

    return rows.map((row) => ({
      date: row.date,
      grossLkr: amount(row.gross),
      payments: num(row.payments),
      unsettledGrossLkr: amount(row.unsettled_gross),
      newUsers: num(row.new_users),
      soldLkr: amount(row.sold),
      sales: num(row.sales),
    }));
  }

  /**
   * Members per KYC status, active plans per package, and sell orders created
   * in the last `days` days per status (the KYC funnel, plans and sell orders
   * widgets).
   */
  async breakdowns(days: number): Promise<AnalyticsBreakdowns> {
    const knex = this.knex;
    const [kyc, ceypass, plans, sells] = await Promise.all([
      knex('user')
        .whereNull('retired_at')
        .select(knex.raw("coalesce(kyc_status::text, 'NOT_STARTED') as status"))
        .count('* as count')
        .groupByRaw('1') as unknown as Promise<
        { status: string; count: string }[]
      >,
      knex('user')
        .whereNull('retired_at')
        .select(
          knex.raw(
            `coalesce(ceypass_state::text, case when ceypass_link_id is null then 'not_connected' else 'connected' end) as status`,
          ),
        )
        .count('* as count')
        .groupByRaw('1') as unknown as Promise<
        { status: string; count: string }[]
      >,
      knex('subscription as s')
        .leftJoin('package as p', 'p.id', 's.package_id')
        .where('s.is_active', true)
        .select('p.id as package_id', 'p.name', 'p.frequency', 'p.amount')
        .count('* as count')
        .groupBy('p.id', 'p.name', 'p.frequency', 'p.amount')
        .orderBy('count', 'desc') as unknown as Promise<
        {
          package_id: string | null;
          name: string | null;
          frequency: string | null;
          amount: string | number | null;
          count: string;
        }[]
      >,
      knex('sell_order')
        .where(
          'created_at',
          '>=',
          knex.raw(
            '((now() at time zone ?)::date - (?::int - 1))::timestamp at time zone ?',
            [TZ, days, TZ],
          ),
        )
        .select('status')
        .count('* as count')
        .groupBy('status') as unknown as Promise<
        { status: string; count: string }[]
      >,
    ]);

    return {
      kyc: kyc.map((r) => ({
        status: r.status,
        count: num(r.count),
      })),
      ceypass: ceypass.map((r) => ({
        status: r.status,
        count: num(r.count),
      })),
      activePlans: plans.map((r) => ({
        packageId: r.package_id,
        name: r.name ?? 'Unknown plan',
        frequency: r.frequency,
        amountLkr: r.amount === null ? null : amount(r.amount),
        count: num(r.count),
      })),
      sellStatuses: sells.map((r) => ({
        status: r.status,
        count: num(r.count),
      })),
    };
  }
}
