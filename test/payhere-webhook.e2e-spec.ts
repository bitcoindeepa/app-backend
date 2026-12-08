import * as request from 'supertest';
import {
  createTestApp,
  resetData,
  payhereNotification,
  sats,
  TestContext,
  BTC_USD,
  USER,
  OTHER_USER,
  PACKAGE_WEEKLY,
  PACKAGE_MONTHLY,
} from './support/test-app';
import { CacheKeys } from '../src/modules/redis/utils/cache-keys.util';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';
import { TransactionService } from '../src/modules/transaction/transaction.service';
import { SettlementService } from '../src/modules/settlement/settlement.service';

describe('PayHere webhook (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());

  /** Create a checkout link for USER and return its order_id. */
  async function newOrder(packageId = PACKAGE_WEEKLY, userId = USER) {
    const res = await http()
      .post('/subscription/payhere-link')
      .set('Authorization', `Bearer ${ctx.tokenFor(userId)}`)
      .send({ package_id: packageId })
      .expect(201);
    const link = new URL(res.body.link as string);
    return {
      order_id: link.searchParams.get('order_id')!,
      amount: link.searchParams.get('amount')!,
    };
  }
  const notify = (fields: Parameters<typeof payhereNotification>[0]) =>
    http()
      .post('/transaction/payhere-webhook')
      .type('form')
      .send(payhereNotification(fields));
  const row = (table: string, where: Record<string, string>) =>
    ctx.knex(table).where(where).first();

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(() => resetData(ctx));

  describe('authentication of notifications', () => {
    it('rejects a bad md5sig with 401 and stores nothing', async () => {
      const { order_id } = await newOrder();
      await http()
        .post('/transaction/payhere-webhook')
        .type('form')
        .send({
          ...payhereNotification({
            order_id,
            payment_id: 'P1',
            subscription_id: 'S1',
          }),
          md5sig: 'BAD',
        })
        .expect(401);
      expect(await ctx.knex('transaction').count('* as c').first()).toEqual({
        c: '0',
      });
    });

    it('refuses a notification without payment_id with 400 and stores nothing', async () => {
      const { order_id } = await newOrder();
      const { payment_id: _omit, ...withoutPaymentId } = payhereNotification({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      });
      await http()
        .post('/transaction/payhere-webhook')
        .type('form')
        .send(withoutPaymentId)
        .expect(400);
      expect(await ctx.knex('transaction').count('* as c').first()).toEqual({
        c: '0',
      });
    });

    it('rejects an order_id that no checkout link was created for', async () => {
      await notify({
        order_id: 'unknown',
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(400);
      expect(
        await row('subscription', { payhere_sub_id: 'S1' }),
      ).toBeUndefined();
    });

    it('rejects a notification without subscription_id', async () => {
      const { order_id } = await newOrder();
      await notify({ order_id, payment_id: 'P1', subscription_id: '' }).expect(
        400,
      );
    });
  });

  describe('payment_id checked with PayHere before recording', () => {
    let alert: jest.SpyInstance;
    beforeEach(() => {
      alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    });
    afterEach(() => alert.mockRestore());
    const count = async () =>
      Number(
        (
          (await ctx.knex('transaction').count('* as c').first()) as {
            c: string;
          }
        ).c,
      );

    it('records a SUCCESS PayHere does not list yet, unpaid until PayHere lists it (no payment lost to its lag)', async () => {
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      // FAKE2 isn't listed on any try: the last try also asks the
      // Subscription Manager
      ctx.payHereFindPayment
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      await notify({
        order_id,
        payment_id: 'FAKE2',
        subscription_id: 'S1',
      }).expect(200);
      const calls = ctx.payHereFindPayment.mock.calls.slice(-3);
      expect(calls.map((c) => c[2])).toEqual([null, null, 'S1']);
      expect(calls.every((c) => c[0] === 'FAKE2' && c[1] === order_id)).toBe(
        true,
      );

      // Recorded, never paid: settlement only pays what PayHere lists
      expect(
        await row('transaction', { payhere_pay_id: 'FAKE2' }),
      ).toMatchObject({
        status: 'SUCCESS',
        settled: false,
      });
      // PayHere itself only ever took P1
      const onlyP1 = [
        { payment_id: 'P1', status: 'RECEIVED', amount: '1000.00', order_id },
      ];
      const subList = ctx.payHerePayments.getMockImplementation();
      const orderList = ctx.payHereOrderPayments.getMockImplementation();
      ctx.payHerePayments.mockImplementation(async () => onlyP1);
      ctx.payHereOrderPayments.mockImplementation(async () => onlyP1);
      try {
        await ctx.app.get(SettlementService).retryUnsettledTransactions();
      } finally {
        ctx.payHerePayments.mockImplementation(subList);
        ctx.payHereOrderPayments.mockImplementation(orderList);
      }
      const paid = ctx.bitcoinDeepa.transferFunds.mock.calls.map((c) => c[2]);
      expect(paid.some((memo) => String(memo).includes('FAKE2'))).toBe(false);
      expect(
        await row('transaction', { payhere_pay_id: 'FAKE2' }),
      ).toMatchObject({
        settled: false,
      });
    });

    it("doesn't ask PayHere about a notification our records already refuse (unknown order)", async () => {
      await notify({
        order_id: 'NOT-OURS',
        payment_id: 'X1',
        subscription_id: 'S1',
      }).expect(400);
      expect(ctx.payHereFindPayment).not.toHaveBeenCalled();
    });

    it('caps PayHere lookups per order: past the cap, 429 without asking PayHere and nothing stored', async () => {
      const { order_id } = await newOrder();
      // 10 lookups allowed per order per hour (P1..P10 recorded)
      for (let i = 1; i <= 10; i++) {
        await notify({
          order_id,
          payment_id: `P${i}`,
          subscription_id: 'S1',
        }).expect(200);
      }
      expect(ctx.payHereFindPayment).toHaveBeenCalledTimes(10);
      await notify({
        order_id,
        payment_id: 'P11',
        subscription_id: 'S1',
      }).expect(429);
      expect(ctx.payHereFindPayment).toHaveBeenCalledTimes(10);
      expect(
        await row('transaction', { payhere_pay_id: 'P11' }),
      ).toBeUndefined();
      expect(alert).toHaveBeenCalledWith(
        'PayHere webhook',
        expect.stringContaining('without asking PayHere'),
      );
    });

    it('alerts about refused notifications for one order at the 1st and 10th only', async () => {
      const { order_id } = await newOrder();
      ctx.payHereFindPayment.mockResolvedValue({
        payment_id: 'any',
        status: 'RECEIVED',
        amount: '1.00',
        order_id,
      });
      try {
        for (let i = 1; i <= 12; i++) {
          await notify({
            order_id,
            payment_id: `W${i}`,
            subscription_id: 'S1',
          }).expect(i <= 10 ? 400 : 429);
        }
      } finally {
        ctx.payHereFindPayment.mockReset();
        ctx.payHereFindPayment.mockImplementation(
          async (payment_id: string, oid: string | null) => ({
            payment_id,
            status: 'RECEIVED',
            amount: null,
            order_id: oid,
          }),
        );
      }
      const refusals = alert.mock.calls.filter(
        ([source, msg]) =>
          source === 'PayHere webhook' && String(msg).startsWith('Refused'),
      );
      expect(refusals).toHaveLength(2);
      expect(refusals[1][1]).toContain('refusal #10');
      expect(await count()).toBe(0);
    });

    it('records a payment PayHere lists only after a short wait (its API lags)', async () => {
      const { order_id } = await newOrder();
      ctx.payHereFindPayment.mockResolvedValueOnce(null);
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'SUCCESS',
      });
    });

    it('refuses a payment PayHere lists as not RECEIVED, or for another amount', async () => {
      const { order_id } = await newOrder();
      ctx.payHereFindPayment.mockResolvedValue({
        payment_id: 'P1',
        status: 'CHARGEBACK',
        amount: '1000.00',
        order_id,
      });
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(400);
      ctx.payHereFindPayment.mockResolvedValue({
        payment_id: 'P1',
        status: 'RECEIVED',
        amount: '1.00',
        order_id,
      });
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(400);
      ctx.payHereFindPayment.mockReset();
      ctx.payHereFindPayment.mockImplementation(
        async (payment_id: string, oid: string | null) => ({
          payment_id,
          status: 'RECEIVED',
          amount: null,
          order_id: oid,
        }),
      );
      expect(await count()).toBe(0);
    });

    it('records the payment when the PayHere lookup itself fails (settlement checks again)', async () => {
      const { order_id } = await newOrder();
      ctx.payHereFindPayment.mockRejectedValueOnce(new Error('PayHere 503'));
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'SUCCESS',
        settled: false,
      });
    });

    it('ignores a non-SUCCESS notification for an unknown payment PayHere does not list', async () => {
      const { order_id } = await newOrder();
      ctx.payHereFindPayment.mockResolvedValueOnce(null);
      await notify({
        order_id,
        payment_id: 'FAKE9',
        subscription_id: 'S1',
        status_code: '-2',
      }).expect(200);
      expect(await count()).toBe(0);
      expect(alert).not.toHaveBeenCalled();
    });

    it('does not look up a status change of a payment already recorded (chargeback)', async () => {
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      ctx.payHereFindPayment.mockClear();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '-3',
      }).expect(200);
      expect(ctx.payHereFindPayment).not.toHaveBeenCalled();
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'CHARGEBACK',
      });
    });
  });

  describe('first payment', () => {
    it('creates an active subscription and a priced transaction', async () => {
      const { order_id, amount } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        payhere_amount: amount,
        message_type: 'AUTHORIZATION_SUCCESS',
      }).expect(200);

      const sub = await row('subscription', { payhere_sub_id: 'S1' });
      expect(sub).toMatchObject({
        user_id: USER,
        package_id: PACKAGE_WEEKLY,
        is_active: true,
        payhere_order_id: order_id,
      });

      const tx = await row('transaction', { payhere_pay_id: 'P1' });
      expect(tx).toMatchObject({ status: 'SUCCESS', settled: false });
      expect(Number(tx.gross_amount)).toBe(1000);
      expect(Number(tx.net_amount)).toBe(980); // 1% PayHere + 1% BitcoinDeepa
      expect(Number(tx.satoshis_purchased)).toBe(sats(980));
    });

    it('takes the owner from the stored order, not the editable custom_1/custom_2 (KYC bypass)', async () => {
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        custom_1: OTHER_USER,
        custom_2: PACKAGE_MONTHLY,
      }).expect(200);
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { user_id: USER, package_id: PACKAGE_WEEKLY },
      );
    });

    it('a failed first payment does not create an active subscription', async () => {
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '-2',
        message_type: 'AUTHORIZATION_FAILED',
      }).expect(200);
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: false },
      );
      // ...so the user can try again
      await newOrder();
    });

    it('a PENDING first payment is activated by its later SUCCESS', async () => {
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '0',
      }).expect(200);
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: false },
      );
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '2',
      }).expect(200);
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: true },
      );
      expect(
        Number(
          (await row('transaction', { payhere_pay_id: 'P1' }))
            .satoshis_purchased,
        ),
      ).toBe(sats(980));
    });
  });

  describe('double checkout and retries', () => {
    let alert: jest.SpyInstance;
    beforeEach(() => {
      alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
    });
    afterEach(() => alert.mockRestore());

    it('paying a second open checkout link does not create a second active plan', async () => {
      const first = await newOrder();
      const second = await newOrder(); // opened before either was paid
      await notify({
        ...first,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      await notify({
        ...second,
        payment_id: 'P2',
        subscription_id: 'S2',
      }).expect(200);

      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: true },
      );
      expect(await row('subscription', { payhere_sub_id: 'S2' })).toMatchObject(
        { is_active: false },
      );
      // the duplicate would keep billing a plan the user can't see: cancelled
      expect(ctx.payHereCancel).toHaveBeenCalledWith('S2');
      expect(alert).toHaveBeenCalledWith(
        'PayHere webhook',
        expect.stringContaining('Duplicate subscription S2'),
      );
      expect(alert).toHaveBeenCalledWith(
        'PayHere webhook',
        expect.stringContaining('Cancelled at PayHere'),
      );
    });

    it('first activation waits for the user lock (serialises concurrent checkouts)', async () => {
      // Stand-in for a concurrent webhook of the same user holding the lock.
      // Racing two real requests isn't reliable in a test, so check the
      // mechanism: activation must block until the lock is released.
      const { order_id } = await newOrder();
      const holder = await ctx.knex.transaction();
      // NO KEY UPDATE like the app, so the FK check on the subscription
      // insert isn't what blocks - only the activation lock is.
      await holder('user').where({ id: USER }).forNoKeyUpdate();

      let done = false;
      let pending!: Promise<request.Response>;
      try {
        pending = notify({
          order_id,
          payment_id: 'P1',
          subscription_id: 'S1',
        }).then((res) => {
          done = true;
          return res;
        });
        await new Promise((r) => setTimeout(r, 500));
        expect(done).toBe(false);
      } finally {
        // always release, or a failure would leave the webhook hanging
        await holder.commit();
      }
      expect((await pending).status).toBe(200);
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: true },
      );
    });

    it('a newer declined attempt does not hide the active plan', async () => {
      const first = await newOrder();
      const second = await newOrder();
      await notify({
        ...first,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      await notify({
        ...second,
        payment_id: 'P2',
        subscription_id: 'S2',
        status_code: '-2',
      }).expect(200);

      const auth = { Authorization: `Bearer ${ctx.tokenFor(USER)}` };
      const current = await http()
        .get('/subscription/current')
        .set(auth)
        .expect(200);
      expect(current.body).toMatchObject({ payhere_sub_id: 'S1' });
      await http()
        .post('/subscription/payhere-link')
        .set(auth)
        .send({ package_id: PACKAGE_WEEKLY })
        .expect(409);
      await http().post('/subscription/cancel').set(auth).expect(201);
      expect(ctx.payHereCancel).toHaveBeenCalledWith('S1');
    });

    it('a retry on the same checkout with a new subscription_id is accepted', async () => {
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '-2',
      }).expect(200);
      await notify({
        order_id,
        payment_id: 'P2',
        subscription_id: 'S2',
      }).expect(200);

      expect(await row('subscription', { payhere_sub_id: 'S2' })).toMatchObject(
        { is_active: true, payhere_order_id: order_id, user_id: USER },
      );
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: false, payhere_order_id: null },
      );
    });

    describe('subscriptions from before order binding (no order_id stored)', () => {
      beforeEach(async () => {
        await ctx.knex('subscription').insert({
          payhere_sub_id: 'S-OLD',
          user_id: USER,
          package_id: PACKAGE_WEEKLY,
          is_active: true,
        });
      });

      it("can't be locked to another user's order by a replayed notification", async () => {
        // attacker's own checkout; its notification went to their server
        await ctx.knex('buy_order').insert({
          order_id: 'ORDER-ATTACKER',
          user_id: OTHER_USER,
          package_id: PACKAGE_WEEKLY,
        });
        await notify({
          order_id: 'ORDER-ATTACKER',
          payment_id: 'P-REPLAY',
          subscription_id: 'S-OLD',
        }).expect(400);
        expect(
          await row('subscription', { payhere_sub_id: 'S-OLD' }),
        ).toMatchObject({ payhere_order_id: null });

        // the victim's genuine renewal (old order: no buy_order row) works
        await notify({
          order_id: 'ORDER-OLD',
          payment_id: 'P-RENEWAL',
          subscription_id: 'S-OLD',
        }).expect(200);
        expect(
          await row('subscription', { payhere_sub_id: 'S-OLD' }),
        ).toMatchObject({ payhere_order_id: 'ORDER-OLD' });
      });

      it("binds the user's own new order", async () => {
        const order_id = 'ORDER-OWN';
        await ctx
          .knex('buy_order')
          .insert({ order_id, user_id: USER, package_id: PACKAGE_WEEKLY });
        await notify({
          order_id,
          payment_id: 'P2',
          subscription_id: 'S-OLD',
        }).expect(200);
        expect(
          await row('subscription', { payhere_sub_id: 'S-OLD' }),
        ).toMatchObject({ payhere_order_id: order_id });
      });
    });

    it("a paid subscription's order_id cannot be taken over", async () => {
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      await notify({
        order_id,
        payment_id: 'P2',
        subscription_id: 'S2',
      }).expect(400);
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: true, payhere_order_id: order_id },
      );
      expect(
        await row('subscription', { payhere_sub_id: 'S2' }),
      ).toBeUndefined();
    });
  });

  describe('plan switch', () => {
    const auth = () => ({ Authorization: `Bearer ${ctx.tokenFor(USER)}` });
    let alert: jest.SpyInstance;
    beforeEach(async () => {
      alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      // USER is on the weekly plan (S1)
      const first = await newOrder(PACKAGE_WEEKLY);
      await notify({
        ...first,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
    });
    afterEach(() => alert.mockRestore());

    async function switchOrder(packageId = PACKAGE_MONTHLY) {
      const res = await http()
        .post('/subscription/payhere-link')
        .set(auth())
        .send({ package_id: packageId, switch: true })
        .expect(201);
      const link = new URL(res.body.link as string);
      return {
        order_id: link.searchParams.get('order_id')!,
        amount: link.searchParams.get('amount')!,
      };
    }

    it('a link with an active plan still needs switch, and not to the same plan', async () => {
      await http()
        .post('/subscription/payhere-link')
        .set(auth())
        .send({ package_id: PACKAGE_MONTHLY })
        .expect(409);
      await http()
        .post('/subscription/payhere-link')
        .set(auth())
        .send({ package_id: PACKAGE_WEEKLY, switch: true })
        .expect(409);
      const { order_id } = await switchOrder();
      expect(await row('buy_order', { order_id })).toMatchObject({
        replaces_payhere_sub_id: 'S1',
      });
    });

    it("the new plan's first SUCCESS replaces the old one and cancels it at PayHere", async () => {
      const order = await switchOrder();
      await notify({
        ...order,
        payment_id: 'P2',
        subscription_id: 'S2',
      }).expect(200);

      const s1 = await row('subscription', { payhere_sub_id: 'S1' });
      expect(s1).toMatchObject({
        is_active: false,
        ended_reason: 'SWITCHED',
        replaced_by_payhere_sub_id: 'S2',
      });
      expect(s1.ended_at).toBeInstanceOf(Date);
      expect(s1.payhere_cancelled_at).toBeInstanceOf(Date);
      expect(await row('subscription', { payhere_sub_id: 'S2' })).toMatchObject(
        {
          is_active: true,
          package_id: PACKAGE_MONTHLY,
          ended_at: null,
          ended_reason: null,
        },
      );
      expect(ctx.payHereCancel).toHaveBeenCalledWith('S1');
      expect(ctx.payHereCancel).not.toHaveBeenCalledWith('S2');
      expect(alert).not.toHaveBeenCalled();
      // its first charge is a normal priced payment
      expect(await row('transaction', { payhere_pay_id: 'P2' })).toMatchObject({
        status: 'SUCCESS',
        user_id: USER,
      });

      const current = await http()
        .get('/subscription/current')
        .set(auth())
        .expect(200);
      expect(current.body).toMatchObject({
        payhere_sub_id: 'S2',
        frequency: 'monthly',
      });
    });

    it('an abandoned or declined switch checkout leaves the old plan running', async () => {
      const order = await switchOrder();
      await notify({
        ...order,
        payment_id: 'P2',
        subscription_id: 'S2',
        status_code: '-2',
      }).expect(200);

      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: true, ended_at: null, replaced_by_payhere_sub_id: null },
      );
      expect(ctx.payHereCancel).not.toHaveBeenCalled();
    });

    it('alerts when PayHere refuses to cancel the replaced plan', async () => {
      ctx.payHereCancel.mockResolvedValueOnce({
        status: -1,
        msg: 'Unable to cancel',
      });
      const order = await switchOrder();
      await notify({
        ...order,
        payment_id: 'P2',
        subscription_id: 'S2',
      }).expect(200);

      // our side is switched either way; a human stops PayHere billing S1
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        {
          is_active: false,
          ended_reason: 'SWITCHED',
          replaced_by_payhere_sub_id: 'S2',
          payhere_cancelled_at: null,
        },
      );
      expect(await row('subscription', { payhere_sub_id: 'S2' })).toMatchObject(
        { is_active: true },
      );
      expect(alert).toHaveBeenCalledWith(
        'PayHere webhook',
        expect.stringContaining('Plan switch'),
      );
    });

    it('a switch from a plan the member already cancelled just activates', async () => {
      const order = await switchOrder();
      await http().post('/subscription/cancel').set(auth()).expect(201);
      const s1 = await row('subscription', { payhere_sub_id: 'S1' });
      expect(s1).toMatchObject({
        ended_reason: 'CANCELLED_BY_MEMBER',
        replaced_by_payhere_sub_id: null,
      });
      expect(s1.ended_at).toBeInstanceOf(Date);
      expect(s1.payhere_cancelled_at).toBeInstanceOf(Date);
      ctx.payHereCancel.mockClear();
      await notify({
        ...order,
        payment_id: 'P2',
        subscription_id: 'S2',
      }).expect(200);

      expect(await row('subscription', { payhere_sub_id: 'S2' })).toMatchObject(
        { is_active: true },
      );
      // S1 ended by the member's cancel, not by this switch
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        {
          ended_reason: 'CANCELLED_BY_MEMBER',
          replaced_by_payhere_sub_id: null,
        },
      );
      expect(ctx.payHereCancel).not.toHaveBeenCalled();
    });

    it("a switch checkout doesn't replace a plan other than the one it was opened for", async () => {
      const order = await switchOrder(); // replaces S1
      // S1 ends and the member starts another plan before paying the switch
      await http().post('/subscription/cancel').set(auth()).expect(201);
      const other = await newOrder(PACKAGE_WEEKLY);
      await notify({
        ...other,
        payment_id: 'P3',
        subscription_id: 'S3',
      }).expect(200);
      ctx.payHereCancel.mockClear();

      await notify({
        ...order,
        payment_id: 'P2',
        subscription_id: 'S2',
      }).expect(200);

      // S3 stays; the late switch checkout is a duplicate
      expect(await row('subscription', { payhere_sub_id: 'S3' })).toMatchObject(
        { is_active: true },
      );
      const s2 = await row('subscription', { payhere_sub_id: 'S2' });
      expect(s2).toMatchObject({
        is_active: false,
        ended_reason: 'DUPLICATE',
        replaced_by_payhere_sub_id: null,
      });
      expect(s2.payhere_cancelled_at).toBeInstanceOf(Date);
      expect(ctx.payHereCancel).toHaveBeenCalledWith('S2');
    });

    describe('when PayHere keeps billing the replaced plan', () => {
      const adminKey = { 'x-admin-key': 'test-admin-key-0123456789' };
      beforeEach(async () => {
        ctx.payHereCancel.mockResolvedValueOnce({
          status: -1,
          msg: 'Unable to cancel',
        });
        const order = await switchOrder();
        await notify({
          ...order,
          payment_id: 'P2',
          subscription_id: 'S2',
        }).expect(200);
        ctx.payHereCancel.mockClear();
      });

      it("PayHere's own stopped notice records that it no longer bills it", async () => {
        await notify({
          order_id: (await row('subscription', { payhere_sub_id: 'S1' }))
            .payhere_order_id as string,
          payment_id: 'P9',
          subscription_id: 'S1',
          message_type: 'RECURRING_STOPPED',
          item_rec_status: '-1',
          status_code: '-2',
        }).expect(200);

        const s1 = await row('subscription', { payhere_sub_id: 'S1' });
        expect(s1.payhere_cancelled_at).toBeInstanceOf(Date);
        // still recorded as replaced, not as stopped by PayHere
        expect(s1).toMatchObject({
          ended_reason: 'SWITCHED',
          replaced_by_payhere_sub_id: 'S2',
        });
      });

      it('the admin endpoint cancels it again at PayHere and records it', async () => {
        await http()
          .post('/transaction/payhere-cancel/S1')
          .set(adminKey)
          .expect(201)
          .expect({ payhere_sub_id: 'S1', ended_reason: 'SWITCHED' });

        expect(ctx.payHereCancel).toHaveBeenCalledWith('S1');
        expect(
          (await row('subscription', { payhere_sub_id: 'S1' }))
            .payhere_cancelled_at,
        ).toBeInstanceOf(Date);
        // done: it isn't waiting any more
        await http()
          .post('/transaction/payhere-cancel/S1')
          .set(adminKey)
          .expect(404);
      });

      it('records nothing when PayHere refuses again, unless a human says it is cancelled', async () => {
        ctx.payHereCancel.mockResolvedValueOnce({
          status: -1,
          msg: 'Already cancelled',
        });
        await http()
          .post('/transaction/payhere-cancel/S1')
          .set(adminKey)
          .expect(502);
        expect(
          (await row('subscription', { payhere_sub_id: 'S1' }))
            .payhere_cancelled_at,
        ).toBeNull();

        ctx.payHereCancel.mockClear();
        await http()
          .post('/transaction/payhere-cancel/S1?already_cancelled=true')
          .set(adminKey)
          .expect(201);
        expect(ctx.payHereCancel).not.toHaveBeenCalled();
        expect(
          (await row('subscription', { payhere_sub_id: 'S1' }))
            .payhere_cancelled_at,
        ).toBeInstanceOf(Date);
      });

      it('only takes switched or duplicate plans still waiting, with the admin key', async () => {
        await http().post('/transaction/payhere-cancel/S1').expect(403);
        // the active plan, and one that doesn't exist
        await http()
          .post('/transaction/payhere-cancel/S2')
          .set(adminKey)
          .expect(404);
        await http()
          .post('/transaction/payhere-cancel/S404')
          .set(adminKey)
          .expect(404);
        expect(ctx.payHereCancel).not.toHaveBeenCalled();
      });
    });
  });

  describe('re-sent and mislabelled notifications', () => {
    it('a resent SUCCESS does not re-activate a cancelled plan', async () => {
      const { order_id } = await newOrder();
      const paid = { order_id, payment_id: 'P1', subscription_id: 'S1' };
      await notify(paid).expect(200);
      const auth = { Authorization: `Bearer ${ctx.tokenFor(USER)}` };
      await http().post('/subscription/cancel').set(auth).expect(201);

      await notify(paid).expect(200); // PayHere resends the old success
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: false },
      );
      await http()
        .post('/subscription/payhere-link')
        .set(auth)
        .send({ package_id: PACKAGE_WEEKLY })
        .expect(201);
    });

    it('logs the payment under its real owner, not custom_1', async () => {
      const log = jest.spyOn(
        ctx.app.get(TelegramLoggerService),
        'logNewTransaction',
      );
      const { order_id } = await newOrder();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        custom_1: OTHER_USER,
      }).expect(200);
      expect(log).toHaveBeenCalledWith(
        'P1',
        expect.anything(),
        USER,
        'SUCCESS',
        false, // not a one-time buy
      );
      log.mockRestore();
    });
  });

  describe('later notifications', () => {
    let order_id: string;
    beforeEach(async () => {
      ({ order_id } = await newOrder());
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
    });

    it('a renewal (same order, new payment_id) adds a transaction', async () => {
      await notify({
        order_id,
        payment_id: 'P2',
        subscription_id: 'S1',
        message_type: 'RECURRING_INSTALLMENT_SUCCESS',
      }).expect(200);
      expect(
        await ctx
          .knex('transaction')
          .where({ payhere_sub_id: 'S1', status: 'SUCCESS' })
          .count('* as c')
          .first(),
      ).toEqual({ c: '2' });
    });

    it('a duplicate SUCCESS is idempotent', async () => {
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      expect(await ctx.knex('transaction').count('* as c').first()).toEqual({
        c: '1',
      });
    });

    it('a late PENDING does not downgrade SUCCESS', async () => {
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '0',
      }).expect(200);
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'SUCCESS',
      });
    });

    it('SUCCESS can become CHARGEBACK, which is final', async () => {
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '-3',
      }).expect(200);
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'CHARGEBACK',
      });
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
        status_code: '2',
      }).expect(200);
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'CHARGEBACK',
      });
    });

    // USER already has an active plan here (a 2nd link would be a 409), so
    // the second checkout is inserted directly.
    const insertOrder = (id: string) =>
      ctx
        .knex('buy_order')
        .insert({ order_id: id, user_id: USER, package_id: PACKAGE_WEEKLY });

    it('rejects a different order_id for an existing subscription', async () => {
      await insertOrder('order-2');
      await notify({
        order_id: 'order-2',
        payment_id: 'P9',
        subscription_id: 'S1',
      }).expect(400);
    });

    it('rejects a payment_id that belongs to another subscription', async () => {
      await insertOrder('order-2');
      await notify({
        order_id: 'order-2',
        payment_id: 'P1',
        subscription_id: 'S2',
      }).expect(400);
    });

    it.each([
      ['RECURRING_STOPPED', '-1', '-2'],
      ['RECURRING_COMPLETE', '1', '2'],
    ])(
      '%s deactivates the subscription',
      async (message_type, item_rec_status, status_code) => {
        await notify({
          order_id,
          payment_id: 'P5',
          subscription_id: 'S1',
          message_type,
          item_rec_status,
          status_code,
        }).expect(200);
        const s1 = await row('subscription', { payhere_sub_id: 'S1' });
        expect(s1).toMatchObject({
          is_active: false,
          ended_reason: 'STOPPED_BY_PAYHERE',
        });
        expect(s1.ended_at).toBeInstanceOf(Date);
        expect(s1.payhere_cancelled_at).toBeInstanceOf(Date);
      },
    );
  });

  describe('payment_id 0 (no charge made)', () => {
    let alert: jest.SpyInstance;
    let first: string;
    let second: string;
    beforeEach(async () => {
      alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      // Two checkouts before either is paid (no active plan yet)
      ({ order_id: first } = await newOrder());
      ({ order_id: second } = await newOrder(PACKAGE_MONTHLY));
      await notify({
        order_id: first,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      ctx.payHereFindPayment.mockClear();
      alert.mockClear();
    });
    afterEach(() => alert.mockRestore());
    const failedCharge = (order_id: string, subscription_id: string) =>
      notify({
        order_id,
        payment_id: '0',
        subscription_id,
        status_code: '-2',
      });

    it('a failed charge on each of two plans is accepted, recorded on neither, and changes neither', async () => {
      // S2's first charge fails (how the stray production row was made)
      await failedCharge(second, 'S2').expect(200);
      // S1's renewal fails: used to be refused as "payment_id belongs to a
      // different subscription"
      await failedCharge(first, 'S1').expect(200);

      expect(await row('transaction', { payhere_pay_id: '0' })).toBeUndefined();
      expect(await row('subscription', { payhere_sub_id: 'S1' })).toMatchObject(
        { is_active: true, ended_at: null },
      );
      expect(await row('subscription', { payhere_sub_id: 'S2' })).toMatchObject(
        { is_active: false },
      );
      expect(ctx.payHereFindPayment).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();
    });

    it('is not blocked by a payment_id 0 row an earlier release recorded', async () => {
      await failedCharge(second, 'S2').expect(200);
      await ctx.knex('transaction').insert({
        payhere_pay_id: '0',
        kind: 'RECURRING',
        payhere_sub_id: 'S2',
        user_id: USER,
        status: 'FAILED',
        retry_count: 0,
      });
      await failedCharge(first, 'S1').expect(200);
      expect(alert).not.toHaveBeenCalled();
      expect(await row('transaction', { payhere_pay_id: '0' })).toMatchObject({
        payhere_sub_id: 'S2',
        status: 'FAILED',
      });
    });

    it('PayHere stopping the plan with payment_id 0 still ends it', async () => {
      await notify({
        order_id: first,
        payment_id: '0',
        subscription_id: 'S1',
        status_code: '-2',
        message_type: 'RECURRING_STOPPED',
        item_rec_status: '-1',
      }).expect(200);
      const s1 = await row('subscription', { payhere_sub_id: 'S1' });
      expect(s1).toMatchObject({
        is_active: false,
        ended_reason: 'STOPPED_BY_PAYHERE',
      });
      // Unsigned stop fields and no payment to look up: not PayHere's word
      expect(s1.payhere_cancelled_at).toBeNull();
      expect(await row('transaction', { payhere_pay_id: '0' })).toBeUndefined();
    });

    it("doesn't take a switched plan off the review page on a payment_id 0 stop", async () => {
      await ctx.knex('subscription').where({ payhere_sub_id: 'S1' }).update({
        is_active: false,
        ended_at: new Date(),
        ended_reason: 'SWITCHED',
        payhere_cancelled_at: null,
      });
      await notify({
        order_id: first,
        payment_id: '0',
        subscription_id: 'S1',
        status_code: '-2',
        message_type: 'RECURRING_STOPPED',
        item_rec_status: '-1',
      }).expect(200);
      expect(
        (await row('subscription', { payhere_sub_id: 'S1' }))
          .payhere_cancelled_at,
      ).toBeNull();
      const { plansStillBillingQuery } = await import(
        '../src/modules/settlement/review-queues'
      );
      const waiting = (await plansStillBillingQuery(ctx.knex).select(
        'subscription.payhere_sub_id',
      )) as { payhere_sub_id: string }[];
      expect(waiting.map((p) => p.payhere_sub_id)).toEqual(['S1']);
    });

    it('refuses a SUCCESS with payment_id 0 and records nothing', async () => {
      await notify({
        order_id: first,
        payment_id: '0',
        subscription_id: 'S1',
      }).expect(400);
      expect(await row('transaction', { payhere_pay_id: '0' })).toBeUndefined();
      expect(ctx.payHereFindPayment).not.toHaveBeenCalled();
    });
  });

  describe('price API outage', () => {
    it('stores SUCCESS without sats, then the backfill cron prices it', async () => {
      const { order_id } = await newOrder();
      const price = ctx.app.get(
        (await import('../src/modules/bitcoin-price/bitcoin-price.service'))
          .BitcoinPriceService,
      );
      const spy = jest
        .spyOn(price, 'calculateSatoshis')
        .mockResolvedValueOnce(null);

      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'SUCCESS',
        satoshis_purchased: null,
      });

      spy.mockRestore();
      const { TransactionService } = await import(
        '../src/modules/transaction/transaction.service'
      );
      await ctx.app.get(TransactionService).backfillMissingBitcoinData();
      expect(
        Number(
          (await row('transaction', { payhere_pay_id: 'P1' }))
            .satoshis_purchased,
        ),
      ).toBe(sats(980));
    });

    it('prices the payment from the rate log when the live price is down', async () => {
      const { order_id } = await newOrder();
      const { BitcoinPriceService } = await import(
        '../src/modules/bitcoin-price/bitcoin-price.service'
      );
      const price = ctx.app.get(BitcoinPriceService);
      // The cron logged a rate a minute ago: 64,000 × 330 = 21,120,000
      await price.recordExchangeRate();
      const loggedAt = new Date(Date.now() - 60_000);
      await ctx.knex('exchange_rate_log').update({
        btc_usd: 64_000,
        btc_lkr: 21_120_000,
        created_at: loggedAt,
      });

      const spy = jest.spyOn(price, 'getBtcUsd').mockResolvedValue(null);
      try {
        await notify({
          order_id,
          payment_id: 'P1',
          subscription_id: 'S1',
        }).expect(200);
      } finally {
        spy.mockResolvedValue(BTC_USD);
      }
      const tx = await row('transaction', { payhere_pay_id: 'P1' });
      expect(Number(tx.btc_price_at_purchase)).toBe(21_120_000);
      // 980 LKR net / 21,120,000
      expect(Number(tx.satoshis_purchased)).toBe(4640);
      // The row shows it wasn't a live price: its price timestamp is the
      // logged rate's (a minute before the payment), not the payment's
      expect(new Date(tx.coingecko_timestamp).getTime()).toBe(
        loggedAt.getTime(),
      );
      expect(new Date(tx.created_at).getTime()).toBeGreaterThan(
        loggedAt.getTime() + 30_000,
      );
    });

    it('a live price is stamped with the time of the payment', async () => {
      const { order_id } = await newOrder();
      const before = Date.now();
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      const tx = await row('transaction', { payhere_pay_id: 'P1' });
      expect(new Date(tx.coingecko_timestamp).getTime()).toBeGreaterThanOrEqual(
        before - 1000,
      );
    });

    it('keeps one active rate, and a deactivated rate is not used', async () => {
      const { order_id } = await newOrder();
      const { BitcoinPriceService } = await import(
        '../src/modules/bitcoin-price/bitcoin-price.service'
      );
      const price = ctx.app.get(BitcoinPriceService);
      await price.recordExchangeRate();
      // Another instance's tick in the same minute: the claim is taken, so
      // nothing is recorded
      await price.recordExchangeRate();
      expect(await ctx.knex('exchange_rate_log').select('id')).toHaveLength(1);
      // Release the once-a-minute claim
      const { RedisService } = await import(
        '../src/modules/redis/redis.service'
      );
      await ctx.app.get(RedisService).del(CacheKeys.bitcoin.rateLogClaim());
      await price.recordExchangeRate();
      const rows = await ctx
        .knex('exchange_rate_log')
        .select('id', 'is_active')
        .orderBy('id');
      expect(rows.map((r: { is_active: boolean }) => r.is_active)).toEqual([
        false,
        true,
      ]);

      // A human takes the rate out of use
      await ctx.knex('exchange_rate_log').update({ is_active: false });
      const spy = jest.spyOn(price, 'getBtcUsd').mockResolvedValue(null);
      try {
        await notify({
          order_id,
          payment_id: 'P1',
          subscription_id: 'S1',
        }).expect(200);
      } finally {
        spy.mockResolvedValue(BTC_USD);
      }
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'SUCCESS',
        satoshis_purchased: null,
      });
    });

    it('a logged rate that is too old is not used', async () => {
      const { order_id } = await newOrder();
      const { BitcoinPriceService } = await import(
        '../src/modules/bitcoin-price/bitcoin-price.service'
      );
      const price = ctx.app.get(BitcoinPriceService);
      await price.recordExchangeRate();
      await ctx
        .knex('exchange_rate_log')
        .update({ created_at: new Date(Date.now() - 6 * 60_000) });

      const spy = jest.spyOn(price, 'getBtcUsd').mockResolvedValue(null);
      try {
        await notify({
          order_id,
          payment_id: 'P1',
          subscription_id: 'S1',
        }).expect(200);
      } finally {
        spy.mockResolvedValue(BTC_USD);
      }
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        status: 'SUCCESS',
        satoshis_purchased: null,
      });
    });

    it('does not auto-price old payments; alerts about them instead', async () => {
      const { order_id } = await newOrder();
      const price = ctx.app.get(
        (await import('../src/modules/bitcoin-price/bitcoin-price.service'))
          .BitcoinPriceService,
      );
      jest.spyOn(price, 'calculateSatoshis').mockResolvedValueOnce(null);
      await notify({
        order_id,
        payment_id: 'P1',
        subscription_id: 'S1',
      }).expect(200);
      await ctx
        .knex('transaction')
        .where({ payhere_pay_id: 'P1' })
        .update({ created_at: new Date(Date.now() - 25 * 60 * 60 * 1000) });

      const service = ctx.app.get(TransactionService);
      await service.backfillMissingBitcoinData();
      expect(await row('transaction', { payhere_pay_id: 'P1' })).toMatchObject({
        satoshis_purchased: null,
      });

      const alert = jest.spyOn(ctx.app.get(TelegramLoggerService), 'logAlert');
      await service.alertStaleUnpricedPayments();
      expect(alert).toHaveBeenCalledWith(
        'Backfill',
        expect.stringContaining('P1'),
      );
      alert.mockRestore();
    });
  });
});
