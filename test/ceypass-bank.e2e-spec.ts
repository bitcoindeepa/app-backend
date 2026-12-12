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

const kyc: Answer = {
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
const payoutDetail = {
  body: {
    bank_account: {
      id: 'bac_1',
      bank_code: 7010,
      bank_name: 'Bank of Ceylon',
      branch: null,
      account_number: '1234567890',
      holder_name: 'TEST USER',
    },
  },
};

describe('Bank accounts through CeyPass (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  let answers: Record<string, Answer[]>;
  let calls: { method: string; path: string; raw: string }[];

  const link = () =>
    ctx.knex('user').where('id', USER).update({ ceypass_link_id: LINK });
  const rows = () =>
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

  it('adds what the member submitted on CeyPass, then registers it with CeyPay once CeyPass verifies it', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [list(ceypassAccount())];
    await webhook().expect(200);
    const [pending] = await rows();
    expect(pending).toMatchObject({
      status: 'PENDING_REVIEW',
      account_number: '7890',
      statement_key: null,
      ceypass_bank_account_id: 'bac_1',
    });
    // Not ours to review
    const cookies = await signInAdmin(ctx);
    const queue = await asAdmin(ctx, cookies)
      .get('/admin/bank-reviews')
      .expect(200);
    expect(queue.body.items).toHaveLength(0);
    await asAdmin(ctx, cookies)
      .post(`/admin/bank-reviews/${pending.id}/approve`)
      .expect(409);

    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ status: 'VERIFIED' })),
    ];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [payoutDetail];
    answers['GET /v1/kyc'] = [kyc];
    await webhook().expect(200);
    const [verified] = await rows();
    expect(verified).toMatchObject({
      status: 'VERIFIED',
      reviewed_by: 'ceypass',
      account_number: '7890',
    });
    expect(verified.ceypay_user_bank_id).toBeTruthy();
    // CeyPay got the full number; we kept only the last 4 digits
    expect(ctx.ceyPay.addBankAccount).toHaveBeenCalledWith(expect.any(String), {
      bankCode: 7010,
      accountNumber: '1234567890',
      accountName: 'TEST USER',
    });

    const view = await asUser(ctx, USER).get('/bank-accounts').expect(200);
    expect(view.body).toEqual([
      expect.objectContaining({ status: 'VERIFIED', onCeyPass: true }),
    ]);
  });

  it("applies CeyPass's rejection with its reason", async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount()),
      list(
        ceypassAccount({
          status: 'REJECTED',
          rejection_reason: 'Name does not match',
        }),
      ),
    ];
    await webhook().expect(200);
    await webhook().expect(200);
    const [row] = await rows();
    expect(row).toMatchObject({
      status: 'REJECTED',
      rejection_reason: 'Name does not match',
    });
  });

  it('asks CeyPass to send the event again when CeyPass is down', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [new Error('connect ECONNREFUSED')];
    await webhook().expect(503);
  });

  it('retires an account the member removed on CeyPass', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [list(ceypassAccount()), list()];
    await webhook().expect(200);
    await webhook().expect(200);
    const [row] = await rows();
    expect(row.is_active).toBe(false);
  });

  it('keeps an account the member removed here removed, though it is still on CeyPass', async () => {
    await link();
    const mine = ceypassAccount({ status: 'VERIFIED' });
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount()),
      list(mine),
      list(mine),
    ];
    await webhook().expect(200);
    const [row] = await rows();
    await asUser(ctx, USER).delete(`/bank-accounts/${row.id}`).expect(204);
    await webhook().expect(200);
    await webhook().expect(200);
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0].is_active).toBe(false);
    expect(ctx.ceyPay.addBankAccount).not.toHaveBeenCalled();
  });

  it('asks a member who linked before bank accounts were asked for to connect again', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      { status: 403, body: { error: 'insufficient_scope', message: 'No' } },
    ];
    const res = await asUser(ctx, USER)
      .get('/bank-accounts/ceypass-options')
      .expect(409);
    expect(res.body.code).toBe('ceypass_consent_required');
  });

  it('offers an account CeyPass verified for another app, and uses it at once', async () => {
    await link();
    const other = ceypassAccount({
      status: 'VERIFIED',
      submitted_by_this_product: false,
    });
    answers['GET /v1/bank-account/list'] = [list(other), list(other)];
    const options = await asUser(ctx, USER)
      .get('/bank-accounts/ceypass-options')
      .expect(200);
    expect(options.body).toEqual([
      {
        ceypassId: 'bac_1',
        bankCode: 7010,
        bankName: 'Bank of Ceylon',
        accountNumber: '7890',
        accountName: 'TEST USER',
      },
    ]);

    answers['GET /v1/bank-account/bac_1/payout-detail'] = [payoutDetail];
    answers['GET /v1/kyc'] = [kyc];
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_1')
      .expect(201);
    expect(res.body).toMatchObject({ status: 'VERIFIED', onCeyPass: true });
  });

  it('leaves the accounts as they are when the list answer has no list', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount()),
      { body: { accounts: [] } },
    ];
    await webhook().expect(200);
    await webhook().expect(503);
    const [row] = await rows();
    expect(row).toMatchObject({ is_active: true, status: 'PENDING_REVIEW' });
  });

  it("never registers a payout detail that isn't the account CeyPass verified", async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ status: 'VERIFIED' })),
    ];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [
      {
        body: {
          bank_account: {
            ...payoutDetail.body.bank_account,
            account_number: '9999999999',
          },
        },
      },
    ];
    answers['GET /v1/kyc'] = [kyc, kyc];
    const logAlert = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined);
    await webhook().expect(200);
    const [row] = await rows();
    // Rejected here once: the member is told, later syncs leave it alone
    expect(row).toMatchObject({
      status: 'REJECTED',
      reviewed_by: 'bitcoindeepa',
      approving_at: null,
    });
    expect(ctx.ceyPay.addBankAccount).not.toHaveBeenCalled();
    expect(logAlert).toHaveBeenCalledTimes(1);
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ status: 'VERIFIED' })),
    ];
    await webhook().expect(200);
    expect(logAlert).toHaveBeenCalledTimes(1);
  });

  it("refuses an account whose holder isn't the person on the member's verified ID", async () => {
    await link();
    // The name on their ID, read live from CeyPass
    const someoneElse: Answer = {
      body: {
        ...(kyc as { body: Record<string, unknown> }).body,
        profile: {
          full_name: 'SOMEONE ELSE ENTIRELY',
          date_of_birth: '1990-01-15',
          nationality: 'Sri Lanka',
          nationality_code: 'LKA',
        },
      },
    };
    answers['GET /v1/kyc'] = [someoneElse, someoneElse, someoneElse];
    const other = ceypassAccount({
      status: 'VERIFIED',
      submitted_by_this_product: false,
    });
    answers['GET /v1/bank-account/list'] = [list(other)];
    const res = await asUser(ctx, USER)
      .post('/bank-accounts/ceypass/bac_1')
      .expect(422);
    expect(res.body.code).toBe('holder_name_mismatch');
    expect(await rows()).toHaveLength(0);

    // Submitted through us and verified on CeyPass: rejected here once, not used
    const logAlert = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined);
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ status: 'VERIFIED' })),
      list(ceypassAccount({ status: 'VERIFIED' })),
    ];
    await webhook().expect(200);
    const [row] = await rows();
    expect(row).toMatchObject({
      status: 'REJECTED',
      reviewed_by: 'bitcoindeepa',
    });
    expect(row.rejection_reason).toMatch(/verified ID/);
    expect(ctx.ceyPay.addBankAccount).not.toHaveBeenCalled();
    await webhook().expect(200);
    expect(logAlert).toHaveBeenCalledTimes(1);

    // Removed by the member: the next sync doesn't bring it back
    await asUser(ctx, USER).delete(`/bank-accounts/${row.id}`).expect(204);
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ status: 'VERIFIED' })),
    ];
    await webhook().expect(200);
    expect(await rows()).toHaveLength(1);
    expect(logAlert).toHaveBeenCalledTimes(1);
  });

  it("leaves an account pending when the member's verified name can't be read, and uses it later", async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({ kyc_full_name: null });
    const logAlert = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined);
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ status: 'VERIFIED' })),
    ];
    answers['GET /v1/kyc'] = [new Error('CeyPass is down')];
    await webhook().expect(200);
    const [row] = await rows();
    // Not a mismatch: no rejection, no alert, no DM
    expect(row).toMatchObject({ status: 'PENDING_REVIEW', approving_at: null });
    expect(logAlert).not.toHaveBeenCalled();
    expect(ctx.notifyUser).not.toHaveBeenCalled();

    // The name can be read again: the next sync uses it
    answers['GET /v1/bank-account/list'] = [
      list(ceypassAccount({ status: 'VERIFIED' })),
    ];
    answers['GET /v1/bank-account/bac_1/payout-detail'] = [payoutDetail];
    answers['GET /v1/kyc'] = [kyc, kyc, kyc];
    await webhook().expect(200);
    const [verified] = await rows();
    expect(verified.status).toBe('VERIFIED');
  });

  it('refuses an account CeyPass has not verified', async () => {
    await link();
    answers['GET /v1/bank-account/list'] = [list(ceypassAccount())];
    await asUser(ctx, USER).post('/bank-accounts/ceypass/bac_1').expect(404);
    expect(await rows()).toHaveLength(0);
  });
});
