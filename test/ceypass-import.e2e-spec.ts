import { randomUUID } from 'crypto';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { CeyPassImportService } from '../src/modules/ceypass/ceypass-import.service';
import { CeyPassApiService } from '../src/modules/ceypass/ceypass-api.service';
import { CeyPassKycService } from '../src/modules/ceypass/ceypass-kyc.service';
import { UserService } from '../src/modules/user/user.service';
import { asUser } from './support/bank-account-helpers';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';
import { DiditShareError } from '../src/modules/didit/didit.service';
import { run as pushScript } from '../src/scripts/ceypass-push-imports';

const CEYPASS = 'https://pass.example.test';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';
const OTHER_LINK = 'lnk_ZyXwVuTsRqPoNmLk';
const DIDIT_APP = '6f1c9b1e-6a62-4a55-9d1e-3f1d2a6b7c80';
const STATEMENT = Buffer.from('%PDF-1.4 statement');

type Answer = { status?: number; body: Record<string, unknown> } | Error;

/** GET /v1/kyc: CeyPass's KYC for the member */
const ceypassKyc = (status: string) => ({
  body: {
    link_id: LINK,
    status,
    verified_at: status === 'VERIFIED' ? '2026-12-01T00:00:00.000Z' : null,
    expires_at: null,
    workflows: ['id_liveness'],
    profile:
      status === 'VERIFIED'
        ? {
            full_name: 'TEST USER',
            date_of_birth: '1990-01-15',
            nationality: 'Sri Lanka',
            nationality_code: 'LKA',
          }
        : null,
    address: null,
    document: null,
  },
});

describe('CeyPass import push: bank accounts, picker, backfill (e2e)', () => {
  let ctx: TestContext;
  const env: Record<string, string | undefined> = {};
  /** CeyPass's next answers per "METHOD /path", and what it was sent */
  let answers: Record<string, Answer[]>;
  let calls: { method: string; path: string; body: Record<string, unknown> }[];
  const sent = (path: string) => calls.filter((c) => c.path === path);

  const push = (memberId = USER) =>
    ctx.app.get(CeyPassImportService).push(memberId);
  const bankRow = (id: string) =>
    ctx.knex('user_bank_account').where({ id }).first();
  const member = (id: string) => ctx.knex('user').where({ id }).first();
  /** Another linked member without KYC (one current account per member) */
  const linkedMember = async () => {
    const id = randomUUID();
    await ctx.knex('user').insert({
      id,
      account_id: id,
      ceypass_link_id: `lnk_${id.replace(/-/g, '').slice(0, 16)}`,
      first_name: 'Linked',
      kyc_status: 'NOT_STARTED',
    });
    return id;
  };
  const addVerifiedAccount = async (
    userId = USER,
    over: Record<string, unknown> = {},
  ) => {
    const [row] = await ctx
      .knex('user_bank_account')
      .insert({
        user_id: userId,
        bank_code: 7010,
        bank_name: 'Bank of Ceylon',
        account_number: '1234567890',
        account_name: 'TEST USER',
        status: 'VERIFIED',
        statement_key: `statements/${userId}/s.pdf`,
        reviewed_by: 'admin',
        reviewed_at: new Date('2026-11-01T10:00:00Z'),
        is_active: true,
        ...over,
      })
      .returning('id');
    return (row as { id: string }).id;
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
      'CEYPASS_DIDIT_APP_ID',
      'CEYPASS_WEBHOOK_SECRET',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY =
      'ak_live_0123456789abcdef.sk_live_test-secret';
    process.env.CEYPASS_DIDIT_APP_ID = DIDIT_APP;
    process.env.CEYPASS_WEBHOOK_SECRET = 'whsec_test_0123456789';
    await ctx.knex('user').where('id', USER).update({ ceypass_link_id: LINK });
    // KYC reads are cached per link across tests
    await ctx.app.get(CeyPassKycService).forget(LINK);
    ctx.storage.getObject.mockResolvedValue({
      body: STATEMENT,
      contentType: 'application/pdf',
    });
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined);

    answers = {
      'POST /v1/import/kyc': [{ body: { kyc: 'attached' } }],
    };
    calls = [];
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      const path = url.slice(CEYPASS.length).split('?')[0];
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        path,
        body:
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {},
      });
      const answer = answers[`${method} ${path}`]?.shift();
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

  it('pushes KYC, then each account we verified with its statement, and keeps CeyPass’s id', async () => {
    const id = await addVerifiedAccount();
    answers['POST /v1/import/bank-account'] = [
      { body: { status: 'attached', bank_account_id: 'bac_9' } },
    ];
    await push();

    expect(sent('/v1/import/kyc')[0].body).toEqual({
      link_id: LINK,
      share_token: 'didit.share.token',
    });
    expect(sent('/v1/import/bank-account')[0].body).toEqual({
      link_id: LINK,
      external_id: id,
      bank_code: 7010,
      account_number: '1234567890',
      account_name: 'TEST USER',
      verified_at: '2026-11-01T10:00:00.000Z',
      statement: {
        content_type: 'application/pdf',
        data_base64: STATEMENT.toString('base64'),
      },
    });
    const row = await bankRow(id);
    expect(row.ceypass_import).toBe('attached');
    expect(row.ceypass_bank_account_id).toBe('bac_9');
    expect(row.status).toBe('VERIFIED');
    expect((await member(USER)).ceypass_kyc_import).toBe('attached');

    // Everything final: nothing is sent again
    await push();
    expect(sent('/v1/import/kyc')).toHaveLength(1);
    expect(sent('/v1/import/bank-account')).toHaveLength(1);
  });

  it('another CeyPass account gets them too once support took the old one off', async () => {
    const id = await addVerifiedAccount();
    answers['POST /v1/import/bank-account'] = [
      { body: { status: 'attached', bank_account_id: 'bac_old' } },
      { body: { status: 'attached', bank_account_id: 'bac_new' } },
    ];
    answers['POST /v1/import/kyc'].push({ body: { kyc: 'attached' } });
    await push();
    const users = ctx.app.get(UserService);
    expect(await users.disconnectCeyPass(USER)).toMatchObject({
      sessionsEnded: expect.any(Number) as number,
    });
    // Nothing goes to the one taken off
    await push();
    expect(sent('/v1/import/kyc')).toHaveLength(1);
    expect(await bankRow(id)).toMatchObject({
      ceypass_import: null,
      ceypass_bank_account_id: null,
      status: 'VERIFIED',
      is_active: true,
    });

    expect(await users.connectCeyPass(USER, OTHER_LINK)).toBe('connected');
    await push();
    expect(sent('/v1/import/kyc')[1].body.link_id).toBe(OTHER_LINK);
    expect(sent('/v1/import/bank-account')[1].body).toMatchObject({
      link_id: OTHER_LINK,
      external_id: id,
    });
    expect((await bankRow(id)).ceypass_bank_account_id).toBe('bac_new');
  });

  it('a link taken off while a push runs: nothing more is sent or recorded', async () => {
    const id = await addVerifiedAccount();
    const users = ctx.app.get(UserService);
    // During the Didit call: the KYC isn't handed over
    ctx.didit.createShareToken.mockImplementationOnce(async () => {
      await users.disconnectCeyPass(USER);
      return 'didit.share.token';
    });
    await push();
    expect(calls).toEqual([]);

    // After the KYC, while the statement is read: the account isn’t sent
    await ctx.knex('user').where('id', USER).update({ ceypass_link_id: LINK });
    ctx.storage.getObject.mockImplementationOnce(async () => {
      await users.disconnectCeyPass(USER);
      return { body: STATEMENT, contentType: 'application/pdf' };
    });
    await push();
    expect(sent('/v1/import/bank-account')).toEqual([]);
    expect(await bankRow(id)).toMatchObject({
      ceypass_import: null,
      ceypass_bank_account_id: null,
    });
    expect((await member(USER)).ceypass_kyc_import).toBeNull();
  });

  it('skips what it can’t send: no review date, statement gone, too large', async () => {
    const undated = await addVerifiedAccount(USER, { reviewed_at: null });
    await push();
    expect((await bankRow(undated)).ceypass_import).toBe(
      'skipped:no_review_date',
    );

    const second = await linkedMember();
    const gone = await addVerifiedAccount(second);
    ctx.storage.getObject.mockResolvedValueOnce(null);
    await push(second);
    expect((await bankRow(gone)).ceypass_import).toBe(
      'skipped:statement_missing',
    );

    const third = await linkedMember();
    const large = await addVerifiedAccount(third);
    ctx.storage.getObject.mockResolvedValueOnce({ tooLarge: true });
    await push(third);
    expect((await bankRow(large)).ceypass_import).toBe(
      'skipped:statement_too_large',
    );
    expect(sent('/v1/import/bank-account')).toHaveLength(0);
  });

  it('leaves out accounts CeyPass reviewed, unverified or removed ones', async () => {
    await addVerifiedAccount(USER, {
      account_number: '7890',
      statement_key: null,
      ceypass_bank_account_id: 'bac_cp',
      reviewed_by: 'ceypass',
    });
    await addVerifiedAccount(USER, {
      account_number: '5555555555',
      is_active: false,
    });
    const pending = await linkedMember();
    await addVerifiedAccount(pending, { status: 'PENDING_REVIEW' });
    await push();
    await push(pending);
    expect(sent('/v1/import/bank-account')).toHaveLength(0);
  });

  it('records final answers (duplicate, limit, name_mismatch, 4xx) and retries the rest', async () => {
    const members = [
      USER,
      ...(await Promise.all([1, 2, 3, 4].map(() => linkedMember()))),
    ];
    const [dup, limit, mismatch, refused, down] = await Promise.all(
      members.map((m) => addVerifiedAccount(m)),
    );
    answers['POST /v1/import/bank-account'] = [
      { body: { status: 'duplicate', bank_account_id: 'bac_dup' } },
      { body: { status: 'limit', bank_account_id: null } },
      { body: { status: 'name_mismatch', bank_account_id: null } },
      {
        status: 400,
        body: { error: { code: 'invalid_statement', message: 'unreadable' } },
      },
      {
        status: 503,
        body: { error: { code: 'unavailable', message: 'later' } },
      },
    ];
    for (const m of members) await push(m);

    expect((await bankRow(dup)).ceypass_import).toBe('duplicate');
    expect((await bankRow(dup)).ceypass_bank_account_id).toBe('bac_dup');
    expect((await bankRow(limit)).ceypass_import).toBe('limit');
    expect((await bankRow(limit)).ceypass_bank_account_id).toBeNull();
    expect((await bankRow(mismatch)).ceypass_import).toBe('name_mismatch');
    expect((await bankRow(refused)).ceypass_import).toBe(
      'refused:invalid_statement',
    );
    expect((await bankRow(down)).ceypass_import).toBeNull();

    // Only the one not answered goes again
    answers['POST /v1/import/bank-account'] = [
      { body: { status: 'attached', bank_account_id: 'bac_5' } },
    ];
    for (const m of members) await push(m);
    expect(sent('/v1/import/bank-account')).toHaveLength(6);
    expect(sent('/v1/import/bank-account')[5].body.external_id).toBe(down);
    expect((await bankRow(down)).ceypass_import).toBe('attached');
  });

  it('holds the bank accounts until the KYC push is final', async () => {
    const id = await addVerifiedAccount();
    answers['POST /v1/import/kyc'] = [
      {
        status: 503,
        body: { error: { code: 'didit_unavailable', message: 'later' } },
      },
    ];
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBeNull();
    expect(sent('/v1/import/bank-account')).toHaveLength(0);
    expect((await bankRow(id)).ceypass_import).toBeNull();

    // Didit refusing to share is final, but CeyPass has no verified identity
    // to check the holder against: the banks wait, unrecorded
    ctx.didit.createShareToken.mockRejectedValueOnce(
      new DiditShareError(400, 'session not finished'),
    );
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBe('didit_refused:400');
    expect(sent('/v1/import/bank-account')).toHaveLength(0);
    expect((await bankRow(id)).ceypass_import).toBeNull();
  });

  it('after a KYC conflict the banks wait, and go once CeyPass shows the member verified', async () => {
    const id = await addVerifiedAccount();
    answers['POST /v1/import/kyc'] = [{ body: { kyc: 'conflict' } }];
    answers['GET /v1/kyc'] = [ceypassKyc('NOT_STARTED')];
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBe('conflict');
    expect((await bankRow(id)).ceypass_import).toBeNull();

    // Still not verified there: a later push only reads their KYC again
    await ctx.app.get(CeyPassKycService).forget(LINK);
    answers['GET /v1/kyc'] = [ceypassKyc('IN_PROGRESS')];
    await push();
    expect(sent('/v1/import/kyc')).toHaveLength(1);
    expect(sent('/v1/import/bank-account')).toHaveLength(0);

    // They verified on CeyPass themselves (read live, not our kyc_* columns)
    await ctx.app.get(CeyPassKycService).forget(LINK);
    answers['GET /v1/kyc'] = [ceypassKyc('VERIFIED')];
    answers['POST /v1/import/bank-account'] = [
      { body: { status: 'attached', bank_account_id: 'bac_1' } },
    ];
    await push();
    expect(sent('/v1/import/kyc')).toHaveLength(1);
    expect((await bankRow(id)).ceypass_import).toBe('attached');
  });

  it('an attached KYC shows at once: the cached CeyPass read is dropped', async () => {
    // Read (and cached) before the push: not verified there yet
    answers['GET /v1/kyc'] = [ceypassKyc('NOT_STARTED')];
    const before = await ctx.app
      .get(CeyPassKycService)
      .kycFor({ id: USER, ceypass_link_id: LINK });
    expect(before.status).not.toBe('APPROVED');

    await push();
    expect((await member(USER)).ceypass_kyc_import).toBe('attached');
    answers['GET /v1/kyc'] = [ceypassKyc('VERIFIED')];
    const after = await ctx.app
      .get(CeyPassKycService)
      .kycFor({ id: USER, ceypass_link_id: LINK });
    expect(after.status).toBe('APPROVED');
  });

  it('in_progress is retried; in_review, declined and expired are final and hold the banks', async () => {
    const alert = ctx.app.get(TelegramLoggerService).logAlert as jest.Mock;
    const id = await addVerifiedAccount();
    answers['POST /v1/import/kyc'] = [
      { body: { kyc: 'in_progress' } },
      { body: { kyc: 'in_review' } },
    ];
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBeNull();
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBe('in_review');
    expect((await bankRow(id)).ceypass_import).toBeNull();
    expect(alert).not.toHaveBeenCalled();

    for (const kyc of ['declined', 'expired']) {
      await ctx
        .knex('user')
        .where('id', USER)
        .update({ ceypass_kyc_import: null });
      answers['POST /v1/import/kyc'] = [{ body: { kyc } }];
      await push();
      expect((await member(USER)).ceypass_kyc_import).toBe(kyc);
      expect(alert).toHaveBeenCalledWith(
        'CeyPass',
        expect.stringContaining(`CeyPass didn't attach member ${USER}`),
        expect.objectContaining({ level: 'stopped' }),
      );
    }
    expect(sent('/v1/import/bank-account')).toHaveLength(0);
  });

  it('a verification with no date is refused for good (verification_date_missing)', async () => {
    answers['POST /v1/import/kyc'] = [
      {
        status: 422,
        body: {
          error: { code: 'verification_date_missing', message: 'no date' },
        },
      },
    ];
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBe(
      'refused:verification_date_missing',
    );
  });

  it('retries hourly what can change: email not confirmed, CeyPass setup (alerted as config)', async () => {
    const alert = ctx.app.get(TelegramLoggerService).logAlert as jest.Mock;
    answers['POST /v1/import/kyc'] = [
      {
        status: 403,
        body: { error: { code: 'email_not_confirmed', message: 'confirm' } },
      },
      {
        status: 400,
        body: { error: { code: 'workflow_required', message: 'setup' } },
      },
    ];
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBeNull();
    expect(alert).not.toHaveBeenCalled();

    await push();
    expect((await member(USER)).ceypass_kyc_import).toBeNull();
    expect(alert).toHaveBeenCalledWith(
      'CeyPass',
      expect.stringContaining('workflow_required'),
      expect.objectContaining({ level: 'config' }),
    );
  });

  it('a dead or held link records nothing, sends nothing, and pushes once it works again', async () => {
    const id = await addVerifiedAccount();
    for (const state of ['needs_reconnect', 'on_hold']) {
      await ctx.knex('user').where('id', USER).update({ ceypass_state: state });
      await push();
    }
    expect(calls).toHaveLength(0);
    expect((await member(USER)).ceypass_kyc_import).toBeNull();

    // Reconnected (same CeyPass account, same link): it all goes now
    await ctx.knex('user').where('id', USER).update({ ceypass_state: null });
    answers['POST /v1/import/bank-account'] = [
      { body: { status: 'attached', bank_account_id: 'bac_1' } },
    ];
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBe('attached');
    expect((await bankRow(id)).ceypass_import).toBe('attached');
  });

  it('a link CeyPass calls gone or suspended mid-push is never recorded, and its status is checked', async () => {
    const statusChecks = () => sent('/v1/user/status').length;
    answers['POST /v1/import/kyc'] = [
      {
        status: 404,
        body: { error: { code: 'link_not_found', message: 'gone' } },
      },
      {
        status: 403,
        body: { error: { code: 'user_suspended', message: 'held' } },
      },
    ];
    answers['GET /v1/user/status'] = [
      { body: { link_id: LINK, active: true, reason: null } },
      { body: { link_id: LINK, active: true, reason: null } },
    ];
    await push();
    await push();
    expect((await member(USER)).ceypass_kyc_import).toBeNull();
    expect(statusChecks()).toBe(2);
  });

  it('no bank account to push: CeyPass’s KYC is not read', async () => {
    await ctx.knex('user').where('id', USER).update({
      ceypass_kyc_import: 'conflict',
    });
    await push();
    expect(calls).toHaveLength(0);
  });

  it('CeyPass not ready (permission off, no import endpoints) records nothing, alerts config, and pushes once it is', async () => {
    const alert = ctx.app.get(TelegramLoggerService).logAlert as jest.Mock;
    const member2 = await linkedMember();
    const bank = await addVerifiedAccount(member2);
    answers['POST /v1/import/kyc'] = [
      {
        status: 403,
        body: { error: { code: 'import_not_allowed', message: 'off' } },
      },
      // A CeyPass without the endpoint: Next's 404 page, no code
      { status: 404, body: {} },
    ];
    answers['POST /v1/import/bank-account'] = [
      {
        status: 403,
        body: { error: { code: 'import_not_allowed', message: 'off' } },
      },
      { status: 404, body: {} },
    ];
    await push();
    await push(member2);
    await push();
    await push(member2);
    expect((await member(USER)).ceypass_kyc_import).toBeNull();
    expect((await bankRow(bank)).ceypass_import).toBeNull();
    expect(alert).toHaveBeenCalledWith(
      'CeyPass',
      expect.stringContaining('import_not_allowed'),
      expect.objectContaining({ level: 'config' }),
    );
    expect(alert).toHaveBeenCalledWith(
      'CeyPass',
      expect.stringContaining('404'),
      expect.objectContaining({ level: 'config' }),
    );
    // A 404 CeyPass explains (link_not_found) is not a missing endpoint
    expect(alert).not.toHaveBeenCalledWith(
      'CeyPass',
      expect.stringContaining('link_not_found'),
      expect.anything(),
    );

    // CeyPass ready: both go
    answers['POST /v1/import/kyc'] = [{ body: { kyc: 'attached' } }];
    answers['POST /v1/import/bank-account'] = [
      { body: { status: 'attached', bank_account_id: 'bac_2' } },
    ];
    await push();
    await push(member2);
    expect((await member(USER)).ceypass_kyc_import).toBe('attached');
    expect((await bankRow(bank)).ceypass_import).toBe('attached');
  });

  it('a bank body CeyPass finds too large (413) is final', async () => {
    const id = await addVerifiedAccount();
    answers['POST /v1/import/bank-account'] = [
      {
        status: 413,
        body: { error: { code: 'body_too_large', message: 'too big' } },
      },
    ];
    await push();
    expect((await bankRow(id)).ceypass_import).toBe('refused:body_too_large');
  });

  describe('payout picker with pushed accounts', () => {
    const listed = (over: Record<string, unknown> = {}) => ({
      body: {
        bank_accounts: [
          {
            id: 'bac_9',
            bank_code: 7010,
            bank_name: 'Bank of Ceylon',
            account_number_masked: '••••7890',
            holder_name: 'TEST USER',
            status: 'VERIFIED',
            is_default: true,
            submitted_by_this_product: false,
            rejection_reason: null,
            ...over,
          },
        ],
      },
    });

    it('a pushed account is the payout account, with its CeyPay registration kept', async () => {
      const id = await addVerifiedAccount(USER, {
        ceypay_user_bank_id: '0b7a1c2e-0000-4000-8000-0000000000c1',
      });
      answers['POST /v1/import/bank-account'] = [
        { body: { status: 'attached', bank_account_id: 'bac_9' } },
      ];
      await push();

      answers['GET /v1/kyc'] = [ceypassKyc('VERIFIED')];
      answers['GET /v1/bank-account/list'] = [listed()];
      const res = await asUser(ctx, USER).get('/bank-accounts').expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toMatchObject({ ceypassId: 'bac_9', chosen: true });

      // The same row: not registered with CeyPay again, no new copy
      expect(calls.filter((c) => c.path.includes('/payout-detail'))).toEqual(
        [],
      );
      const rows = await ctx
        .knex('user_bank_account')
        .where({ user_id: USER, is_active: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id,
        status: 'VERIFIED',
        ceypass_bank_account_id: 'bac_9',
        ceypay_user_bank_id: '0b7a1c2e-0000-4000-8000-0000000000c1',
        ceypass_import: 'attached',
      });
    });
  });

  describe('backfill script (bun run ceypass:push-imports)', () => {
    const script = (execute: boolean) => {
      const lines: string[] = [];
      return pushScript(ctx.knex, {
        execute,
        log: (line) => lines.push(line),
        ceypass: ctx.app.get(CeyPassApiService),
        didit: ctx.didit,
        storage: ctx.storage,
        delayMs: 0,
      }).then((summary) => ({ summary, lines }));
    };

    beforeEach(async () => {
      // OTHER_USER: linked, no KYC, one account we verified
      await ctx
        .knex('user')
        .where('id', OTHER_USER)
        .update({ ceypass_link_id: OTHER_LINK });
      await addVerifiedAccount(OTHER_USER);
    });

    it('dry run lists who would be pushed and sends nothing', async () => {
      const { summary, lines } = await script(false);
      expect(summary.members).toBe(2);
      expect(lines).toEqual(
        expect.arrayContaining([
          `  ${USER}: KYC + 0 bank account(s)`,
          `  ${OTHER_USER}: 1 bank account(s)`,
        ]),
      );
      expect(calls).toHaveLength(0);
      expect((await member(USER)).ceypass_kyc_import).toBeNull();
    });

    it('--execute pushes each member once and sums it up; a second run finds no one', async () => {
      answers['POST /v1/import/bank-account'] = [
        { body: { status: 'attached', bank_account_id: 'bac_o' } },
      ];
      const { summary, lines } = await script(true);
      expect(summary).toMatchObject({
        members: 2,
        pushed: 2,
        retryLater: 0,
        failed: 0,
        answers: { 'kyc:attached': 1, 'bank:attached': 1 },
      });
      expect(lines.at(-1)).toContain('Done: 2 member(s) pushed');
      expect(sent('/v1/import/bank-account')[0].body.link_id).toBe(OTHER_LINK);

      const again = await script(true);
      expect(again.summary.members).toBe(0);
      expect(calls).toHaveLength(2);
    });

    it('leaves out retired, unlinked and dead-link members', async () => {
      await ctx
        .knex('user')
        .where('id', OTHER_USER)
        .update({ retired_at: new Date(), retired_into: USER });
      await ctx
        .knex('user')
        .where('id', USER)
        .update({ ceypass_state: 'needs_reconnect' });
      expect((await script(false)).summary.members).toBe(0);
      await ctx
        .knex('user')
        .where('id', USER)
        .update({ ceypass_link_id: null, ceypass_state: null });
      const { summary } = await script(false);
      expect(summary.members).toBe(0);
    });
  });
});
