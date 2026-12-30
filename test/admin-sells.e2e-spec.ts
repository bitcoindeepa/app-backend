import * as request from 'supertest';
import {
  createTestApp,
  OTHER_USER,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';

describe('Admin sells and sell analytics (e2e)', () => {
  let ctx: TestContext;
  let cookies: string[];
  const get = (path: string) =>
    request(ctx.app.getHttpServer())
      .get(path)
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies);

  const ids = {
    completed: '11111111-1111-4111-8111-111111111111',
    review: '22222222-2222-4222-8222-222222222222',
    collecting: '33333333-3333-4333-8333-333333333333',
  };

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    await resetData(ctx);
    cookies = await signInAdmin(ctx);
    const [bank] = await ctx
      .knex('user_bank_account')
      .insert({
        user_id: USER,
        bank_code: 7010,
        bank_name: 'Bank of Ceylon',
        account_number: '0012345678',
        account_name: 'Test User',
        status: 'VERIFIED',
        statement_key: `statements/${USER}/s.pdf`,
      })
      .returning('id');
    const order = (
      id: string,
      status: string,
      sats: number,
      amount: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      user_id: USER,
      user_bank_account_id: bank.id,
      status,
      sats,
      fee_basis_points: 100,
      btc_lkr_buying_rate: 21450000,
      gross_lkr: amount + 50,
      fee_lkr: 20,
      bank_charge_lkr: 30,
      amount_lkr: amount,
      expires_at: new Date(),
      ...extra,
    });
    await ctx.knex('sell_order').insert([
      order(ids.completed, 'COMPLETED', 100000, 21400, {
        completed_at: new Date(),
        created_at: new Date(Date.now() - 2 * 3_600_000),
      }),
      order(ids.review, 'NEEDS_REVIEW', 50000, 10650, {
        failure_reason: 'payout outcome unknown',
        created_at: new Date(Date.now() - 3_600_000),
      }),
      order(ids.collecting, 'COLLECTING', 20000, 4240, {
        collect_state: 'pending',
      }),
    ]);
    await ctx.knex('subscription').insert({
      payhere_sub_id: 'S1',
      user_id: OTHER_USER,
      package_id: PACKAGE_WEEKLY,
      is_active: true,
    });
  });

  it('needs an admin session', async () => {
    await request(ctx.app.getHttpServer()).get('/admin/sells').expect(401);
    await request(ctx.app.getHttpServer())
      .get('/admin/analytics/price')
      .expect(401);
  });

  it('lists sales newest first with the breakdown and a masked bank account', async () => {
    const { body } = await get('/admin/sells').expect(200);
    expect(body).toMatchObject({ total: 3, page: 1, pageSize: 20 });
    expect(body.items.map((s: { id: string }) => s.id)).toEqual([
      ids.collecting,
      ids.review,
      ids.completed,
    ]);
    expect(body.items[0]).toEqual({
      id: ids.collecting,
      createdAt: expect.any(String),
      completedAt: null,
      status: 'COLLECTING',
      collectState: 'pending',
      sats: 20000,
      grossLkr: 4290,
      feeLkr: 20,
      bankChargeLkr: 30,
      amountLkr: 4240,
      btcLkrRate: 21450000,
      failureReason: null,
      user: {
        id: USER,
        telegramId: USER,
        retiredAt: null,
        retiredInto: null,
        name: 'Test User',
        tgUsername: null,
        username: null,
      },
      bank: { name: 'Bank of Ceylon', accountLast4: '5678' },
    });
    expect(JSON.stringify(body)).not.toContain('0012345678');
  });

  it('filters by status and searches by order id, member id or name', async () => {
    const review = await get('/admin/sells?status=NEEDS_REVIEW').expect(200);
    expect(review.body.items).toHaveLength(1);
    expect(review.body.items[0].failureReason).toBe('payout outcome unknown');

    const byId = await get(`/admin/sells?q=${ids.completed}`).expect(200);
    expect(byId.body.items.map((s: { id: string }) => s.id)).toEqual([
      ids.completed,
    ]);
    expect((await get(`/admin/sells?q=${USER}`)).body.total).toBe(3);
    expect((await get('/admin/sells?q=test%20us')).body.total).toBe(3);
    expect((await get('/admin/sells?q=nobody')).body.total).toBe(0);

    await get('/admin/sells?status=NOPE').expect(400);
  });

  it('shows the member usernames and searches by either one', async () => {
    await ctx
      .knex('user')
      .where('id', USER)
      .update({ tg_username: 'Test_TG', username: 'satoshi_fan' });
    const { body } = await get('/admin/sells?q=%40Test_TG').expect(200);
    expect(body.total).toBe(3);
    expect(body.items[0].user).toEqual({
      id: USER,
      telegramId: USER,
      retiredAt: null,
      retiredInto: null,
      name: 'Test User',
      tgUsername: 'Test_TG',
      username: 'satoshi_fan',
    });
    expect((await get('/admin/sells?q=satoshi')).body.total).toBe(3);
  });

  it('adds sells to the summary and the daily series', async () => {
    const summary = await get('/admin/analytics/summary').expect(200);
    expect(summary.body.sells).toEqual({
      completed: 1,
      paidOutLkr: 21400,
      paidOutLkrLast30Days: 21400,
      grossLkr: 21450,
      feesLkr: 20,
      feesLkrLast30Days: 20,
      satoshis: 100000,
      inFlight: 1,
      needsReview: 1,
    });
    const daily = await get('/admin/analytics/daily?days=7').expect(200);
    const today = daily.body.at(-1);
    expect(today).toMatchObject({ soldLkr: 21400, sales: 1 });
  });

  it("adds each member's completed sales to the members list", async () => {
    const { body } = await get(`/admin/members?q=${USER}`).expect(200);
    expect(body.items).toEqual([
      expect.objectContaining({
        id: USER,
        soldSatoshis: 100000,
        receivedLkr: 21400,
      }),
    ]);
  });

  it('breaks down KYC, active plans and sell statuses', async () => {
    const { body } = await get('/admin/analytics/breakdowns?days=7').expect(
      200,
    );
    expect(body.kyc).toEqual(
      expect.arrayContaining([
        { status: 'APPROVED', count: 1 },
        { status: 'NOT_STARTED', count: 1 },
      ]),
    );
    expect(body.activePlans).toEqual([
      {
        packageId: PACKAGE_WEEKLY,
        name: 'Shrimp Weekly',
        frequency: 'weekly',
        amountLkr: 1000,
        count: 1,
      },
    ]);
    expect(body.sellStatuses).toEqual(
      expect.arrayContaining([
        { status: 'COMPLETED', count: 1 },
        { status: 'NEEDS_REVIEW', count: 1 },
        { status: 'COLLECTING', count: 1 },
      ]),
    );
  });

  it('reports the live price and both sides fees', async () => {
    const { body } = await get('/admin/analytics/price').expect(200);
    expect(body).toMatchObject({
      available: true,
      btcLkrRate: 21450000,
      btcUsd: 65000,
      usdtLkr: 330,
      buy: {
        paymentProcessorFeeBasisPoints: expect.any(Number),
        bitcoindeepaFeeBasisPoints: expect.any(Number),
      },
      sell: { feeBasisPoints: expect.any(Number), bankChargeLkr: 30 },
    });
  });
});
