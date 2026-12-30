import * as request from 'supertest';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';
import {
  createTestApp,
  OTHER_USER,
  PACKAGE_MONTHLY,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
} from './support/test-app';

const ago = (ms: number) => new Date(Date.now() - ms);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

describe('Admin analytics (e2e)', () => {
  let ctx: TestContext;
  let cookies: string[];
  const http = () => request(ctx.app.getHttpServer());
  const get = (path: string) =>
    http().get(path).set('Origin', ADMIN_ORIGIN).set('Cookie', cookies);

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    await resetData(ctx);
    cookies = await signInAdmin(ctx);

    await ctx.knex('subscription').insert([
      {
        payhere_sub_id: 'S1',
        user_id: USER,
        package_id: PACKAGE_WEEKLY,
        is_active: true,
      },
      {
        payhere_sub_id: 'S2',
        user_id: OTHER_USER,
        package_id: PACKAGE_MONTHLY,
        is_active: false,
      },
    ]);
    const tx = (
      id: string,
      sub: string,
      status: string,
      gross: number,
      sats: number | null,
      created_at: Date,
      settled = status === 'SUCCESS',
    ) => ({
      payhere_pay_id: id,
      payhere_sub_id: sub,
      status,
      gross_amount: gross,
      net_amount: gross * 0.98,
      bitcoindeepa_fee_amount: gross * 0.01,
      satoshis_purchased: sats,
      created_at,
      settled,
    });
    await ctx.knex('transaction').insert([
      tx('T1', 'S1', 'SUCCESS', 1000, 5000, ago(1 * MIN)),
      tx('T3', 'S1', 'FAILED', 1000, null, ago(2 * MIN)),
      tx('T4', 'S1', 'CHARGEBACK', 1000, 5000, ago(3 * MIN)),
      tx('T2', 'S2', 'SUCCESS', 3000, 15000, ago(40 * DAY)),
      // paid but the sats never went out (e.g. PayHere didn't confirm it)
      tx('T5', 'S1', 'SUCCESS', 2000, 10000, ago(4 * MIN), false),
    ]);
  });

  it('needs an admin session', async () => {
    await http().get('/admin/analytics/summary').expect(401);
  });

  it('summarises users, subscriptions and successful payments', async () => {
    const { body } = await get('/admin/analytics/summary').expect(200);
    expect(body).toEqual({
      users: {
        total: 2,
        kycApproved: 1,
        ceypassConnected: 0,
        newLast30Days: 2,
      },
      subscriptions: { active: 1, total: 2 },
      payments: {
        successful: 2,
        grossLkr: 4000,
        netLkr: 3920,
        bitcoindeepaFeesLkr: 40,
        bitcoindeepaFeesLkrLast30Days: 10,
        satoshis: 20000,
        grossLkrLast30Days: 1000,
      },
      unsettled: { count: 1, grossLkr: 2000, satoshis: 10000 },
      sells: {
        completed: 0,
        paidOutLkr: 0,
        paidOutLkrLast30Days: 0,
        grossLkr: 0,
        feesLkr: 0,
        feesLkrLast30Days: 0,
        satoshis: 0,
        inFlight: 0,
        needsReview: 0,
      },
    });
  });

  it('leaves retired members out of member counts', async () => {
    const id = '7d1c2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
    await ctx.knex('user').insert({
      id,
      account_id: id,
      first_name: 'Retired',
      kyc_status: 'NOT_STARTED',
      retired_at: new Date(),
      retired_into: USER,
    });
    const { body } = await get('/admin/analytics/summary').expect(200);
    expect(body.users).toEqual({
      total: 2,
      kycApproved: 1,
      ceypassConnected: 0,
      newLast30Days: 2,
    });
    const daily = await get('/admin/analytics/daily?days=7').expect(200);
    expect(
      (daily.body as { newUsers: number }[]).reduce(
        (sum, d) => sum + d.newUsers,
        0,
      ),
    ).toBe(2);
    const breakdowns = await get('/admin/analytics/breakdowns').expect(200);
    const kyc = breakdowns.body.kyc as {
      status: string;
      count: number;
    }[];
    expect(kyc.reduce((sum, k) => sum + k.count, 0)).toBe(2);
  });

  it('counts members per CeyPass status, as the members list shows it', async () => {
    const live = await ctx.knex('user').whereNull('retired_at').select('id');
    await ctx
      .knex('user')
      .where({ id: live[0].id })
      .update({ ceypass_link_id: 'link-a', ceypass_state: null });
    await ctx
      .knex('user')
      .where({ id: live[1].id })
      .update({ ceypass_link_id: 'link-b', ceypass_state: 'on_hold' });
    const { body } = await get('/admin/analytics/breakdowns').expect(200);
    const counts = Object.fromEntries(
      (body.ceypass as { status: string; count: number }[]).map((c) => [
        c.status,
        c.count,
      ]),
    );
    expect(counts).toEqual({ connected: 1, on_hold: 1 });
    expect(
      (await get('/admin/analytics/summary').expect(200)).body.users
        .ceypassConnected,
    ).toBe(1);
  });

  it('returns a zero-filled daily series', async () => {
    const { body } = await get('/admin/analytics/daily?days=7').expect(200);
    expect(body).toHaveLength(7);
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Colombo',
    }).format(new Date());
    expect(body[6].date).toBe(today);
    const total = (key: string) =>
      (body as Record<string, number>[]).reduce((sum, d) => sum + d[key], 0);
    expect(total('grossLkr')).toBe(1000);
    expect(total('payments')).toBe(1);
    expect(total('unsettledGrossLkr')).toBe(2000);
    expect(total('newUsers')).toBe(2);

    await get('/admin/analytics/daily?days=10').expect(400);
    await get('/admin/analytics/daily?days=forever').expect(400);
  });

  it('runs the all-time series from the first activity to today', async () => {
    // T2, 40 days ago, is the oldest record; today makes it 41 days
    const { body } = await get('/admin/analytics/daily?days=all').expect(200);
    expect(body).toHaveLength(41);
    const total = (key: string) =>
      (body as Record<string, number>[]).reduce((sum, d) => sum + d[key], 0);
    expect(total('grossLkr')).toBe(4000);
    expect(total('payments')).toBe(2);

    await get('/admin/analytics/breakdowns?days=all').expect(200);
  });
});
