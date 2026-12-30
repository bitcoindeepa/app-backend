import { createHash } from 'crypto';
import {
  DCA_SUMMARY_TTL_SECONDS,
  isPurchaseSettlement,
  matchSalePayments,
  parseAmount,
  TransactionService,
} from './transaction.service';
import { saleCollectMemo } from '../sell/sell.constants';
import { PayHereNotificationDto } from './dto/payhere-notification.dto';

const md5U = (s: string) =>
  createHash('md5').update(s).digest('hex').toUpperCase();

const SECRET = 'merchant-secret';

function signed(
  overrides: Partial<PayHereNotificationDto> = {},
): PayHereNotificationDto {
  const n = {
    merchant_id: '1220000',
    order_id: 'order-1',
    payment_id: '320000000001',
    subscription_id: '420000000001',
    payhere_amount: '1000.00',
    payhere_currency: 'LKR',
    status_code: '2',
    ...overrides,
  } as PayHereNotificationDto;
  n.md5sig =
    overrides.md5sig ??
    md5U(
      n.merchant_id +
        n.order_id +
        n.payhere_amount +
        n.payhere_currency +
        n.status_code +
        md5U(SECRET),
    );
  return n;
}

describe('parseAmount', () => {
  it.each([
    ['1000.00', '1000'],
    ['1234.56', '1234.56'],
    // parseFloat would read this as 1
    ['1,000.00', '1000'],
    ['0.00', '0'],
    // more precision than a double keeps
    ['123456789012345.678', '123456789012345.678'],
  ])('reads %s as %s', (value, amount) => {
    expect(parseAmount(value)).toBe(amount);
  });

  it.each(['', 'abc', '10.5LKR', '-5.00', 'NaN'])('refuses %p', (value) => {
    expect(parseAmount(value)).toBeNull();
  });
});

describe('TransactionService (pure logic)', () => {
  // Only the pure methods are exercised here; DB-backed flows are e2e.
  const service = new TransactionService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const original = process.env.PAYHERE_MERCHANT_SECRET;

  beforeEach(() => {
    process.env.PAYHERE_MERCHANT_SECRET = SECRET;
  });
  afterAll(() => {
    process.env.PAYHERE_MERCHANT_SECRET = original;
  });

  describe('isValidPayHereSignature', () => {
    it('accepts a correctly signed notification', () => {
      expect(service.isValidPayHereSignature(signed())).toBe(true);
    });

    it('accepts a lowercase md5sig', () => {
      const n = signed();
      n.md5sig = n.md5sig.toLowerCase();
      expect(service.isValidPayHereSignature(n)).toBe(true);
    });

    it.each(['order_id', 'payhere_amount', 'status_code', 'merchant_id'])(
      'rejects when signed field %s is changed',
      (field) => {
        const n = signed();
        (n as unknown as Record<string, string>)[field] += '9';
        expect(service.isValidPayHereSignature(n)).toBe(false);
      },
    );

    it('ignores unsigned fields (custom_1/payment_id are not covered)', () => {
      const n = signed();
      n.custom_1 = 'someone-else';
      n.payment_id = 'other';
      expect(service.isValidPayHereSignature(n)).toBe(true);
    });

    it('rejects when the merchant secret is not configured', () => {
      delete process.env.PAYHERE_MERCHANT_SECRET;
      expect(service.isValidPayHereSignature(signed())).toBe(false);
    });

    it('rejects a garbage signature', () => {
      expect(service.isValidPayHereSignature(signed({ md5sig: 'BAD' }))).toBe(
        false,
      );
    });
  });

  describe('getPayHereStatusMapped', () => {
    it.each([
      ['2', 'SUCCESS'],
      ['0', 'PENDING'],
      ['-1', 'CANCELLED'],
      ['-2', 'FAILED'],
      ['-3', 'CHARGEBACK'],
      ['99', 'FAILED'],
    ])('maps %s to %s', (code, status) => {
      expect(service.getPayHereStatusMapped(code)).toBe(status);
    });
  });
});

describe('matchSalePayments', () => {
  const order = (id: string, sats: number, lkr: number, createdAt: string) => ({
    id,
    sats: String(sats),
    amount_lkr: String(lkr),
    created_at: createdAt,
  });
  const payment = (amount: number, lkr: number, time: string, extra = {}) => ({
    direction: 'outgoing',
    success: true,
    amount,
    memo: saleCollectMemo(lkr),
    time,
    ...extra,
  });

  it("marks the outgoing payment with the sale's sats and memo", () => {
    const rows = [
      payment(20000, 5792, '2026-11-19T10:01:00Z'),
      {
        direction: 'incoming',
        success: true,
        amount: 20000,
        time: '2026-11-19T10:02:00Z',
      },
    ];
    const orders = [order('a', 20000, 5792, '2026-11-19T10:00:00Z')];
    expect([...matchSalePayments(rows, orders)]).toEqual([[0, 'a']]);
  });

  it('ignores a transfer with another memo, amount, a failure or one made before the sale', () => {
    const orders = [order('a', 20000, 5792, '2026-11-19T10:00:00Z')];
    const rows = [
      payment(20000, 5792, '2026-11-19T10:01:00Z', { memo: 'Coffee' }),
      payment(19999, 5792, '2026-11-19T10:01:00Z'),
      payment(20000, 5792, '2026-11-19T10:01:00Z', { success: false }),
      payment(20000, 5792, '2026-11-19T09:59:00Z'),
    ];
    expect(matchSalePayments(rows, orders).size).toBe(0);
  });

  it("matches the bot's wrapped collect memo", () => {
    const orders = [order('a', 1478, 300.07, '2026-11-20T09:46:00Z')];
    const rows = [
      payment(1478, 300.07, '2026-11-20T09:47:00Z', {
        memo: `💰 Collect by @BitcoinDeepaDCA from @naween_95. Memo: ${saleCollectMemo(300.07)}`,
      }),
    ];
    expect([...matchSalePayments(rows, orders)]).toEqual([[0, 'a']]);
  });

  it('matches by payment hash first, whatever the memo says', () => {
    const orders = [
      {
        ...order('a', 20000, 5792, '2026-11-19T10:00:00Z'),
        bot_payment_hash: 'h-a',
      },
      {
        ...order('b', 20000, 5792, '2026-11-19T11:00:00Z'),
        bot_payment_hash: 'h-b',
      },
    ];
    const rows = [
      // Both after b was created: by memo alone, the first would go to b
      payment(20000, 5792, '2026-11-19T11:01:00Z', {
        payment_hash: 'h-a',
        memo: 'anything',
      }),
      payment(20000, 5792, '2026-11-19T11:02:00Z', { payment_hash: 'h-b' }),
    ];
    expect([...matchSalePayments(rows, orders)]).toEqual([
      [0, 'a'],
      [1, 'b'],
    ]);
  });

  it('gives two equal sales one payment each', () => {
    const orders = [
      order('a', 20000, 5792, '2026-11-19T10:00:00Z'),
      order('b', 20000, 5792, '2026-11-19T11:00:00Z'),
    ];
    const rows = [
      payment(20000, 5792, '2026-11-19T11:01:00Z'),
      payment(20000, 5792, '2026-11-19T10:01:00Z'),
      payment(20000, 5792, '2026-11-19T12:00:00Z'), // a third: no sale left
    ];
    expect([...matchSalePayments(rows, orders).keys()].sort()).toEqual([0, 1]);
  });
});

describe('isPurchaseSettlement', () => {
  const ok = { amount: 500, success: true, payment_hash: 'h1' };

  it('needs the same sats', () => {
    expect(
      isPurchaseSettlement(
        { ...ok, amount: 499 },
        { settled: true, sats: 500 },
      ),
    ).toBe(false);
  });

  it('by memo alone when the purchase has no hash', () => {
    expect(isPurchaseSettlement(ok, { settled: true, sats: 500 })).toBe(true);
    expect(isPurchaseSettlement(ok, { settled: false, sats: 500 })).toBe(false);
  });

  it('by hash when the purchase has one: a copied memo is not enough', () => {
    const p = { settled: true, sats: 500, paymentHash: 'h1' };
    expect(isPurchaseSettlement(ok, p)).toBe(true);
    expect(isPurchaseSettlement({ ...ok, payment_hash: 'other' }, p)).toBe(
      false,
    );
    expect(isPurchaseSettlement({ amount: 500, success: true }, p)).toBe(false);
  });

  it('hides a failed attempt either way', () => {
    expect(
      isPurchaseSettlement(
        { amount: 500, success: false },
        { settled: false, sats: 500 },
      ),
    ).toBe(true);
  });
});

describe('wallet summary total_lkr', () => {
  const rate = { btcLkr: 19_654_342.2, btcUsd: 59_182, usdtLkr: 332.1 };
  const botBalance = {
    success: true,
    balance: 152_340,
    // The bot prices with another BTC/USD and the bank USD rate (~1% more)
    balance_lkr: '30,342.75',
  };

  const serviceWith = ({
    btcLkr = rate as typeof rate | null,
    balance = botBalance as Record<string, unknown>,
  } = {}) =>
    new TransactionService(
      {} as never,
      {
        getBtcLkrRate: jest.fn().mockResolvedValue(btcLkr),
        getBitcoin24HrChange: jest.fn().mockResolvedValue(1.8),
      } as never,
      {} as never,
      {} as never,
      {
        isConfigured: () => true,
        getUserBalance: jest.fn().mockResolvedValue(balance),
      } as never,
      {} as never,
      {} as never,
    );

  // The method under test is private: it's all the summary's market part
  const market = (service: TransactionService) =>
    service['fetchBalanceAndMarket']('1001');

  it('prices the balance with our own BTC/LKR, not the bot’s balance_lkr', async () => {
    await expect(market(serviceWith())).resolves.toMatchObject({
      total_balance: 152_340,
      total_lkr: '29941.42',
      total_lkr_source: 'ours',
      balance_available: true,
      current_btc_price: { usd: 59_182, lkr: 19_654_342.2 },
    });
  });

  it('falls back to the bot’s figure while our price is down, in the same format', async () => {
    await expect(market(serviceWith({ btcLkr: null }))).resolves.toMatchObject({
      total_balance: 152_340,
      // The bot sends '30,342.75': no thousands separators, like our own figure
      total_lkr: '30342.75',
      total_lkr_source: 'bot',
      current_btc_price: undefined,
    });
  });

  it('falls back to 0.00 when the bot sends no usable balance_lkr', async () => {
    for (const balance_lkr of [undefined, '', 'n/a']) {
      await expect(
        market(
          serviceWith({
            btcLkr: null,
            balance: { ...botBalance, balance_lkr },
          }),
        ),
      ).resolves.toMatchObject({ total_lkr: '0.00' });
    }
  });

  it('stays 0.00 when the wallet balance is unavailable', async () => {
    await expect(
      market(serviceWith({ balance: { success: false } })),
    ).resolves.toMatchObject({
      total_balance: 0,
      total_lkr: '0.00',
      balance_available: false,
    });
  });
});

describe('TransactionService wallet balance (dca-summary)', () => {
  const build = (balance: Record<string, unknown>) => {
    const bitcoinDeepa = {
      isConfigured: () => true,
      getUserBalance: jest.fn().mockResolvedValue(balance),
    };
    const price = {
      getBtcLkrRate: jest.fn().mockResolvedValue(null),
      getBitcoin24HrChange: jest.fn().mockResolvedValue(null),
    };
    const service = new TransactionService(
      {} as never,
      price as never,
      {} as never,
      {} as never,
      bitcoinDeepa as never,
      {} as never,
      {} as never,
    );
    return (
      service as unknown as {
        fetchBalanceAndMarket: (id: string) => Promise<Record<string, unknown>>;
      }
    ).fetchBalanceAndMarket('42');
  };

  it('shows pot sats apart from what the member can spend', async () => {
    const pots = [
      { name: 'rent', balance: 3_000 },
      { name: 'trip', balance: 1_500 },
    ];
    await expect(
      build({
        success: true,
        balance: 10_000,
        balance_lkr: '3,000.00',
        available_balance: 5_500,
        pot_balance: 4_500,
        pots,
      }),
    ).resolves.toMatchObject({
      total_balance: 10_000,
      spendable_balance: 5_500,
      pot_balance: 4_500,
      pots,
      balance_available: true,
    });
  });

  it('treats a bot without pot fields as all spendable', async () => {
    await expect(
      build({ success: true, balance: 7_000, balance_lkr: '1.00' }),
    ).resolves.toMatchObject({
      total_balance: 7_000,
      spendable_balance: 7_000,
      pot_balance: 0,
      pots: [],
    });
  });

  it('is all zeros when the balance can’t be read', async () => {
    await expect(
      build({ success: false, message: 'down' }),
    ).resolves.toMatchObject({
      balance_available: false,
      spendable_balance: 0,
      pot_balance: 0,
      pots: [],
    });
  });
});

describe('TransactionService dca-summary cache', () => {
  it('caches the summary for 10 seconds, also without a balance', async () => {
    for (const success of [true, false]) {
      const redis = {
        get: jest.fn().mockResolvedValue(null),
        set: jest.fn().mockResolvedValue(undefined),
      };
      // knex('transaction').where().whereNotNull().where() → no purchases
      const knex = jest.fn(() => ({
        where: () => ({
          whereNotNull: () => ({ where: () => Promise.resolve([]) }),
        }),
      }));
      const service = new TransactionService(
        { knex } as never,
        {
          getBtcLkrRate: jest.fn().mockResolvedValue(null),
          getBitcoin24HrChange: jest.fn().mockResolvedValue(null),
        } as never,
        redis as never,
        {} as never,
        {
          isConfigured: () => true,
          getUserBalance: jest
            .fn()
            .mockResolvedValue(
              success ? { success, balance: 1 } : { success, message: 'x' },
            ),
        } as never,
        {} as never,
        {} as never,
      );
      await service.getDCASummaryForUser('42');
      expect(redis.set).toHaveBeenCalledWith(
        expect.stringContaining('42'),
        expect.objectContaining({ balance_available: success }),
        { ttl: DCA_SUMMARY_TTL_SECONDS },
      );
    }
    expect(DCA_SUMMARY_TTL_SECONDS).toBe(10);
  });
});
