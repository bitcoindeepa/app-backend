import * as request from 'supertest';
import {
  createTestApp,
  PACKAGE_MONTHLY,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

interface Reviews {
  total: number;
  stoppedSettlements: {
    total: number;
    items: {
      paymentId: string;
      failure: string | null;
      failureHint: string | null;
      member: { id: string; name: string } | null;
      satoshis: number | null;
    }[];
  };
  heldBuys: { total: number; items: { paymentId: string }[] };
  salesInReview: { total: number; items: { orderId: string }[] };
  refundsAwaitingApproval: {
    total: number;
    overdue: number;
    overdueAfterHours: number;
    items: {
      orderId: string;
      botTransactionId: string;
      overdue: boolean;
      satoshis: number | null;
      member: {
        id: string;
        tgUsername: string | null;
        username: string | null;
      } | null;
    }[];
  };
  plansStillBilling: {
    total: number;
    items: { subscriptionId: string; endedReason: string }[];
  };
}

describe('Admin settlement reviews (e2e)', () => {
  let ctx: TestContext;
  let cookies: string[];
  let logAlert: jest.SpyInstance;
  const get = (path = '') =>
    request(ctx.app.getHttpServer())
      .get(`/admin/settlement-reviews${path}`)
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies);
  const post = (path: string, body: object = {}) =>
    request(ctx.app.getHttpServer())
      .post(`/admin/settlement-reviews${path}`)
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies)
      .send(body);
  const reviews = async () => (await get().expect(200)).body as Reviews;
  const row = (id: string) =>
    ctx.knex('transaction').where('payhere_pay_id', id).first<{
      retry_count: number;
      last_retry_at: Date | null;
      hold_reason: string | null;
    }>();

  const payment = (values: Record<string, unknown>) =>
    ctx.knex('transaction').insert({
      user_id: USER,
      status: 'SUCCESS',
      gross_amount: 1000,
      btc_price_at_purchase: 21_450_000,
      satoshis_purchased: 4568,
      ...values,
    });

  beforeAll(async () => {
    ctx = await createTestApp();
    logAlert = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined);
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    await resetData(ctx);
    cookies = await signInAdmin(ctx);
    logAlert.mockClear();
    // Stopped a minute ago: the dashboard lists it at once (the Telegram
    // reminder waits 30 min)
    await payment({
      payhere_pay_id: 'STOPPED',
      retry_count: 5,
      last_retry_at: new Date(Date.now() - 60_000),
      settlement_failure: 'AUTH',
    });
    // Still retrying, settled, and waiting for approval in the bot: not listed
    await payment({ payhere_pay_id: 'RETRYING', retry_count: 2 });
    await payment({ payhere_pay_id: 'SETTLED', retry_count: 5, settled: true });
    await payment({
      payhere_pay_id: 'APPROVAL',
      retry_count: 5,
      bot_send_id: 'pending-1',
    });
    await ctx.knex('buy_order').insert({
      order_id: 'order-HELD',
      user_id: USER,
      kind: 'ONE_TIME',
      amount: 1000,
      currency: 'LKR',
      expires_at: new Date(),
    });
    await payment({
      payhere_pay_id: 'HELD',
      kind: 'ONE_TIME',
      payhere_order_id: 'order-HELD',
      hold_reason: 'paid twice',
    });
    await ctx.knex('subscription').insert([
      {
        payhere_sub_id: 'OLD',
        user_id: USER,
        package_id: PACKAGE_WEEKLY,
        is_active: false,
        ended_reason: 'SWITCHED',
        ended_at: new Date(),
        replaced_by_payhere_sub_id: 'NEW',
      },
      {
        payhere_sub_id: 'NEW',
        user_id: USER,
        package_id: PACKAGE_MONTHLY,
        is_active: true,
      },
    ]);
  });

  it('needs an admin session', async () => {
    await request(ctx.app.getHttpServer())
      .get('/admin/settlement-reviews')
      .expect(401);
    await request(ctx.app.getHttpServer())
      .post('/admin/settlement-reviews/payments/STOPPED/retry')
      .set('Origin', ADMIN_ORIGIN)
      .expect(401);
  });

  it('lists every queue with the member and why it stopped', async () => {
    const body = await reviews();
    expect(body.total).toBe(3);
    expect(body.stoppedSettlements.total).toBe(1);
    expect(body.stoppedSettlements.items[0]).toMatchObject({
      paymentId: 'STOPPED',
      failure: 'AUTH',
      satoshis: 4568,
      member: { id: USER },
    });
    expect(body.stoppedSettlements.items[0].failureHint).toContain(
      'signed request',
    );
    expect(body.heldBuys.items.map((i) => i.paymentId)).toEqual(['HELD']);
    expect(body.salesInReview.total).toBe(0);
    expect(body.refundsAwaitingApproval).toMatchObject({ total: 0, items: [] });
    expect(body.plansStillBilling.items).toEqual([
      expect.objectContaining({
        subscriptionId: 'OLD',
        endedReason: 'SWITCHED',
      }),
    ]);
    expect((await get('/pending-count').expect(200)).body).toEqual({
      pending: 3,
    });
  });

  it('lists refunds waiting for approval in the bot, flagged after 25 hours', async () => {
    await ctx
      .knex('user')
      .where('id', USER)
      .update({ tg_username: 'Test_TG', username: 'satoshi_fan' });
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
      hoursAgo: number,
      refundSendId: string | null,
    ) => ({
      id,
      user_id: USER,
      user_bank_account_id: bank.id,
      status,
      sats: 50000,
      fee_basis_points: 100,
      btc_lkr_buying_rate: 21450000,
      gross_lkr: 10700,
      fee_lkr: 20,
      bank_charge_lkr: 30,
      amount_lkr: 10650,
      expires_at: new Date(),
      failure_reason: 'Bank transfer failed',
      refund_send_id: refundSendId,
      updated_at: new Date(Date.now() - hoursAgo * 3_600_000),
    });
    const fresh = '11111111-1111-4111-8111-111111111111';
    const old = '22222222-2222-4222-8222-222222222222';
    await ctx.knex('sell_order').insert([
      order(fresh, 'REFUNDING', 1, 'p2p-fresh'),
      order(old, 'REFUNDING', 26, 'p2p-old'),
      // Refunding without a bot approval, and a refund already done: not listed
      order('33333333-3333-4333-8333-333333333333', 'REFUNDING', 1, null),
      order('44444444-4444-4444-8444-444444444444', 'REFUNDED', 30, 'p2p-done'),
    ]);

    const body = await reviews();
    expect(body.total).toBe(5);
    expect(body.refundsAwaitingApproval).toMatchObject({
      total: 2,
      overdue: 1,
      overdueAfterHours: 25,
    });
    // Oldest first
    expect(body.refundsAwaitingApproval.items).toEqual([
      expect.objectContaining({
        orderId: old,
        botTransactionId: 'p2p-old',
        overdue: true,
        satoshis: 50000,
        member: expect.objectContaining({
          id: USER,
          tgUsername: 'Test_TG',
          username: 'satoshi_fan',
        }),
      }),
      expect.objectContaining({
        orderId: fresh,
        botTransactionId: 'p2p-fresh',
        overdue: false,
      }),
    ]);
    expect((await get('/pending-count').expect(200)).body).toEqual({
      pending: 5,
    });
  });

  it('retries a stopped settlement, audited, and it leaves the list', async () => {
    await post('/payments/STOPPED/retry').expect(200, {
      payhere_pay_id: 'STOPPED',
    });
    expect(await row('STOPPED')).toMatchObject({
      retry_count: 0,
      last_retry_at: null,
    });
    expect((await reviews()).stoppedSettlements.total).toBe(0);
    expect(logAlert).toHaveBeenCalledWith(
      'Settlement',
      expect.stringContaining('STOPPED by admin:'),
      expect.anything(),
    );
    const audit = await ctx
      .knex('audit_log')
      .where({ entity_type: 'transaction', entity_id: 'STOPPED' })
      .first<{ action: string; succeeded: boolean }>();
    expect(audit).toMatchObject({ action: 'UPDATE', succeeded: true });
  });

  it("won't restart a payment that hasn't stopped", async () => {
    for (const id of ['RETRYING', 'SETTLED', 'APPROVAL', 'HELD', 'NOPE']) {
      await post(`/payments/${id}/retry`).expect(404);
    }
    expect(await row('RETRYING')).toMatchObject({ retry_count: 2 });
    expect(await row('APPROVAL')).toMatchObject({ retry_count: 5 });
  });

  it('releases a held buy', async () => {
    await post('/payments/HELD/release-hold').expect(200);
    expect(await row('HELD')).toMatchObject({ hold_reason: null });
    expect((await reviews()).heldBuys.total).toBe(0);
    await post('/payments/HELD/release-hold').expect(404);
  });

  it('marks a held buy refunded in PayHere: off the list, never settled', async () => {
    await post('/payments/HELD/mark-refunded').expect(200, {
      payhere_pay_id: 'HELD',
      hold_reason: 'paid twice',
    });
    const held = await ctx
      .knex('transaction')
      .where('payhere_pay_id', 'HELD')
      .first<{
        hold_reason: string | null;
        refunded_at: Date | null;
        refunded_by: string | null;
      }>();
    // hold_reason stays, so settlement still skips it
    expect(held).toMatchObject({ hold_reason: 'paid twice' });
    expect(held?.refunded_at).toBeInstanceOf(Date);
    expect(held?.refunded_by).toMatch(/^admin:/);
    expect((await reviews()).heldBuys.total).toBe(0);
    expect((await get('/pending-count').expect(200)).body).toEqual({
      pending: 2,
    });
    expect(logAlert).toHaveBeenCalledWith(
      'Settlement',
      expect.stringContaining('HELD'),
      expect.anything(),
    );
    const audit = await ctx
      .knex('audit_log')
      .where({ entity_type: 'transaction', entity_id: 'HELD' })
      .first<{ action: string; succeeded: boolean }>();
    expect(audit).toMatchObject({ action: 'UPDATE', succeeded: true });

    // Once refunded it can't be marked again or released
    await post('/payments/HELD/mark-refunded').expect(404);
    await post('/payments/HELD/release-hold').expect(404);
    // Only held buys
    for (const id of ['STOPPED', 'SETTLED', 'NOPE']) {
      await post(`/payments/${id}/mark-refunded`).expect(404);
    }
  });

  it('cancels a replaced plan at PayHere, or records a manual cancel', async () => {
    await post('/plans/OLD/cancel').expect(200);
    expect(ctx.payHereCancel).toHaveBeenCalledWith('OLD');
    expect((await reviews()).plansStillBilling.total).toBe(0);
    await post('/plans/OLD/cancel').expect(404);

    await ctx
      .knex('subscription')
      .where('payhere_sub_id', 'OLD')
      .update({ payhere_cancelled_at: null });
    ctx.payHereCancel.mockClear();
    await post('/plans/OLD/cancel', { alreadyCancelled: true }).expect(200);
    expect(ctx.payHereCancel).not.toHaveBeenCalled();
    expect((await reviews()).plansStillBilling.total).toBe(0);
  });

  it('refuses a cross-site request (CSRF)', async () => {
    await request(ctx.app.getHttpServer())
      .post('/admin/settlement-reviews/payments/STOPPED/retry')
      .set('Origin', 'https://evil.example')
      .set('Cookie', cookies)
      .expect(403);
    expect(await row('STOPPED')).toMatchObject({ retry_count: 5 });
  });
});
