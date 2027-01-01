import * as request from 'supertest';
import { createHmac } from 'crypto';
import {
  createTestApp,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { signInAdmin } from './support/admin-session';
import { asAdmin, asUser } from './support/bank-account-helpers';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

const CEYPASS = 'https://pass.example.test';
const WEBHOOK_SECRET = 'whsec_test_0123456789';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';
const APP = 'https://app.example.test';

type Answer = { status?: number; body: Record<string, unknown> } | Error;

const kyc = {
  status: 200,
  body: {
    link_id: LINK,
    status: 'VERIFIED',
    verified_at: '2026-12-01T00:00:00.000Z',
    expires_at: null,
    workflows: ['id_liveness'],
    profile: {
      full_name: 'TEST USER',
      date_of_birth: '1990-01-15',
      nationality: 'Sri Lanka',
      nationality_code: 'LKA',
    },
    address: '12 Galle Road, Colombo 03',
    document: { type: 'Identity Card', number: '199012345678' },
  },
};

const ceypassAccount = (over: Record<string, unknown> = {}) => ({
  id: 'bac_1',
  bank_code: 7010,
  bank_name: 'Bank of Ceylon',
  account_number_masked: '••••7890',
  holder_name: 'TEST USER',
  status: 'PENDING_REVIEW',
  is_default: true,
  submitted_by_this_product: true,
  rejection_reason: null,
  ...over,
});
const list = (...accounts: Record<string, unknown>[]) => ({
  body: { bank_accounts: accounts },
});
describe('Bank accounts through CeyPass (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  let answers: Record<string, Answer[]>;
  let calls: { method: string; path: string; raw: string }[];

  const link = () =>
    ctx.knex('user').where('id', USER).update({ ceypass_link_id: LINK });
  const rows = (): Promise<Record<string, unknown>[]> =>
    ctx
      .knex('user_bank_account')
      .where({ user_id: USER })
      .orderBy('created_at', 'asc');
  const webhook = (type = 'bank_account.updated') => {
    const raw = JSON.stringify({
      id: 'evt_1',
      type,
      created_at: new Date().toISOString(),
      link_id: LINK,
    });
    const timestamp = String(Date.now());
    return http()
      .post('/ceypass/webhook')
      .set('Content-Type', 'application/json')
      .set('x-ceypass-timestamp', timestamp)
      .set(
        'x-ceypass-signature',
        createHmac('sha256', WEBHOOK_SECRET)
          .update(`${timestamp}.${raw}`)
          .digest('hex'),
      )
      .send(raw);
  };

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    await resetData(ctx);
    for (const key of [
      'CEYPASS_URL',
      'CEYPASS_CLIENT_ID',
      'CEYPASS_API_KEY',
      'CEYPASS_WEBHOOK_SECRET',
      'APP_URL',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY =
      'ak_live_0123456789abcdef.sk_live_test-secret';
    process.env.CEYPASS_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.APP_URL = APP;

    answers = {};
    calls = [];
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      const path = url.slice(CEYPASS.length);
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        path,
        raw: typeof init?.body === 'string' ? init.body : '',
      });
      const key = `${method} ${path.split('?')[0]}`;
      // KYC is read live by every KYC gate: verified unless a test says otherwise
      const answer =
        answers[key]?.shift() ?? (key === 'GET /v1/kyc' ? kyc : undefined);
      if (!answer) throw new Error(`No CeyPass answer for ${method} ${path}`);
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify(answer.body), {
        status: answer.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('treats a member without CeyPass as unverified', async () => {
    // A web session: a Mini App one is stopped first by the CeyPass gate (403)
    await ctx
      .knex('user_session')
      .where({ user_id: USER })
      .update({ kind: 'web' });
    // Their stored (Didit) approval doesn't count: KYC is CeyPass's
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass-session', { returnTo: '/settings' })
      .expect(403);
    expect(res.body.message).toContain('KYC verification not started');
    expect(calls).toHaveLength(0);
  });

  it('sends a linked member to CeyPass instead of taking a statement here', async () => {
    await link();
    const upload = await asUser(ctx, USER)
      .post('/bank-accounts/statement-upload', {
        contentType: 'application/pdf',
        size: 1000,
      })
      .expect(409);
    expect(upload.body.code).toBe('ceypass_bank_required');

    answers['POST /v1/bank-account/session'] = [
      {
        status: 201,
        body: {
          url: `${CEYPASS}/bank/add?session=bls_x`,
          expires_at: '2026-12-10T00:15:00.000Z',
        },
      },
    ];
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass-session', {
        returnTo: '//evil.test/x',
      })
      .expect(201);
    expect(res.body).toEqual({ url: `${CEYPASS}/bank/add?session=bls_x` });
    // An unsafe return path falls back to the app's root
    const session = calls.find((c) => c.path === '/v1/bank-account/session');
    expect(JSON.parse(session!.raw)).toEqual({
      link_id: LINK,
      return_url: `${APP}/`,
    });
  });

  const verified = (id: string, over: Record<string, unknown> = {}) =>
    ceypassAccount({
      id,
      status: 'VERIFIED',
      is_default: false,
      submitted_by_this_product: false,
      ...over,
    });
  const detail = (id: string, number: string) => ({
    body: {
      bank_account: {
        id,
        bank_code: 7010,
        bank_name: 'Bank of Ceylon',
        branch: null,
        account_number: number,
        holder_name: 'TEST USER',
      },
    },
  });
  const BAC_1 = () =>
    verified('bac_1', {
      is_default: true,
      account_number_masked: '••••7890',
    });
  const BAC_2 = () => verified('bac_2', { account_number_masked: '••••4321' });
  const payoutCalls = () =>
    calls.filter((c) => c.path.includes('/payout-detail')).map((c) => c.path);
  const picker = async () =>
    (await asUser(ctx, USER).get('/bank-accounts').expect(200)).body as {
      ceypassId: string;
      chosen: boolean;
      selectable: boolean;
      fellBack: boolean;
      status: string;
      accountNumber: string;
      accountName: string;
    }[];

  it('lists the CeyPass accounts live, with the default chosen and registered with CeyPay once', async () => {
    await link();
    const inReview = ceypassAccount({
      id: 'bac_3',
      is_default: false,
      account_number_masked: '••••5555',
    });
    answers['GET /v1/bank-account/list'] = [
      list(BAC_2(), inReview, BAC_1()),
      list(BAC_2(), inReview, BAC_1()),
    ];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    const first = await picker();
    expect(first.map((a) => [a.ceypassId, a.chosen, a.selectable])).toEqual([
      ['bac_1', true, true],
      ['bac_2', false, true],
      ['bac_3', false, false],
    ]);
    expect(first[0]).toMatchObject({
      status: 'VERIFIED',
      accountNumber: '••••7890',
      accountName: 'TEST USER',
      fellBack: false,
    });
    // CeyPay got the full number; we keep a pointer and the last 4 digits
    expect(ctx.ceyPay.addBankAccount).toHaveBeenCalledTimes(1);
    expect(ctx.ceyPay.addBankAccount).toHaveBeenCalledWith(expect.any(String), {
      bankCode: 7010,
      accountNumber: '1234567890',
      accountName: 'TEST USER',
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      ceypass_bank_account_id: 'bac_1',
      account_number: '7890',
      account_name: '',
      statement_key: null,
      status: 'VERIFIED',
      is_active: true,
    });
    expect(row.ceypay_user_bank_id).toBeTruthy();
    expect(JSON.stringify(await rows())).not.toContain('1234567890');

    // Read again: nothing registered again
    await picker();
    expect(payoutCalls()).toHaveLength(1);
    expect(ctx.ceyPay.addBankAccount).toHaveBeenCalledTimes(1);

    // Not ours to review
    const cookies = await signInAdmin(ctx);
    const queue = await asAdmin(ctx, cookies)
      .get('/admin/bank-reviews?status=VERIFIED')
      .expect(200);
    expect(queue.body.items).toHaveLength(0);
  });

  it('switches to another verified account, and back to the first without registering it again', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = Array.from({ length: 8 }, () =>
      list(BAC_1(), BAC_2()),
    );
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    answers['GET /v1/bank-account/bac_2/payout-detail'] = [
      detail('bac_2', '9999994321'),
    ];
    await picker();

    const chosen = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_2')
      .expect(201);
    expect(chosen.body).toMatchObject({ ceypassId: 'bac_2', chosen: true });
    let all = await rows();
    expect(all.map((r) => [r.ceypass_bank_account_id, r.is_active])).toEqual([
      ['bac_1', false],
      ['bac_2', true],
    ]);

    await asUser(ctx, USER).post('/bank-accounts/ceypass/bac_1').expect(201);
    all = await rows();
    expect(all.map((r) => [r.ceypass_bank_account_id, r.is_active])).toEqual([
      ['bac_1', true],
      ['bac_2', false],
    ]);
    // Each was registered once
    expect(ctx.ceyPay.addBankAccount).toHaveBeenCalledTimes(2);
    expect(payoutCalls()).toEqual([
      '/v1/bank-account/bac_1/payout-detail?link_id=' + LINK,
      '/v1/bank-account/bac_2/payout-detail?link_id=' + LINK,
    ]);
  });

  it("can't choose an account CeyPass is still checking, or one that isn't theirs", async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ id: 'bac_3' })),
      list(ceypassAccount({ id: 'bac_3' })),
    ];
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_3')
      .expect(409);
    expect(res.body.code).toBe('bank_account_not_verified');
    await asUser(ctx, USER).post('/bank-accounts/ceypass/bac_9').expect(404);
    expect(ctx.ceyPay.addBankAccount).not.toHaveBeenCalled();
  });

  it('moves payouts to the default when the chosen account is removed on CeyPass, and says so', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      list(BAC_1(), BAC_2()),
      list(BAC_1(), BAC_2()),
      list(BAC_1()),
      list(BAC_1()),
    ];
    answers['GET /v1/bank-account/bac_2/payout-detail'] = [
      detail('bac_2', '9999994321'),
    ];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    const notifyUser = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);
    // Chosen before the default was ever registered
    await asUser(ctx, USER).post('/bank-accounts/ceypass/bac_2').expect(201);

    const after = await picker();
    expect(after).toEqual([
      expect.objectContaining({
        ceypassId: 'bac_1',
        chosen: true,
        fellBack: true,
      }),
    ]);
    expect(notifyUser).toHaveBeenCalledWith(
      USER,
      expect.stringContaining('Payout account changed'),
    );
    const all = await rows();
    expect(all.map((r) => [r.ceypass_bank_account_id, r.is_active])).toEqual([
      ['bac_2', false],
      ['bac_1', true],
    ]);
    // Told once
    expect((await picker())[0].fellBack).toBe(false);
  });

  it('with no verified account left, chooses none and selling asks to add one', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      list(BAC_1()),
      list(),
      list(),
      list(),
      list(),
    ];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    await picker();
    // CeyPass tells us it's gone
    await webhook().expect(200);
    const [row] = await rows();
    expect(row.is_active).toBe(false);
    expect(await picker()).toEqual([]);
    const sell = await asUser(ctx, USER)
      .post('/sell/quote', { sats: 10_000 })
      .expect(403);
    expect(sell.body.message).toContain('Add a bank account');
  });

  it('tells the member about accounts CeyPass just decided, once each', async () => {
    await link();
    const now = new Date().toISOString();
    const decided = () =>
      list(
        verified('bac_1', {
          is_default: true,
          account_number_masked: '••••7890',
          reviewed_at: now,
        }),
        ceypassAccount({
          id: 'bac_2',
          is_default: false,
          status: 'REJECTED',
          account_number_masked: '••••4321',
          rejection_reason: 'Name does not match',
          reviewed_at: now,
        }),
        // Decided long ago: not news
        verified('bac_3', {
          account_number_masked: '••••5555',
          reviewed_at: '2026-01-01T00:00:00.000Z',
        }),
      );
    answers['GET /v1/bank-account/list'] = [decided(), decided()];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    await webhook().expect(200);
    await webhook().expect(200);
    const notices = await ctx
      .knex('notification')
      .where({ user_id: USER })
      .orderBy('kind', 'asc')
      .select<{ kind: string; body: string }[]>('kind', 'body');
    expect(notices).toEqual([
      {
        kind: 'BANK_REJECTED',
        body: expect.stringContaining('Bank of Ceylon ••4321'),
      },
      {
        kind: 'BANK_VERIFIED',
        body: expect.stringContaining('Bank of Ceylon ••7890'),
      },
    ]);
    // The payout account is still kept in step
    expect((await rows()).map((r) => r.ceypass_bank_account_id)).toEqual([
      'bac_1',
    ]);
  });

  it('leaves an account reviewed here in the table but never pays to it', async () => {
    await link();
    await ctx.knex('user_bank_account').insert({
      user_id: USER,
      bank_code: 7010,
      bank_name: 'Bank of Ceylon',
      account_number: '1111222233',
      account_name: 'TEST USER',
      status: 'VERIFIED',
      statement_key: 'bank-statements/x/old.pdf',
      ceypay_user_bank_id: '00000000-0000-4000-8000-000000000001',
    });
    answers['GET /v1/bank-account/list'] = [list(), list(), list()];
    expect(await picker()).toEqual([]);
    await asUser(ctx, USER).post('/sell/quote', { sats: 10_000 }).expect(403);
    const [old] = await rows();
    expect(old).toMatchObject({ is_active: true, status: 'VERIFIED' });
  });

  const oldReviewedHere = async (status: 'VERIFIED' | 'PENDING_REVIEW') => {
    const [row] = await ctx
      .knex('user_bank_account')
      .insert({
        user_id: USER,
        bank_code: 7010,
        bank_name: 'Bank of Ceylon',
        account_number: '1111222233',
        account_name: 'TEST USER',
        status,
        statement_key: 'bank-statements/x/old.pdf',
        ceypay_user_bank_id:
          status === 'VERIFIED' ? '00000000-0000-4000-8000-000000000001' : null,
      })
      .returning<{ id: string }[]>('id');
    return row.id;
  };

  it.each(['VERIFIED', 'PENDING_REVIEW'] as const)(
    'chooses a CeyPass account over an active %s account reviewed here, which goes inactive',
    async (status) => {
      await link();
      const oldId = await oldReviewedHere(status);
      answers['GET /v1/bank-account/list'] = [list(BAC_1()), list(BAC_1())];
      answers['GET /v1/bank-account/bac_1/payout-detail'] = [
        detail('bac_1', '1234567890'),
      ];
      const items = await picker();
      expect(items.map((a) => [a.ceypassId, a.chosen])).toEqual([
        ['bac_1', true],
      ]);
      const all = await rows();
      expect(all.find((r) => r.id === oldId)).toMatchObject({
        is_active: false,
        status,
      });
      expect(
        all.filter((r) => r.is_active).map((r) => r.ceypass_bank_account_id),
      ).toEqual(['bac_1']);
    },
  );

  it('drops a pending account it retired from the review queue, and refuses to review it', async () => {
    await link();
    const oldId = await oldReviewedHere('PENDING_REVIEW');
    answers['GET /v1/bank-account/list'] = [list(BAC_1()), list(BAC_1())];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    await picker();
    const cookies = await signInAdmin(ctx);
    const queue = await asAdmin(ctx, cookies)
      .get('/admin/bank-reviews')
      .expect(200);
    expect(queue.body).toMatchObject({ total: 0, items: [] });
    await asAdmin(ctx, cookies)
      .get('/admin/bank-reviews/pending-count')
      .expect(200, { pending: 0 });
    for (const action of ['approve', 'reject']) {
      const res = await asAdmin(ctx, cookies)
        .post(`/admin/bank-reviews/${oldId}/${action}`, { reason: 'x' })
        .expect(409);
      expect(res.body.code).toBe('bank_account_inactive');
    }
    expect(
      await ctx.knex('user_bank_account').where('id', oldId).first(),
    ).toMatchObject({ is_active: false, status: 'PENDING_REVIEW' });
  });

  it('keeps the old account while a sale to it is in flight', async () => {
    await link();
    const oldId = await oldReviewedHere('VERIFIED');
    await ctx.knex('sell_order').insert({
      id: '6f1b6a4e-1d1a-4c3e-9a51-3f0e7a1b2c3d',
      user_id: USER,
      user_bank_account_id: oldId,
      status: 'COLLECTING',
      sats: 20000,
      fee_basis_points: 100,
      btc_lkr_buying_rate: 21450000,
      gross_lkr: 4290,
      fee_lkr: 43,
      bank_charge_lkr: 30,
      amount_lkr: 4217,
      expires_at: new Date(Date.now() + 60_000),
    });
    answers['GET /v1/bank-account/list'] = [list(BAC_1()), list(BAC_1())];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    // The read doesn't fail: nothing is chosen yet
    const items = await picker();
    expect(items.map((a) => [a.ceypassId, a.chosen])).toEqual([
      ['bac_1', false],
    ]);
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_1')
      .expect(409);
    expect(res.body.message).toContain('in progress');
    const all = await rows();
    expect(all.find((r) => r.id === oldId)).toMatchObject({ is_active: true });
    expect(all.filter((r) => r.is_active)).toHaveLength(1);
  });

  it("skips a default whose holder isn't the person on the member's verified ID", async () => {
    await link();
    const theirs = verified('bac_4', {
      is_default: true,
      holder_name: 'SOMEONE ELSE ENTIRELY',
    });
    answers['GET /v1/bank-account/list'] = [
      list(theirs, BAC_2()),
      list(theirs, BAC_2()),
      list(theirs, BAC_2()),
    ];
    answers['GET /v1/bank-account/bac_2/payout-detail'] = [
      detail('bac_2', '9999994321'),
    ];
    const items = await picker();
    expect(items[0]).toMatchObject({ ceypassId: 'bac_2', chosen: true });
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_4')
      .expect(422);
    expect(res.body.code).toBe('holder_name_mismatch');
  });

  it('registers a Sri Lankan identity card without a nationality code, and answers plainly for a passport without one', async () => {
    await link();
    const withoutCode = (type: string) => ({
      body: {
        ...kyc.body,
        profile: { ...kyc.body.profile, nationality_code: null },
        document: { type, number: '199012345678' },
      },
    });
    const prepare = (type: string) => {
      answers['GET /v1/kyc'] = Array.from({ length: 5 }, () =>
        withoutCode(type),
      );
      answers['GET /v1/bank-account/list'] = [list(BAC_1()), list(BAC_1())];
      answers['GET /v1/bank-account/bac_1/payout-detail'] = [
        detail('bac_1', '1234567890'),
      ];
    };
    const alert = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined);
    prepare('Passport');
    const refused = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_1')
      .expect(422);
    expect(refused.body.message).toBe(
      "We couldn't set up payouts with your verified ID. Please contact support.",
    );
    expect(ctx.ceyPay.addBankAccount).not.toHaveBeenCalled();

    // Support hears about it once, though every read of the list tries again
    prepare('Passport');
    await picker();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith(
      'Bank account',
      expect.stringContaining('nationality'),
      expect.objectContaining({ level: 'stopped' }),
    );
    alert.mockRestore();

    // Just reading the list chooses it: the app's home step ticks by itself
    prepare('Identity Card');
    expect(await picker()).toMatchObject([
      { ceypassId: 'bac_1', chosen: true },
    ]);
    expect(ctx.ceyPay.upsertUser).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ nationality: 'LK', idType: 'NIC' }),
    );
  });

  it("doesn't show the member CeyPay's own error", async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [list(BAC_1())];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    ctx.ceyPay.addBankAccount.mockRejectedValueOnce(
      new Error('CeyPay request failed: internal detail (HTTP 500)'),
    );
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_1')
      .expect(502);
    expect(res.body.message).toBe(
      "We couldn't set up this account right now. Try again in a few minutes, or contact support if it keeps happening.",
    );
    expect(await rows()).toHaveLength(0);
  });

  it("never registers a payout detail that isn't the account CeyPass lists", async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [list(BAC_1()), list(BAC_1())];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '5555550000'),
    ];
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_1')
      .expect(409);
    expect(res.body.message).toContain('contact support');
    expect(ctx.ceyPay.addBankAccount).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(0);
  });

  it('answers plainly when CeyPass refuses or answers oddly', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      { status: 403, body: { error: 'insufficient_scope', message: 'No' } },
      { body: { accounts: [] } },
    ];
    const consent = await asUser(ctx, USER).get('/bank-accounts').expect(409);
    expect(consent.body.code).toBe('ceypass_consent_required');
    await asUser(ctx, USER).get('/bank-accounts').expect(503);
  });

  it("shows an admin the member's CeyPass accounts and the payout one, changing nothing", async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      list(BAC_2(), BAC_1()),
      list(BAC_2(), BAC_1()),
    ];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    await picker(); // the member's own read chooses bac_1 (the default)
    const before = await rows();
    calls = [];

    answers['GET /v1/bank-account/list'] = [list(BAC_2(), BAC_1())];
    const admin = asAdmin(ctx, await signInAdmin(ctx));
    const { body } = await admin
      .get(`/admin/members/${USER}/details`)
      .expect(200);
    expect(body.bankSource).toBe('ceypass');
    expect(
      (body.bankAccounts as Record<string, unknown>[]).map((a) => [
        a.id,
        a.accountNumber,
        a.isDefault,
        a.payout,
      ]),
    ).toEqual([
      ['bac_2', '••••4321', false, false],
      ['bac_1', '••••7890', true, true],
    ]);
    // Read only: one list call, no payout detail, no CeyPay, no row touched
    expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'GET /v1/bank-account/list',
    ]);
    expect(await rows()).toEqual(before);

    // The chosen account rejected on CeyPass since: not marked as the payout one
    answers['GET /v1/bank-account/list'] = [
      list(
        BAC_2(),
        verified('bac_1', { is_default: true, status: 'REJECTED' }),
      ),
    ];
    const rejected = await admin
      .get(`/admin/members/${USER}/details`)
      .expect(200);
    expect(
      (rejected.body.bankAccounts as { payout: boolean }[]).some(
        (a) => a.payout,
      ),
    ).toBe(false);
    expect(await rows()).toEqual(before);

    // CeyPass down: the accounts are unknown, not "none"
    answers['GET /v1/bank-account/list'] = [new Error('connect ECONNREFUSED')];
    const down = await admin.get(`/admin/members/${USER}/details`).expect(200);
    expect(down.body.bankAccounts).toBeNull();
  });

  it('is managed on CeyPass, not removed here', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [list(BAC_1())];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      detail('bac_1', '1234567890'),
    ];
    await picker();
    const [row] = await rows();
    const res = await asUser(ctx, USER)
      .delete(`/bank-accounts/${String(row.id)}`)
      .expect(409);
    expect(res.body.code).toBe('ceypass_bank_managed');
  });
});
