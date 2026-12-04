import { Injectable } from '@nestjs/common';
import { toApiNumber } from '../../../common/money';
import { KnexService } from '../../knex/knex.service';
import { RedisService } from '../../redis/redis.service';
import {
  PERIOD_CONFIG,
  priceChangePct,
  type BuyersPeriod,
} from './buyers-vs-price.periods';

const CACHE_TTL_SECONDS = 20;
/** Safety bound on avatars drawn; the largest buys win */
const MAX_BUYS = 2000;
const MAX_TOP = 50;

export interface BuyersVsPrice {
  period: BuyersPeriod;
  /** ms epoch */
  from: number;
  to: number;
  bucketSeconds: number;
  price: { t: number; lkr: number }[];
  buys: {
    t: number;
    memberId: string;
    handle: string;
    avatarSeed: string;
    lkr: number;
    sats: number;
    /** LKR per BTC, weighted by amount */
    priceLkr: number;
    count: number;
  }[];
  top: {
    memberId: string;
    handle: string;
    avatarSeed: string;
    lkr: number;
    sats: number;
    buys: number;
  }[];
  stats: {
    members: number;
    buys: number;
    lkr: number;
    sats: number;
    priceChangePct: number | null;
  };
}

type Row = Record<string, string | number | null>;

const TZ = 'Asia/Colombo';

/**
 * SQL for the ms epoch of the bucket `column` falls in. Day-sized buckets
 * start at midnight in Sri Lanka, like the rest of admin analytics; shorter
 * ones are plain epoch multiples. `seconds` comes from PERIOD_CONFIG (a
 * constant), never from the request.
 */
export function bucketSql(column: string, seconds: number): string {
  if (seconds >= 86_400 && seconds % 86_400 === 0) {
    return `extract(epoch from date_trunc('day', ${column} at time zone '${TZ}') at time zone '${TZ}') * 1000`;
  }
  return `floor(extract(epoch from ${column}) / ${seconds}) * ${seconds} * 1000`;
}

/**
 * Payments that count as bought: SUCCESS and settled, as in
 * AdminAnalyticsService. Unsettled ones (held, stopped, or never listed by
 * PayHere, the replay case) would otherwise show up as buyers.
 */
const BOUGHT = `t.status = 'SUCCESS' and t.settled`;

/**
 * Who bought, how much and at what price, over the BTC/LKR line. Admin-only
 * (the controller's guard); the member's handle and avatar seed are all that
 * leaves the database, never contact or bank details.
 */
@Injectable()
export class AdminBuyersService {
  constructor(
    private readonly knexService: KnexService,
    private readonly redis: RedisService,
  ) {}

  private get knex() {
    return this.knexService.knex;
  }

  async buyersVsPrice(
    period: BuyersPeriod,
    oneTimeOnly: boolean,
  ): Promise<BuyersVsPrice> {
    const key = `admin:buyers-vs-price:${period}:${oneTimeOnly ? 1 : 0}`;
    const cached = await this.redis.get<BuyersVsPrice>(key);
    if (cached) return cached;

    const result = await this.compute(period, oneTimeOnly);
    await this.redis.set(key, result, { ttl: CACHE_TTL_SECONDS });
    return result;
  }

  /** The window's start as a Date: the last 7 days' high for "dip" */
  private async windowStart(period: BuyersPeriod): Promise<Date> {
    const { days } = PERIOD_CONFIG[period];
    if (days !== null) return new Date(Date.now() - days * 86_400_000);
    if (period === 'all') return new Date('2020-01-01T00:00:00Z');
    const { rows } = await this.knex.raw<{ rows: Row[] }>(
      `select created_at from exchange_rate_log
       where created_at >= now() - interval '7 days'
       order by btc_lkr desc, created_at desc limit 1`,
    );
    const at = rows[0]?.created_at;
    return at ? new Date(at as string) : new Date(Date.now() - 86_400_000);
  }

  private async compute(
    period: BuyersPeriod,
    oneTimeOnly: boolean,
  ): Promise<BuyersVsPrice> {
    const cfg = PERIOD_CONFIG[period];
    const since = await this.windowStart(period);
    const kindFilter = oneTimeOnly ? `and t.kind = 'ONE_TIME'` : '';
    const handle = `coalesce(u.username, u.tg_username, u.first_name, 'member')`;
    const seed = `coalesce(u.avatar_seed, cast(u.id as text))`;

    const [priceRes, buyRes, topRes, statRes] = await Promise.all([
      this.knex.raw<{ rows: Row[] }>(
        `select ${bucketSql('created_at', cfg.priceBucket)} as t,
                round(avg(btc_lkr)) as lkr
         from exchange_rate_log
         where created_at >= :since
         group by 1 order by 1`,
        { since },
      ),
      this.knex.raw<{ rows: Row[] }>(
        // Weighted price over the priced payments only (btc_price_at_purchase
        // is NULL until the backfill cron prices one); a bucket with none
        // priced yet has no price to plot, so it is left out of the chart
        // (it still counts in top and stats)
        `select ${bucketSql('t.created_at', cfg.buyBucket)} as t,
                cast(u.id as text) as member_id, ${handle} as handle, ${seed} as seed,
                sum(t.gross_amount) as lkr, sum(t.satoshis_purchased) as sats,
                sum(t.gross_amount * t.btc_price_at_purchase)
                    filter (where t.btc_price_at_purchase is not null)
                  / nullif(sum(t.gross_amount)
                    filter (where t.btc_price_at_purchase is not null), 0) as price,
                count(*) as n
         from "transaction" t join "user" u on u.id = t.user_id
         where ${BOUGHT} and t.created_at >= :since ${kindFilter}
         group by 1, u.id, 3, 4
         having count(t.btc_price_at_purchase) > 0
         order by lkr desc limit :max`,
        { since, max: MAX_BUYS },
      ),
      this.knex.raw<{ rows: Row[] }>(
        `select cast(u.id as text) as member_id, ${handle} as handle, ${seed} as seed,
                sum(t.gross_amount) as lkr, sum(t.satoshis_purchased) as sats,
                count(*) as n
         from "transaction" t join "user" u on u.id = t.user_id
         where ${BOUGHT} and t.created_at >= :since ${kindFilter}
         group by u.id, 2, 3
         order by lkr desc limit :top`,
        { since, top: MAX_TOP },
      ),
      this.knex.raw<{ rows: Row[] }>(
        `select count(distinct t.user_id) as members, count(*) as buys,
                coalesce(sum(t.gross_amount), 0) as lkr,
                coalesce(sum(t.satoshis_purchased), 0) as sats
         from "transaction" t
         where ${BOUGHT} and t.created_at >= :since ${kindFilter}`,
        { since },
      ),
    ]);

    const price = priceRes.rows.map((r) => ({
      t: Number(r.t),
      lkr: Number(r.lkr),
    }));
    const stat = statRes.rows[0] ?? {};

    return {
      period,
      from: since.getTime(),
      to: Date.now(),
      bucketSeconds: cfg.buyBucket,
      price,
      buys: buyRes.rows
        .map((r) => ({
          t: Number(r.t),
          memberId: String(r.member_id),
          handle: String(r.handle),
          avatarSeed: String(r.seed),
          lkr: toApiNumber(r.lkr as string),
          sats: toApiNumber(r.sats as string),
          priceLkr: Math.round(Number(r.price)),
          count: Number(r.n),
        }))
        .sort((a, b) => a.t - b.t),
      top: topRes.rows.map((r) => ({
        memberId: String(r.member_id),
        handle: String(r.handle),
        avatarSeed: String(r.seed),
        lkr: toApiNumber(r.lkr as string),
        sats: toApiNumber(r.sats as string),
        buys: Number(r.n),
      })),
      stats: {
        members: Number(stat.members ?? 0),
        buys: Number(stat.buys ?? 0),
        lkr: toApiNumber(stat.lkr as string),
        sats: toApiNumber(stat.sats as string),
        priceChangePct: priceChangePct(price.map((p) => p.lkr)),
      },
    };
  }
}
