import { AdminBuyersService, bucketSql } from './admin-buyers.service';
import { PERIOD_CONFIG, priceChangePct } from './buyers-vs-price.periods';

const rows = (r: unknown[]) => Promise.resolve({ rows: r });

function setup(cached: unknown = null) {
  const raw = jest.fn((sql: string) => {
    if (sql.includes('order by btc_lkr desc'))
      return rows([{ created_at: '2026-12-03T04:30:00Z' }]);
    if (sql.includes('from exchange_rate_log'))
      return rows([
        { t: '1000', lkr: '25000000' },
        { t: '2000', lkr: '23500000' },
      ]);
    if (sql.includes('count(distinct'))
      return rows([{ members: '2', buys: '3', lkr: '300', sats: '1200' }]);
    if (sql.includes('group by 1, u.id'))
      return rows([
        {
          t: '2000',
          member_id: '2',
          handle: 'b',
          seed: 's2',
          lkr: '100',
          sats: '400',
          price: '23500000.4',
          n: '1',
        },
        {
          t: '1000',
          member_id: '1',
          handle: 'a',
          seed: 's1',
          lkr: '200',
          sats: '800',
          price: '25000000',
          n: '2',
        },
      ]);
    return rows([
      {
        member_id: '1',
        handle: 'a',
        seed: 's1',
        lkr: '200',
        sats: '800',
        n: '2',
      },
    ]);
  });
  const redis = {
    get: jest.fn(() => Promise.resolve(cached)),
    set: jest.fn(() => Promise.resolve()),
  };
  const service = new AdminBuyersService(
    { knex: { raw } } as never,
    redis as never,
  );
  return { service, raw, redis };
}

describe('AdminBuyersService', () => {
  it('shapes price, buys (oldest first), top and stats', async () => {
    const { service } = setup();
    const out = await service.buyersVsPrice('7d', false);
    expect(out.price).toHaveLength(2);
    expect(out.buys.map((b) => b.handle)).toEqual(['a', 'b']);
    expect(out.buys[1].priceLkr).toBe(23500000);
    expect(out.stats).toMatchObject({ members: 2, buys: 3 });
    expect(out.stats.priceChangePct).toBe(-6);
    expect(out.top[0]).toMatchObject({ handle: 'a', buys: 2 });
  });

  it('exposes only handle, avatar seed and amounts per member', async () => {
    const { service } = setup();
    const out = await service.buyersVsPrice('24h', false);
    expect(Object.keys(out.buys[0]).sort()).toEqual([
      'avatarSeed',
      'count',
      'handle',
      'lkr',
      'memberId',
      'priceLkr',
      'sats',
      't',
    ]);
  });

  it('starts "dip" at the 7-day high', async () => {
    const { service } = setup();
    const out = await service.buyersVsPrice('dip', false);
    expect(out.from).toBe(Date.parse('2026-12-03T04:30:00Z'));
  });

  it('filters DCA out only when asked', async () => {
    const a = setup();
    await a.service.buyersVsPrice('24h', true);
    expect(
      a.raw.mock.calls.some(([s]) => String(s).includes("'ONE_TIME'")),
    ).toBe(true);
    const b = setup();
    await b.service.buyersVsPrice('24h', false);
    expect(
      b.raw.mock.calls.some(([s]) => String(s).includes("'ONE_TIME'")),
    ).toBe(false);
  });

  it('counts only settled SUCCESS payments, in every buy query', async () => {
    const { service, raw } = setup();
    await service.buyersVsPrice('7d', false);
    const buyQueries = raw.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => sql.includes('"transaction" t'));
    expect(buyQueries).toHaveLength(3);
    for (const sql of buyQueries) {
      expect(sql).toContain("t.status = 'SUCCESS' and t.settled");
    }
  });

  it('weighs the price over priced payments only and skips unpriced buckets', async () => {
    const { service, raw } = setup();
    await service.buyersVsPrice('7d', false);
    const sql = raw.mock.calls
      .map(([q]) => String(q))
      .find((q) => q.includes('group by 1, u.id'))!;
    expect(
      sql.match(/filter \(where t\.btc_price_at_purchase is not null\)/g),
    ).toHaveLength(2);
    expect(sql).toContain('having count(t.btc_price_at_purchase) > 0');
  });

  it('serves a cached answer without touching the database', async () => {
    const cached = { period: '30d' };
    const { service, raw, redis } = setup(cached);
    expect(await service.buyersVsPrice('30d', false)).toBe(cached);
    expect(raw).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('caches a fresh answer for 20 s per period and DCA setting', async () => {
    const { service, redis } = setup();
    await service.buyersVsPrice('1y', true);
    expect(redis.set).toHaveBeenCalledWith(
      'admin:buyers-vs-price:1y:1',
      expect.anything(),
      { ttl: 20 },
    );
  });
});

describe('bucketSql', () => {
  it('starts day buckets at midnight in Sri Lanka', () => {
    expect(bucketSql('t.created_at', 86400)).toBe(
      "extract(epoch from date_trunc('day', t.created_at at time zone 'Asia/Colombo') at time zone 'Asia/Colombo') * 1000",
    );
  });
  it('keeps shorter buckets as epoch multiples', () => {
    expect(bucketSql('created_at', 900)).toBe(
      'floor(extract(epoch from created_at) / 900) * 900 * 1000',
    );
  });
});

describe('periods', () => {
  it('keeps the price line to a few hundred points', () => {
    const span: Record<string, number> = {
      '24h': 1,
      '7d': 7,
      '30d': 30,
      '3m': 90,
    };
    for (const [p, days] of Object.entries(span))
      expect(
        (days * 86400) / PERIOD_CONFIG[p as '7d'].priceBucket,
      ).toBeLessThanOrEqual(300);
  });
  it('priceChangePct handles empty and single series', () => {
    expect(priceChangePct([])).toBeNull();
    expect(priceChangePct([5])).toBeNull();
    expect(priceChangePct([100, 110])).toBe(10);
  });
});
