import * as request from 'supertest';
import { AxiosError } from 'axios';
import {
  createTestApp,
  resetData,
  payhereNotification,
  sats,
  TestContext,
  USER,
  OTHER_USER,
  PACKAGE_WEEKLY,
} from './support/test-app';
import { SettlementService } from '../src/modules/settlement/settlement.service';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';
import { TransactionService } from '../src/modules/transaction/transaction.service';
import { RedisService } from '../src/modules/redis/redis.service';

/** The deposit callback's per-instance fallback throttle lives on a shared service */
function resetDepositThrottle(): void {
  ctx.app.get<TransactionService, { lastDepositResetAt: number }>(
    TransactionService,
  ).lastDepositResetAt = 0;
}
let ctx: TestContext;

/** Whether a Settlement alert said `phrase` in its heading or its text */
function alerted(spy: jest.SpyInstance, phrase: string): boolean {
  return (spy.mock.calls as [string, string, { title?: string }?][]).some(
    ([source, text, details]) =>
      source === 'Settlement' &&
      `${details?.title ?? ''} ${text}`
        .toLowerCase()
        .includes(phrase.toLowerCase()),
  );
}

describe('Settlement (e2e)', () => {
  let settlement: SettlementService;
  let orderId: string;
  const tx = () =>
    ctx.knex('transaction').where({ payhere_pay_id: 'P1' }).first();
  /** PayHere reports a chargeback on P1 */
  const chargeback = () =>
    request(ctx.app.getHttpServer())
      .post('/transaction/payhere-webhook')
      .type('form')
      .send(
        payhereNotification({
          order_id: orderId,
          payment_id: 'P1',
          subscription_id: 'S1',
          status_code: '-3',
        }),
      )
      .expect(200);

  beforeAll(async () => {
    ctx = await createTestApp();
    settlement = ctx.app.get(SettlementService);
  });
  afterAll(() => ctx?.close());

  beforeEach(async () => {
    await resetData(ctx);
    // the lookup-failure alert throttle lives on the (shared) service
    (
      settlement as unknown as { lastLookupFailureAlertAt: number }
    ).lastLookupFailureAlertAt = 0;
    // the deposit-callback fallback throttle also lives on a shared service
    resetDepositThrottle();
    const res = await request(ctx.app.getHttpServer())
      .post('/subscription/payhere-link')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .send({ package_id: PACKAGE_WEEKLY })
      .expect(201);
    orderId = new URL(res.body.link as string).searchParams.get('order_id')!;
    await request(ctx.app.getHttpServer())
      .post('/transaction/payhere-webhook')
      .type('form')
      .send(
        payhereNotification({
          order_id: orderId,
          payment_id: 'P1',
          subscription_id: 'S1',
        }),
      )
      .expect(200);
  });

  it('sends the purchased sats to the user and marks the payment settled', async () => {
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    const [amount, to, memo] = ctx.bitcoinDeepa.transferFunds.mock.calls[0];
    expect(Number(amount)).toBe(sats(980));
    expect(to).toBe(USER);
    // the idempotency key on the bot API: the same on every attempt
    expect(memo).toBe('DCA purchase (Ref: P1)');
    expect(await tx()).toMatchObject({ settled: true, retry_count: 1 });

    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1); // never twice

    // The member's inbox (and push): once, however often settlement runs
    expect(await ctx.knex('notification').where({ user_id: USER })).toEqual([
      expect.objectContaining({
        kind: 'DCA_SETTLED',
        category: 'MONEY',
        source_id: 'P1',
        title: 'Your weekly sats are in',
        body: expect.stringContaining(
          `${sats(980).toLocaleString('en-US')} sats`,
        ),
        url: '/dashboard/activity',
        read_at: null,
      }),
    ]);
  });

  it("waits while the member's CeyPass account is on hold, then settles once it's lifted", async () => {
    // Another member's paid buy, settled as usual meanwhile
    const p1 = await tx();
    await ctx.knex('transaction').insert({
      ...p1,
      payhere_pay_id: 'P2',
      user_id: OTHER_USER,
      transfer_memo: 'DCA purchase (Ref: P2)',
    });
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_state: 'on_hold' });

    await settlement.retryUnsettledTransactions();
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][1]).toBe(OTHER_USER);
    // Untouched: no attempt used, no backoff
    expect(await tx()).toMatchObject({
      settled: false,
      retry_count: 0,
      last_retry_at: null,
    });

    await ctx.knex('user').where({ id: USER }).update({ ceypass_state: null });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(2);
    expect(ctx.bitcoinDeepa.transferFunds.mock.calls[1][1]).toBe(USER);
    expect(await tx()).toMatchObject({ settled: true });
  });

  it('settles a plan charge saved without an owner once the owner is filled in', async () => {
    // e.g. written by the previous build during a deploy
    await ctx.knex('transaction').where({ payhere_pay_id: 'P1' }).update({
      user_id: null,
    });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();

    await ctx.app.get(TransactionService).fillMissingTransactionOwners();
    expect(await tx()).toMatchObject({ user_id: USER });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    expect(await tx()).toMatchObject({ settled: true });
  });

  it('treats "already completed" as settled', async () => {
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      already_completed: true,
    });
    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({ settled: true });
  });

  it('a failed transfer waits for its backoff before retrying', async () => {
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      message: 'down',
    });
    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({ settled: false, retry_count: 1 });

    await settlement.retryUnsettledTransactions(); // still inside 2^1 minutes
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);

    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ last_retry_at: new Date(Date.now() - 3 * 60_000) });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(2);
    expect(await tx()).toMatchObject({ settled: true, retry_count: 2 });
  });

  it('retries an unknown outcome (timeout) with the SAME memo after checking the bot history', async () => {
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      outcome_unknown: true,
      failure: 'UNKNOWN',
      message: 'timeout',
    });
    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({
      settled: false,
      retry_count: 1,
      settlement_failure: 'UNKNOWN',
    });

    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ last_retry_at: new Date(0) });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.findSettlementTransfer).toHaveBeenCalledWith(
      USER,
      'P1',
      expect.anything(),
    );
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(2);
    const memos = ctx.bitcoinDeepa.transferFunds.mock.calls.map(
      (c) => c[2] as string,
    );
    expect(memos).toEqual(['DCA purchase (Ref: P1)', 'DCA purchase (Ref: P1)']);
    expect(await tx()).toMatchObject({
      settled: true,
      settlement_failure: null,
    });
  });

  it('an unknown outcome found in the bot history is settled without resending', async () => {
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      outcome_unknown: true,
      failure: 'UNKNOWN',
      message: 'timeout',
    });
    await settlement.retryUnsettledTransactions();
    ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(true);
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ last_retry_at: new Date(0) });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    expect(await tx()).toMatchObject({ settled: true });
  });

  describe('payments created by the previous release (no stored memo)', () => {
    const LEGACY_MEMO = 'Shrimp Weekly DCA plan (Ref: P1)';
    /** As the previous release left it: no memo, `attempts` sends made */
    const asPreviousRelease = (attempts: number) =>
      ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({
          transfer_memo: null,
          retry_count: attempts,
          last_retry_at: attempts ? new Date(0) : null,
          settlement_failure: null,
        });

    it('stores the memo on new payments', async () => {
      expect(await tx()).toMatchObject({
        transfer_memo: 'DCA purchase (Ref: P1)',
      });
    });

    it('never attempted: sent with the old memo, no history lookup', async () => {
      await asPreviousRelease(0);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.findSettlementTransfer).not.toHaveBeenCalled();
      expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
      expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][2]).toBe(LEGACY_MEMO);
      expect(await tx()).toMatchObject({ settled: true });
    });

    it('attempted before (may have timed out): found in the bot history, not resent', async () => {
      await asPreviousRelease(2);
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(true);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.findSettlementTransfer).toHaveBeenCalledWith(
        USER,
        'P1',
        expect.anything(),
      );
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({ settled: true });
    });

    it('attempted before, not in the history: resent with the SAME old memo', async () => {
      await asPreviousRelease(2);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.findSettlementTransfer).toHaveBeenCalledWith(
        USER,
        'P1',
        expect.anything(),
      );
      expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
      expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][2]).toBe(LEGACY_MEMO);
      expect(await tx()).toMatchObject({ settled: true, retry_count: 3 });
    });

    it('a new payment the previous release attempted during the deploy: looked up first, not resent', async () => {
      // stored memo, but the old release sent it (old memo) and recorded nothing
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({
          retry_count: 1,
          last_retry_at: new Date(0),
          settlement_failure: null,
        });
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(true);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({ settled: true });
    });

    it('an attempt with no recorded outcome is not resent while the bot history is unreadable', async () => {
      await asPreviousRelease(2);
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(null);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      // the attempt is given back; the backoff still applies
      expect(await tx()).toMatchObject({ settled: false, retry_count: 2 });
    });

    it('a subscription without a package keeps the old fallback memo', async () => {
      await asPreviousRelease(0);
      await ctx
        .knex('subscription')
        .where({ payhere_sub_id: 'S1' })
        .update({ package_id: null });
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][2]).toBe(
        'DCA Purchase (Ref: P1)',
      );
    });
  });

  describe('sends held for approval in the bot (202)', () => {
    beforeEach(async () => {
      ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
        success: false,
        awaiting_approval_id: 'pending-7',
      });
      await settlement.retryUnsettledTransactions();
    });

    it('stores the bot id, keeps the attempt and does not resend', async () => {
      expect(await tx()).toMatchObject({
        settled: false,
        bot_send_id: 'pending-7',
        retry_count: 0,
      });
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date(0) });
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    });

    it('waits while pending, settles once executed', async () => {
      ctx.bitcoinDeepa.getSendStatus.mockResolvedValueOnce({
        status: 'pending',
      });
      await settlement.pollAwaitingApprovals();
      expect(await tx()).toMatchObject({
        settled: false,
        bot_send_id: 'pending-7',
      });

      ctx.bitcoinDeepa.getSendStatus.mockResolvedValueOnce({
        status: 'executed',
      });
      await settlement.pollAwaitingApprovals();
      expect(ctx.bitcoinDeepa.getSendStatus).toHaveBeenCalledWith('pending-7');
      expect(await tx()).toMatchObject({ settled: true, bot_send_id: null });
    });

    it('a stale tick that loaded the row before the 202 does not send it again', async () => {
      // tick A loaded P1 at retry_count 0, then waited on another slow send;
      // meanwhile tick B got the 202 and handed the attempt back
      const stale = {
        payhere_pay_id: 'P1',
        kind: 'RECURRING',
        payhere_sub_id: 'S1',
        payhere_order_id: null,
        satoshis_purchased: sats(980),
        gross_amount: 1000,
        retry_count: 0,
        telegram_id: USER,
        created_at: new Date(),
        settlement_failure: null,
      };
      expect(await tx()).toMatchObject({ retry_count: 0 });
      await (
        settlement as unknown as {
          tryTransactionSettlement: (t: typeof stale) => Promise<void>;
        }
      ).tryTransactionSettlement(stale);
      expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    });

    it('an id the bot does not know (404) stops as an unknown outcome', async () => {
      const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      ctx.bitcoinDeepa.getSendStatus.mockResolvedValueOnce('NOT_FOUND');
      await settlement.pollAwaitingApprovals();
      expect(await tx()).toMatchObject({
        settled: false,
        bot_send_id: null,
        settlement_failure: 'UNKNOWN',
        retry_count: 5,
      });
      expect(alerted(alert, "doesn't know the approval")).toBe(true);
      alert.mockRestore();
    });

    it('reports (once) an approval still not final after 25h', async () => {
      const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date(Date.now() - 26 * 60 * 60_000) });
      ctx.bitcoinDeepa.getSendStatus.mockResolvedValue(null); // unreadable
      await settlement.pollAwaitingApprovals();
      await settlement.pollAwaitingApprovals();
      const overdue = alert.mock.calls.filter(
        ([, , details]) => details?.title === 'approval not final after 25h',
      );
      expect(overdue).toHaveLength(1);
      ctx.bitcoinDeepa.getSendStatus.mockResolvedValue(null);
      alert.mockRestore();
    });

    it('alerts once when two instances see the rejection at the same time', async () => {
      const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      ctx.bitcoinDeepa.getSendStatus.mockResolvedValue({ status: 'rejected' });
      await Promise.all([
        settlement.pollAwaitingApprovals(),
        settlement.pollAwaitingApprovals(),
      ]);
      const rejected = alert.mock.calls.filter(
        ([, , details]) => details?.title === 'approval was rejected',
      );
      expect(rejected).toHaveLength(1);
      ctx.bitcoinDeepa.getSendStatus.mockResolvedValue(null);
      alert.mockRestore();
    });

    it.each(['rejected', 'expired', 'failed'])(
      'stops and alerts when the approval is %s',
      async (status) => {
        const alert = jest.spyOn(
          ctx.app.get(TelegramLoggerService),
          'logAlert',
        );
        ctx.bitcoinDeepa.getSendStatus.mockResolvedValueOnce({ status });
        await settlement.pollAwaitingApprovals();
        expect(await tx()).toMatchObject({
          settled: false,
          bot_send_id: null,
          settlement_failure: 'APPROVAL_REJECTED',
          retry_count: 5,
        });
        expect(alerted(alert, `was ${status}`)).toBe(true);
        alert.mockRestore();
      },
    );
  });

  describe('low DCA-wallet balance and the bot deposit callback', () => {
    const callback = () =>
      request(ctx.app.getHttpServer()).post('/transaction/reset-retry-counts');
    const longAgo = () => new Date(Date.now() - 5 * 60_000);

    beforeEach(async () => {
      ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
        success: false,
        failure: 'LOW_BALANCE',
        message: 'Insufficient balance',
      });
      await settlement.retryUnsettledTransactions();
      // the attempt finished a while ago (not in flight)
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: longAgo() });
    });

    it('records the reason; the callback retries it at once', async () => {
      expect(await tx()).toMatchObject({
        retry_count: 1,
        settlement_failure: 'LOW_BALANCE',
      });
      const res = await callback().expect(200);
      expect(res.body).toEqual({ reset: 1 });
      expect(await tx()).toMatchObject({
        retry_count: 1, // attempts are not given back
        last_retry_at: null,
        settlement_failure: null,
      });
      await settlement.retryUnsettledTransactions(); // no backoff to wait out
      expect(await tx()).toMatchObject({ settled: true });
    });

    it('gives an exhausted payment exactly one more attempt', async () => {
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ retry_count: 5 });
      await callback().expect(200);
      expect(await tx()).toMatchObject({ retry_count: 4 });
    });

    it('calling it again does nothing until another real attempt fails', async () => {
      await callback().expect(200);
      resetDepositThrottle();
      await ctx.app.get(RedisService).delByPattern('dca:bot-deposit-reset');
      const res = await callback().expect(200);
      expect(res.body).toEqual({ reset: 0 }); // no longer LOW_BALANCE
    });

    it('is throttled: a second call within 30s resets nothing', async () => {
      await callback().expect(200);
      await ctx.knex('transaction').where({ payhere_pay_id: 'P1' }).update({
        settlement_failure: 'LOW_BALANCE',
        retry_count: 1,
        last_retry_at: longAgo(),
      });
      const res = await callback().expect(200);
      expect(res.body).toEqual({ reset: 0 });
      expect(await tx()).toMatchObject({ retry_count: 1 });
    });

    it('skips a payment attempted in the last 2 minutes (its send may be in flight)', async () => {
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date() });
      const res = await callback().expect(200);
      expect(res.body).toEqual({ reset: 0 });
    });

    it('cannot reset a payment while its send is in flight', async () => {
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date(0) });
      let duringSend: { body: unknown; row: unknown } | undefined;
      ctx.bitcoinDeepa.transferFunds.mockImplementationOnce(async () => {
        // the claim cleared LOW_BALANCE, so the callback can't match it
        const res = await callback().expect(200);
        duringSend = { body: res.body, row: await tx() };
        return { success: true };
      });
      await settlement.retryUnsettledTransactions();
      expect(duringSend).toMatchObject({
        body: { reset: 0 },
        row: { settlement_failure: null, retry_count: 2 },
      });
      expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(2);
      expect(await tx()).toMatchObject({ settled: true });
    });

    it.each([
      ['an unknown outcome', { settlement_failure: 'UNKNOWN' }],
      ['a rejected send', { settlement_failure: 'REJECTED' }],
      ['a held buy', { hold_reason: 'check me' }],
      ['a send awaiting approval', { bot_send_id: 'pending-9' }],
    ])('leaves %s alone', async (_, change) => {
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update(change);
      const res = await callback().expect(200);
      expect(res.body).toEqual({ reset: 0 });
      expect(await tx()).toMatchObject({ retry_count: 1 });
    });

    it('is refused in production while no secret is set', async () => {
      const env = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await callback().expect(401);
        await callback().set('X-Callback-Secret', 'anything').expect(401);
      } finally {
        process.env.NODE_ENV = env;
      }
      expect(await tx()).toMatchObject({ settlement_failure: 'LOW_BALANCE' });
    });

    describe('with BITCOINDEEPA_CALLBACK_SECRET set', () => {
      const SECRET = 'callback-secret-0123456789';
      beforeEach(() => {
        process.env.BITCOINDEEPA_CALLBACK_SECRET = SECRET;
      });
      afterEach(() => {
        delete process.env.BITCOINDEEPA_CALLBACK_SECRET;
      });

      it('rejects a call without the right X-Callback-Secret', async () => {
        await callback().expect(401);
        await callback().set('X-Callback-Secret', 'wrong').expect(401);
        expect(await tx()).toMatchObject({ settlement_failure: 'LOW_BALANCE' });
      });

      it('accepts the right secret', async () => {
        const res = await callback()
          .set('X-Callback-Secret', SECRET)
          .expect(200);
        expect(res.body).toEqual({ reset: 1 });
      });
    });
  });

  it('alerts at once (at most hourly) when the bot rejects our signature', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      failure: 'AUTH',
      message: 'Invalid signature',
    });
    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({ settlement_failure: 'AUTH' });
    expect(alerted(alert, 'rejected our signed request')).toBe(true);
    alert.mockRestore();
  });

  it('alerts and gives up after the 5th failed attempt', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ retry_count: 4, last_retry_at: new Date(0) });
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      message: 'down',
    });

    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({ settled: false, retry_count: 5 });
    expect(alerted(alert, 'failed after 5 attempts')).toBe(true);

    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ last_retry_at: new Date(0) });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    alert.mockRestore();
  });

  it('stops at once and alerts when retrying cannot help (over the bot limit)', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      failure: 'OVER_LIMIT',
      message: 'Amount cannot exceed 300,000 sats',
    });

    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({
      settled: false,
      retry_count: 5,
      settlement_failure: 'OVER_LIMIT',
    });
    expect(alerted(alert, "Retrying won't help")).toBe(true);

    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ last_retry_at: new Date(0) });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    alert.mockRestore();
  });

  it('retries a passing refusal (approval DM not delivered) on the slower schedule', async () => {
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      failure: 'APPROVAL_DELIVERY',
      message: 'Could not deliver the approval request via Telegram.',
    });
    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({
      retry_count: 1,
      settlement_failure: 'APPROVAL_DELIVERY',
    });
    const attemptedAgo = (minutes: number) =>
      ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({
          last_retry_at: ctx.knex.raw(`now() - interval '${minutes} minutes'`),
        });

    // 2^1 = 2 minutes would be due, but this one waits 4^1 = 4
    await attemptedAgo(3);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);

    await attemptedAgo(5);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(2);
  });

  it('after BUSY (a send with this memo was still running) the next attempt checks the bot history first', async () => {
    ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
      success: false,
      failure: 'BUSY',
      message: "Transaction with memo 'x' is already processing",
    });
    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({ settlement_failure: 'BUSY' });

    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ last_retry_at: new Date(0) });
    ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(true);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.findSettlementTransfer).toHaveBeenCalled();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    expect(await tx()).toMatchObject({ settled: true });
  });

  it('does not report a refusal as stopped when the payment was reset during the send', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    ctx.bitcoinDeepa.transferFunds.mockImplementationOnce(async () => {
      // a human resets it while the send is running
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ retry_count: 0, last_retry_at: null });
      return {
        success: false,
        failure: 'OVER_LIMIT',
        message: 'Amount cannot exceed 300,000 sats',
      };
    });
    await settlement.retryUnsettledTransactions();
    expect(await tx()).toMatchObject({ retry_count: 0 });
    expect(alerted(alert, "Retrying won't help")).toBe(false);
    alert.mockRestore();
  });

  it('a stale snapshot (row already claimed by another run) does not transfer', async () => {
    // Simulates two instances that both loaded the row at retry_count 0;
    // the other one claimed it first.
    const [row] = await ctx
      .knex('transaction as t')
      .join('subscription as s', 't.payhere_sub_id', 's.payhere_sub_id')
      .select(
        't.payhere_pay_id',
        't.payhere_sub_id',
        't.satoshis_purchased',
        't.retry_count',
        's.user_id as telegram_id',
      )
      .where('t.payhere_pay_id', 'P1');
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ retry_count: 1, last_retry_at: new Date() });

    await (
      settlement as unknown as {
        tryTransactionSettlement: (t: typeof row) => Promise<void>;
      }
    ).tryTransactionSettlement(row);
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
  });

  it('an admin can re-enable one checked payment, not all of them', async () => {
    // retries used up (e.g. a rejected approval)
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ retry_count: 5, last_retry_at: new Date(0) });

    const reset = (id: string) =>
      request(ctx.app.getHttpServer())
        .post(`/transaction/reset-retry-count/${id}`)
        .set('x-admin-key', 'test-admin-key-0123456789');
    await reset('P-other').expect(404);
    expect(await tx()).toMatchObject({ retry_count: 5 });

    await reset('P1').expect(201);
    // No outcome recorded for the used attempts: restarts at 1, so the next
    // attempt still looks in the bot history before sending
    expect(await tx()).toMatchObject({ retry_count: 1, last_retry_at: null });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.findSettlementTransfer).toHaveBeenCalled();
    expect(await tx()).toMatchObject({ settled: true });

    await reset('P1').expect(404); // settled payments can't be reset
  });

  describe("the dashboard's Retry on a stop whose outcome was never recorded", () => {
    // e.g. a crash during the 5th send, or attempts by the previous release
    // (which may have used another memo): the bot history must be checked
    // before anything is sent again
    beforeEach(async () => {
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({
          retry_count: 5,
          last_retry_at: new Date(Date.now() - 60 * 60_000),
          settlement_failure: null,
        });
      await ctx.app
        .get(TransactionService)
        .retryStoppedSettlement('P1', 'admin:test');
      expect(await tx()).toMatchObject({ retry_count: 1, last_retry_at: null });
    });

    it('looks in the bot history before sending', async () => {
      await settlement.retryUnsettledTransactions();
      const looked =
        ctx.bitcoinDeepa.findSettlementTransfer.mock.invocationCallOrder[0];
      const sent = ctx.bitcoinDeepa.transferFunds.mock.invocationCallOrder[0];
      expect(looked).toBeDefined();
      expect(sent).toBeGreaterThan(looked);
      expect(await tx()).toMatchObject({ settled: true });
    });

    it("doesn't send blind when the history can't be read", async () => {
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(null);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({ settled: false, retry_count: 1 });
    });

    it('a recorded refusal restarts at 0 as before', async () => {
      await ctx.knex('transaction').where({ payhere_pay_id: 'P1' }).update({
        retry_count: 5,
        settlement_failure: 'REJECTED',
      });
      await ctx.app
        .get(TransactionService)
        .retryStoppedSettlement('P1', 'admin:test');
      expect(await tx()).toMatchObject({ retry_count: 0 });
    });
  });

  it("doesn't pay when PayHere's amount differs from the recorded one", async () => {
    ctx.payHerePayments.mockResolvedValueOnce([
      { payment_id: 'P1', status: 'RECEIVED', amount: '1.00', order_id: null },
    ]);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
    expect(await tx()).toMatchObject({ settled: false, retry_count: 1 });
  });

  it('pays on id and status when PayHere lists no amount, and says so (daily)', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    ctx.payHerePayments.mockResolvedValue([
      { payment_id: 'P1', status: 'RECEIVED', amount: null, order_id: null },
    ]);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    const missing = () =>
      alert.mock.calls.filter(
        ([, , details]) => details?.title === 'PayHere amount missing',
      );
    expect(missing()).toHaveLength(1);

    // a second such payment the same day: paid, no second alert
    await ctx.knex('transaction').where({ payhere_pay_id: 'P1' }).update({
      settled: false,
      retry_count: 0,
      last_retry_at: null,
    });
    await settlement.retryUnsettledTransactions();
    expect(missing()).toHaveLength(1);
    alert.mockRestore();
  });

  it('pays only payment ids PayHere confirms (stops replayed notifications)', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    ctx.payHerePayments.mockResolvedValueOnce([]); // PayHere never took P1
    await settlement.retryUnsettledTransactions();
    expect(ctx.payHerePayments).toHaveBeenCalledWith('S1');
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
    expect(await tx()).toMatchObject({ settled: false, retry_count: 1 });

    // still unknown on the last attempt: give up and alert
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ retry_count: 4, last_retry_at: new Date(0) });
    ctx.payHerePayments.mockResolvedValueOnce([
      {
        payment_id: 'P1',
        status: 'CHARGEBACK',
        amount: '1000',
        order_id: null,
      },
    ]);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
    expect(alerted(alert, 'Possibly a forged/replayed notification')).toBe(
      true,
    );
    alert.mockRestore();
  });

  describe('subscription charge missing from the Subscription Manager list', () => {
    const received = (payment_id: string) => ({
      payment_id,
      status: 'RECEIVED',
      amount: '1000.00',
      order_id: orderId,
    });

    it("is paid when the Retrieval API lists it under the subscription's order_id", async () => {
      ctx.payHerePayments.mockResolvedValueOnce([]);
      ctx.payHereOrderPayments.mockResolvedValueOnce([received('P1')]);
      await settlement.retryUnsettledTransactions();
      expect(ctx.payHereOrderPayments).toHaveBeenCalledWith(orderId);
      expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
      expect(await tx()).toMatchObject({ settled: true });
    });

    it('is not paid when neither list has it', async () => {
      ctx.payHerePayments.mockResolvedValueOnce([]);
      ctx.payHereOrderPayments.mockResolvedValueOnce([received('OTHER')]);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      // nothing was sent: not read as an unknown outcome next time
      expect(await tx()).toMatchObject({
        settled: false,
        retry_count: 1,
        settlement_failure: 'REJECTED',
      });
    });

    it('a failed fallback lookup delays settlement without using an attempt', async () => {
      ctx.payHerePayments.mockResolvedValueOnce([]);
      ctx.payHereOrderPayments.mockRejectedValueOnce(new Error('PayHere 503'));
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({ settled: false, retry_count: 0 });
    });
  });

  it('pays one genuine charge, not the signed notification replayed with invented payment_ids', async () => {
    // P1 is genuine (beforeEach). The same signed body re-posted with other
    // payment_ids still passes the md5sig check, since payment_id isn't signed.
    for (const payment_id of ['FAKE2', 'FAKE3', 'FAKE4']) {
      await request(ctx.app.getHttpServer())
        .post('/transaction/payhere-webhook')
        .type('form')
        .send(
          payhereNotification({
            order_id: orderId,
            payment_id,
            subscription_id: 'S1',
          }),
        )
        .expect(200);
    }

    // PayHere itself only ever took P1
    const subList = ctx.payHerePayments.getMockImplementation();
    const orderList = ctx.payHereOrderPayments.getMockImplementation();
    const onlyP1 = [
      {
        payment_id: 'P1',
        status: 'RECEIVED',
        amount: '1000.00',
        order_id: null,
      },
    ];
    ctx.payHerePayments.mockImplementation(async () => onlyP1);
    ctx.payHereOrderPayments.mockImplementation(async () => onlyP1);
    try {
      await settlement.retryUnsettledTransactions();
    } finally {
      ctx.payHerePayments.mockImplementation(subList);
      ctx.payHereOrderPayments.mockImplementation(orderList);
    }

    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][2]).toBe(
      'DCA purchase (Ref: P1)',
    );
    const fakes = await ctx
      .knex('transaction')
      .whereIn('payhere_pay_id', ['FAKE2', 'FAKE3', 'FAKE4'])
      .select('settled');
    expect(fakes).toHaveLength(3);
    expect(fakes.every((f: { settled: boolean }) => !f.settled)).toBe(true);
  });

  describe('what the attempt leaves behind when PayHere does not confirm', () => {
    const earlierAttempt = (settlement_failure: string) =>
      ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({
          retry_count: 1,
          last_retry_at: new Date(0),
          settlement_failure,
        });

    it('a failed lookup keeps LOW_BALANCE, so the deposit callback still finds it', async () => {
      await earlierAttempt('LOW_BALANCE');
      ctx.payHerePayments.mockRejectedValueOnce(new Error('PayHere 503'));
      await settlement.retryUnsettledTransactions();
      expect(await tx()).toMatchObject({
        retry_count: 1,
        settlement_failure: 'LOW_BALANCE',
      });
    });

    it('a payment not listed yet keeps LOW_BALANCE', async () => {
      await earlierAttempt('LOW_BALANCE');
      ctx.payHerePayments.mockResolvedValueOnce([]);
      ctx.payHereOrderPayments.mockResolvedValueOnce([]);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({
        retry_count: 2,
        settlement_failure: 'LOW_BALANCE',
      });
    });

    const chargedBack = [
      {
        payment_id: 'P1',
        status: 'CHARGEBACK',
        amount: '1000.00',
        order_id: null,
      },
    ];

    it('an earlier send with no answer that did go through: settled, and an alert says the sats went out', async () => {
      const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      await earlierAttempt('UNKNOWN');
      ctx.payHerePayments.mockResolvedValueOnce(chargedBack);
      ctx.payHereOrderPayments.mockResolvedValueOnce(chargedBack);
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(true);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({ settled: true });
      expect(alerted(alert, 'were already sent')).toBe(true);
      alert.mockRestore();
    });

    it('an attempt with no recorded outcome keeps that marker, so a later confirmed attempt still does not resend blind', async () => {
      // The previous release (another memo) sent it and recorded nothing
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({
          retry_count: 1,
          last_retry_at: new Date(0),
          settlement_failure: null,
        });

      // Not listed by PayHere yet, bot history unreadable
      ctx.payHerePayments.mockResolvedValueOnce([]);
      ctx.payHereOrderPayments.mockResolvedValueOnce([]);
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(null);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({
        settled: false,
        settlement_failure: null,
      });

      // Next attempt: PayHere confirms it, bot history still unreadable
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date(0) });
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(null);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({ settled: false });
    });

    it('an earlier send with no answer not found in the history: stays UNKNOWN, last attempt says it may have gone out', async () => {
      const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      await earlierAttempt('UNKNOWN');
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ retry_count: 4 });
      ctx.payHerePayments.mockResolvedValueOnce(chargedBack);
      ctx.payHereOrderPayments.mockResolvedValueOnce(chargedBack);
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(false);
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(await tx()).toMatchObject({
        settled: false,
        settlement_failure: 'UNKNOWN',
      });
      expect(alerted(alert, 'may or may not have gone out')).toBe(true);
      expect(alerted(alert, 'Possibly a forged')).toBe(false);
      alert.mockRestore();
    });
  });

  it('a PayHere API outage delays settlement without using up attempts', async () => {
    // far more failures than the 5-attempt budget
    for (let i = 0; i < 7; i++) {
      ctx.payHerePayments.mockRejectedValueOnce(new Error('PayHere 503'));
      await settlement.retryUnsettledTransactions();
      expect(await tx()).toMatchObject({ settled: false, retry_count: 0 });
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date(0) });
    }
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();

    // PayHere is back: paid normally
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    expect(await tx()).toMatchObject({ settled: true });
  });

  it('alerts at once when PayHere rejects our credentials (401/403)', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    ctx.payHerePayments.mockRejectedValueOnce(
      new AxiosError('Forbidden', '403', undefined, undefined, {
        status: 403,
      } as never),
    );
    await settlement.retryUnsettledTransactions();
    expect(alerted(alert, 'PayHere rejected our credentials (HTTP 403)')).toBe(
      true,
    );
    alert.mockRestore();
  });

  it('alerts (at most hourly) when lookups keep failing for 30 min', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    const failOnce = async () => {
      ctx.payHerePayments.mockRejectedValueOnce(new Error('PayHere 503'));
      await settlement.retryUnsettledTransactions();
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date(0) });
    };

    await failOnce(); // fresh payment: just a delay, no alert
    expect(alert).not.toHaveBeenCalled();

    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ created_at: new Date(Date.now() - 31 * 60_000) });
    await failOnce();
    await failOnce();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alerted(alert, 'Payouts are paused')).toBe(true);
    alert.mockRestore();
  });

  it('a failed PayHere lookup still waits for backoff before retrying', async () => {
    ctx.payHerePayments.mockRejectedValueOnce(new Error('PayHere 503'));
    await settlement.retryUnsettledTransactions();
    await settlement.retryUnsettledTransactions(); // inside the backoff window
    expect(ctx.payHerePayments).toHaveBeenCalledTimes(1);
  });

  it('never settles a payment that is not SUCCESS', async () => {
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ status: 'CHARGEBACK' });
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
  });

  it("doesn't settle when a chargeback lands after the claim, before the transfer", async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    // The claim is committed; the chargeback arrives during the PayHere lookup
    ctx.payHerePayments.mockImplementationOnce(async () => {
      await chargeback();
      return [
        {
          payment_id: 'P1',
          status: 'RECEIVED',
          amount: '1000.00',
          order_id: null,
        },
      ];
    });

    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
    expect(await tx()).toMatchObject({ status: 'CHARGEBACK', settled: false });
    // ...so what the chargeback alert promised holds
    expect(alert).toHaveBeenCalledWith(
      'PayHere webhook',
      expect.stringContaining('It will not be settled'),
    );
    alert.mockRestore();
  });

  describe('a chargeback after a send that got no answer', () => {
    let alert: jest.SpyInstance;
    beforeEach(async () => {
      ctx.bitcoinDeepa.transferFunds.mockResolvedValueOnce({
        success: false,
        outcome_unknown: true,
        failure: 'UNKNOWN',
        message: 'timeout',
      });
      await settlement.retryUnsettledTransactions();
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ last_retry_at: new Date(0) });
      // The next attempt is claimed; the chargeback arrives during the lookup
      ctx.payHerePayments.mockImplementationOnce(async () => {
        await chargeback();
        return [
          {
            payment_id: 'P1',
            status: 'RECEIVED',
            amount: '1000.00',
            order_id: null,
          },
        ];
      });
      alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    });
    afterEach(() => alert.mockRestore());

    it('sends nothing more, and records that the first send went through', async () => {
      ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(true);
      await settlement.retryUnsettledTransactions();

      expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
      expect(await tx()).toMatchObject({ status: 'CHARGEBACK', settled: true });
      expect(alerted(alert, 'sats were sent to the user')).toBe(true);
    });

    it.each([
      [false, "isn't in their bot history"],
      [null, "couldn't be looked up"],
    ])(
      'sends nothing more, and asks a human when the memo lookup says %s',
      async (found, wording) => {
        ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(found);
        await settlement.retryUnsettledTransactions();

        expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
        // Still marked as unknown: the claim's cleared marker is put back
        expect(await tx()).toMatchObject({
          status: 'CHARGEBACK',
          settled: false,
          settlement_failure: 'UNKNOWN',
        });
        expect(
          alerted(
            alert,
            `a transfer with "(Ref: P1)" ${wording}. Check the bot`,
          ),
        ).toBe(true);
      },
    );
  });

  it('a hold set after the claim keeps an unrecorded attempt’s null marker, so releasing it does not resend blind', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    // The previous release (another memo) sent it and recorded nothing
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({
        retry_count: 1,
        last_retry_at: new Date(0),
        settlement_failure: null,
      });
    // The attempt is claimed; a human holds the payment during the lookup
    ctx.payHerePayments.mockImplementationOnce(async () => {
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ hold_reason: 'check me' });
      return [
        {
          payment_id: 'P1',
          status: 'RECEIVED',
          amount: '1000.00',
          order_id: null,
        },
      ];
    });
    ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(null);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
    expect(await tx()).toMatchObject({
      settled: false,
      settlement_failure: null,
    });
    expect(alerted(alert, "couldn't be looked up. Check the bot")).toBe(true);

    // The hold is released; the bot history still can't be read
    await ctx
      .knex('transaction')
      .where({ payhere_pay_id: 'P1' })
      .update({ hold_reason: null, last_retry_at: new Date(0) });
    ctx.bitcoinDeepa.findSettlementTransfer.mockResolvedValueOnce(null);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
    expect(await tx()).toMatchObject({ settled: false });
    alert.mockRestore();
  });

  it('says so when a chargeback lands during the transfer itself', async () => {
    const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    ctx.bitcoinDeepa.transferFunds.mockImplementationOnce(async () => {
      await chargeback();
      return { success: true };
    });

    await settlement.retryUnsettledTransactions();
    // The sats went out: the record says so, and a human is told
    expect(await tx()).toMatchObject({ status: 'CHARGEBACK', settled: true });
    expect(alerted(alert, 'chargeback after the sats were sent')).toBe(true);
    alert.mockRestore();
  });

  it('does nothing when BitcoinDeepa is not configured', async () => {
    ctx.bitcoinDeepa.isConfigured.mockReturnValueOnce(false);
    await settlement.retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
  });
});
