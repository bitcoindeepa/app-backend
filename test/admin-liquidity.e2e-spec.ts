import * as request from 'supertest';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';
import {
  createTestApp,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
} from './support/test-app';

const DAY = 24 * 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const DCA_TG_ID = '7000000001';
const MULTISIG_TG_ID = '7000000002';

describe('Admin liquidity (e2e)', () => {
  let ctx: TestContext;
  let cookies: string[];
  const http = () => request(ctx.app.getHttpServer());
  const get = () =>
    http()
      .get('/admin/liquidity')
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies);

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    process.env.BITCOINDEEPA_TG_ID_DCA = DCA_TG_ID;
    process.env.BITCOINDEEPA_TG_ID_CEYLONCASH_MULTISIG = MULTISIG_TG_ID;
    await resetData(ctx);
    cookies = await signInAdmin(ctx);
    ctx.bitcoinDeepa.getUserBalance.mockImplementation((id: number) =>
      Promise.resolve(
        String(id) === DCA_TG_ID
          ? {
              success: true,
              balance: 60_000,
              available_balance: 50_000,
              pot_balance: 10_000,
            }
          : { success: true, balance: 2_000_000, available_balance: 2_000_000 },
      ),
    );

    await ctx.knex('subscription').insert({
      payhere_sub_id: 'S1',
      user_id: USER,
      package_id: PACKAGE_WEEKLY,
      is_active: true,
    });
    const tx = (
      id: string,
      sats: number | null,
      created_at: Date,
      extra: Record<string, unknown> = {},
    ) => ({
      payhere_pay_id: id,
      payhere_sub_id: 'S1',
      user_id: USER,
      status: 'SUCCESS',
      gross_amount: 1000,
      net_amount: 980,
      satoshis_purchased: sats,
      created_at,
      settled: true,
      ...extra,
    });
    await ctx.knex('transaction').insert([
      // 140,000 paid out in the last 14 days = 10,000 a day
      tx('T1', 100_000, ago(2 * DAY)),
      tx('T2', 40_000, ago(10 * DAY)),
      // older than the window
      tx('T3', 999_999, ago(20 * DAY)),
      // owed: still to be sent
      tx('T4', 5_000, ago(1 * DAY), { settled: false }),
      // held or refunded: not owed
      tx('T5', 7_000, ago(1 * DAY), { settled: false, hold_reason: 'late' }),
      tx('T6', 8_000, ago(1 * DAY), {
        settled: false,
        hold_reason: 'late',
        refunded_at: new Date(),
      }),
      // stopped: attempts used up, not waiting on a bot approval
      tx('T8', 9_000, ago(1 * DAY), { settled: false, retry_count: 5 }),
      // attempts used up but waiting on a bot approval: still owed
      tx('T9', 1_000, ago(1 * DAY), {
        settled: false,
        retry_count: 5,
        bot_send_id: 'appr-1',
      }),
      // waiting for the price backfill
      tx('T10', null, ago(1 * DAY), { settled: false }),
      // not a payout
      tx('T7', 50_000, ago(1 * DAY), { status: 'FAILED', settled: false }),
    ]);
  });

  afterEach(() => {
    delete process.env.BITCOINDEEPA_TG_ID_DCA;
    delete process.env.BITCOINDEEPA_TG_ID_CEYLONCASH_MULTISIG;
  });

  it('needs an admin session', async () => {
    await http().get('/admin/liquidity').expect(401);
  });

  it('shows the wallets and when the DCA wallet needs a top-up', async () => {
    const { body } = await get().expect(200);
    expect(ctx.bitcoinDeepa.getUserBalance).toHaveBeenCalledWith(
      Number(DCA_TG_ID),
    );
    expect(body.btcLkr).toBe(21_450_000);
    expect(body.wallets).toEqual([
      expect.objectContaining({
        key: 'dca',
        configured: true,
        ok: true,
        balanceSats: 60_000,
        availableSats: 50_000,
        potSats: 10_000,
        availableLkr: '10725.00',
      }),
      expect.objectContaining({
        key: 'ceyloncash_multisig',
        ok: true,
        balanceSats: 2_000_000,
        availableSats: 2_000_000,
      }),
    ]);
    expect(body.dca).toMatchObject({
      status: 'ok',
      avgDailyOutflowSats: 10_000,
      owedSats: 6_000,
      owedCount: 2,
      stoppedSats: 9_000,
      stoppedCount: 1,
      unpricedCount: 1,
      lowThresholdSats: 36_000,
      targetSats: 146_000,
      suggestedTopUpSats: 100_000,
      suggestedTopUpLkr: '21450.00',
      daysOfCover: 4.4,
    });
  });

  it('reports a wallet without a Telegram ID or a balance', async () => {
    delete process.env.BITCOINDEEPA_TG_ID_CEYLONCASH_MULTISIG;
    ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
      success: false,
      message: 'User not found or has no wallet',
    });
    const { body } = await get().expect(200);
    expect(body.wallets[0]).toMatchObject({
      key: 'dca',
      configured: true,
      ok: false,
      error: 'User not found or has no wallet',
      availableSats: null,
    });
    expect(body.wallets[1]).toMatchObject({
      configured: false,
      ok: false,
    });
    expect(body.dca).toBeNull();
  });
});
