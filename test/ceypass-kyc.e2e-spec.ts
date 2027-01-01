import * as request from 'supertest';
import { createHash, createHmac } from 'crypto';
import {
  createTestApp,
  diditWebhook,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { CeyPayOriginatorService } from '../src/modules/ceypay/ceypay-originator.service';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

const CEYPASS = 'https://pass.example.test';
const KEY_ID = 'ak_live_0123456789abcdef';
const KEY_SECRET = 'sk_live_test-secret';
const WEBHOOK_SECRET = 'whsec_test_0123456789';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';

type Answer = { status?: number; body: Record<string, unknown> } | Error;

const verified = (over: Record<string, unknown> = {}) => ({
  body: {
    link_id: LINK,
    status: 'VERIFIED',
    verified_at: '2026-12-01T00:00:00.000Z',
    expires_at: null,
    workflows: ['id_liveness'],
    profile: {
      full_name: 'NIMAL PERERA',
      date_of_birth: '1990-01-15',
      nationality: 'Sri Lanka',
      nationality_code: 'LKA',
    },
    address: '12 Galle Road, Colombo 03',
    document: { type: 'Identity Card', number: '199012345678' },
    ...over,
  },
});

describe('KYC through CeyPass (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  /** CeyPass's next answers per "METHOD path" (query left out), and what it got */
  let answers: Record<string, Answer[]>;
  let calls: {
    method: string;
    path: string;
    raw: string;
    headers: Record<string, string>;
  }[];

  const auth = () => ({ Authorization: `Bearer ${ctx.tokenFor(USER)}` });
  const member = async () =>
    ctx.knex('user').where('id', USER).first<{
      kyc_status: string;
      kyc_full_name: string | null;
      kyc_verified_at: Date | null;
      kyc_rejection_reason: string | null;
    }>('kyc_status', 'kyc_full_name', 'kyc_verified_at', 'kyc_rejection_reason');
  const link = () =>
    ctx
      .knex('user')
      .where('id', USER)
      .update({ ceypass_link_id: LINK, kyc_status: 'NOT_STARTED' });
  /** The member's inbox kinds, oldest first */
  const notices = async () =>
    (
      await ctx
        .knex('notification')
        .where({ user_id: USER })
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .select<{ kind: string }[]>('kind')
    ).map((n) => n.kind);
  /** A webhook signed the way CeyPass signs it */
  const webhook = (body: Record<string, unknown>, secret = WEBHOOK_SECRET) => {
    const raw = JSON.stringify(body);
    const timestamp = String(Date.now());
    return http()
      .post('/ceypass/webhook')
      .set('Content-Type', 'application/json')
      .set('x-ceypass-timestamp', timestamp)
      .set(
        'x-ceypass-signature',
        createHmac('sha256', secret)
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
    delete process.env.APP_URL;
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = `${KEY_ID}.${KEY_SECRET}`;
    process.env.CEYPASS_WEBHOOK_SECRET = WEBHOOK_SECRET;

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
        headers: init?.headers as Record<string, string>,
      });
      const answer = answers[`${method} ${path.split('?')[0]}`]?.shift();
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

  it('tells the app that verification runs on CeyPass', async () => {
    const res = await http().get('/auth/ceypass').expect(200);
    expect(res.body.kyc).toBe(true);
  });

  it('asks a member without CeyPass to connect it first, and never calls Didit', async () => {
    // A web session: a Mini App one is stopped first by the CeyPass gate (403)
    await ctx
      .knex('user_session')
      .where({ user_id: USER })
      .update({ kind: 'web' });
    const res = await http().post('/user/kyc/initiate').set(auth()).expect(409);
    expect(res.body.code).toBe('ceypass_required');
    expect(ctx.didit.createVerificationSession).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('starts verification on CeyPass with a signed call and hands the app its link', async () => {
    await link();
    answers['GET /v1/kyc'] = [
      { body: { link_id: LINK, status: 'NOT_STARTED' } },
    ];
    answers['POST /v1/kyc/session'] = [
      {
        body: {
          result: 'created',
          kyc_status: 'PENDING',
          workflow: 'id_liveness',
          session: { id: 'kyc_1', url: 'https://verify.test/s' },
        },
      },
    ];
    const res = await http().post('/user/kyc/initiate').set(auth()).expect(201);
    expect(res.body).toEqual({
      session_id: 'kyc_1',
      url: 'https://verify.test/s',
    });
    // Nothing is copied here: CeyPass is read live
    expect((await member())?.kyc_status).toBe('NOT_STARTED');
    expect(ctx.didit.createVerificationSession).not.toHaveBeenCalled();

    // The GET is signed over its path and query, with no body
    const read = calls[0];
    expect(read.path).toBe(`/v1/kyc?link_id=${LINK}`);
    expect(read.raw).toBe('');
    const expected = createHmac(
      'sha256',
      createHash('sha256').update(KEY_SECRET).digest('hex'),
    )
      .update(`v2\n${read.headers['x-timestamp']}\nGET\n${read.path}\n`)
      .digest('hex');
    expect(read.headers['x-signature']).toBe(`v2=${expected}`);
    // No APP_URL: nowhere to send them back to, so no callback
    expect(JSON.parse(calls[1].raw)).toEqual({ link_id: LINK });
  });

  it('sends the member back to the app once they finish verifying', async () => {
    await link();
    process.env.APP_URL = 'https://app.example.test/';
    const session = {
      body: {
        result: 'resumed',
        kyc_status: 'PENDING',
        workflow: 'id_liveness',
        session: { id: 'kyc_1', url: 'https://verify.test/s' },
      },
    };
    const notStarted = { body: { link_id: LINK, status: 'NOT_STARTED' } };
    answers['GET /v1/kyc'] = [notStarted, notStarted, notStarted];
    answers['POST /v1/kyc/session'] = [session, session, session];
    const sent = () =>
      JSON.parse(calls.filter((c) => c.method === 'POST').at(-1)!.raw) as {
        callback_url?: string;
      };

    // Left out: the verification page
    await http().post('/user/kyc/initiate').set(auth()).send({}).expect(201);
    expect(sent()).toEqual({
      link_id: LINK,
      callback_url: 'https://app.example.test/verification?kyc=done',
    });

    // A same-app path, its own query kept
    await http()
      .post('/user/kyc/initiate')
      .set(auth())
      .send({ returnTo: '/dashboard?tab=wallet' })
      .expect(201);
    expect(sent().callback_url).toBe(
      'https://app.example.test/dashboard?tab=wallet&kyc=done',
    );

    // Another host is never a way out of the app: the verification page
    await http()
      .post('/user/kyc/initiate')
      .set(auth())
      .send({ returnTo: '//evil.test/x' })
      .expect(201);
    expect(sent().callback_url).toBe(
      'https://app.example.test/verification?kyc=done',
    );
  });

  it('refuses to start again once verified or in review', async () => {
    await link();
    answers['GET /v1/kyc'] = [
      verified(),
      { body: { link_id: LINK, status: 'IN_REVIEW' } },
    ];
    await http().post('/user/kyc/initiate').set(auth()).expect(400);
    await http().post('/user/kyc/initiate').set(auth()).expect(400);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('says so when CeyPass finds them verified already', async () => {
    await link();
    answers['GET /v1/kyc'] = [
      { body: { link_id: LINK, status: 'NOT_STARTED' } },
    ];
    answers['POST /v1/kyc/session'] = [
      { status: 409, body: { error: { code: 'already_verified' } } },
    ];
    const res = await http().post('/user/kyc/initiate').set(auth()).expect(400);
    expect(res.body.message).toBe('KYC already verified');
  });

  it('a member who has not allowed KYC on CeyPass is sent back to connect', async () => {
    await link();
    answers['GET /v1/kyc'] = [
      { status: 403, body: { error: 'insufficient_scope', message: 'No' } },
    ];
    const res = await http().post('/user/kyc/initiate').set(auth()).expect(409);
    expect(res.body.code).toBe('ceypass_consent_required');
    // CeyPass would start it all the same, and we would never see the result
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('says verification is paused, and alerts support once, when our KYC credit on CeyPass ran out', async () => {
    await link();
    const alert = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined);
    const outOfCredit = {
      status: 402,
      body: {
        error: { code: 'insufficient_credit', message: 'Not enough credit' },
      },
    };
    answers['GET /v1/kyc'] = [
      { body: { link_id: LINK, status: 'NOT_STARTED' } },
    ];
    answers['POST /v1/kyc/session'] = [outOfCredit, outOfCredit];
    for (let i = 0; i < 2; i++) {
      const res = await http()
        .post('/user/kyc/initiate')
        .set(auth())
        .expect(503);
      expect(res.body.code).toBe('kyc_paused');
    }
    const credit = alert.mock.calls.filter(
      (c) =>
        (c[2] as { title?: string } | undefined)?.title === 'Out of KYC credit',
    );
    expect(credit).toHaveLength(1);
    expect(credit[0][2]).toMatchObject({ level: 'config' });

    // Any other refusal is still "not available right now"
    answers['POST /v1/kyc/session'] = [
      { status: 500, body: { error: { code: 'server_error' } } },
    ];
    const other = await http()
      .post('/user/kyc/initiate')
      .set(auth())
      .expect(503);
    expect(other.body.code).toBe('ceypass_unavailable');
  });

  it('no longer counts a Didit approval: not in CeyPass means unverified', async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({
      kyc_status: 'APPROVED',
      kyc_provider: 'didit',
      kyc_session_id: 'sess-didit',
      kyc_full_name: 'TEST USER',
    });
    answers['GET /v1/kyc'] = [
      { body: { link_id: LINK, status: 'NOT_STARTED' } },
    ];
    const res = await http().get('/user/kyc/status').set(auth()).expect(200);
    expect(res.body.status).toBe('NOT_STARTED');
    // KycVerifiedGuard reads the same (cached) answer
    await http()
      .post('/buy/payhere-link')
      .set(auth())
      .send({ amount_lkr: 1000 })
      .expect(403);
    const me = await http().get('/user/me').set(auth()).expect(200);
    expect(me.body).toMatchObject({
      kyc_status: 'NOT_STARTED',
      kyc_full_name: null,
    });
  });

  it('never registers a member with CeyPay from Didit once CeyPass runs KYC', async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({
      kyc_status: 'APPROVED',
      kyc_provider: 'didit',
      kyc_session_id: 'sess-didit',
    });
    answers['GET /v1/kyc'] = [
      { body: { link_id: LINK, status: 'NOT_STARTED' } },
    ];
    const originator = ctx.app.get(CeyPayOriginatorService);
    await expect(originator.post(USER)).rejects.toThrow(
      'KYC on CeyPass is NOT_STARTED',
    );
    expect(ctx.didit.getDecision).not.toHaveBeenCalled();
    expect(ctx.ceyPay.upsertUser).not.toHaveBeenCalled();
  });

  it('reads the status live from CeyPass, copies nothing, and reuses it for 10 s', async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({ kyc_full_name: null });
    answers['GET /v1/kyc'] = [verified()];
    const res = await http().get('/user/kyc/status').set(auth()).expect(200);
    expect(res.body).toMatchObject({
      status: 'APPROVED',
      verified_at: '2026-12-01T00:00:00.000Z',
      session_id: null,
      url: null,
    });
    const me = await http().get('/user/me').set(auth()).expect(200);
    expect(me.body).toMatchObject({
      kyc_status: 'APPROVED',
      kyc_full_name: 'NIMAL PERERA',
    });
    // Nothing written here, and never the ID number
    const row = await member();
    expect(row).toMatchObject({
      kyc_status: 'NOT_STARTED',
      kyc_full_name: null,
    });
    expect(JSON.stringify(row)).not.toContain('199012345678');
    // KYC read once (/user/me also reads their name)
    expect(
      calls.filter((call) => call.path.startsWith('/v1/kyc')),
    ).toHaveLength(1);
  });

  it('says so when CeyPass is down, never falling back to the stored status', async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({ kyc_status: 'APPROVED' });
    answers['GET /v1/kyc'] = [
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
    ];
    const res = await http().get('/user/kyc/status').set(auth()).expect(503);
    expect(res.body.code).toBe('ceypass_unavailable');
    await http()
      .post('/buy/payhere-link')
      .set(auth())
      .send({ amount_lkr: 1000 })
      .expect(503);
    // The profile still loads (the app needs it), with no KYC fields
    const me = await http().get('/user/me').set(auth()).expect(200);
    expect(me.body.kyc_status).toBeNull();
  });

  it('follows kyc.updated: verified, then failed', async () => {
    await link();
    const failed = {
      body: { link_id: LINK, status: 'FAILED', verified_at: null },
    };
    answers['GET /v1/kyc'] = [verified(), failed, failed];
    const event = {
      id: 'evt_1',
      type: 'kyc.updated',
      link_id: LINK,
      created_at: new Date().toISOString(),
    };
    const status = async () =>
      (await http().get('/user/kyc/status').set(auth()).expect(200)).body as {
        status: string;
        rejection_reason: string | null;
      };
    expect((await status()).status).toBe('APPROVED');
    // Cached: the next read doesn't ask until the webhook says it changed
    expect((await status()).status).toBe('APPROVED');
    expect(calls).toHaveLength(1);

    await webhook(event).expect(200);
    const now = await status();
    expect(now.status).toBe('DECLINED');
    expect(now.rejection_reason).toContain('Verification failed');
    // Still nothing copied
    expect((await member())?.kyc_status).toBe('NOT_STARTED');
    // The member is told, once
    await webhook(event).expect(200);
    expect(await notices()).toEqual(['KYC_DECLINED']);
  });

  it('tells the member a fresh result once, and not an old approval', async () => {
    await link();
    const event = { id: 'evt_2', type: 'kyc.updated', link_id: LINK };
    const now = new Date().toISOString();
    answers['GET /v1/kyc'] = [
      { body: { link_id: LINK, status: 'IN_REVIEW', verified_at: null } },
      verified({ verified_at: now }),
      verified({ verified_at: now }),
    ];
    await webhook(event).expect(200);
    await webhook(event).expect(200);
    await webhook(event).expect(200);
    expect(await notices()).toEqual(['KYC_IN_REVIEW', 'KYC_APPROVED']);

    // Verified weeks ago: an event about something else tells them nothing
    await ctx.knex('notification').delete();
    answers['GET /v1/kyc'] = [verified()];
    await webhook(event).expect(200);
    expect(await notices()).toEqual([]);
  });

  it('answers 503 so CeyPass retries when the KYC read after kyc.updated fails', async () => {
    await link();
    answers['GET /v1/kyc'] = [{ status: 500, body: { error: 'down' } }];
    await webhook({ id: 'evt_3', type: 'kyc.updated', link_id: LINK }).expect(
      503,
    );
  });

  it('refuses a webhook it cannot verify, and ignores what it does not handle', async () => {
    await link();
    const event = { id: 'evt_1', type: 'kyc.updated', link_id: LINK };
    await webhook(event, 'whsec_someone_else').expect(401);
    await http()
      .post('/ceypass/webhook')
      .set('Content-Type', 'application/json')
      .send(event)
      .expect(401);

    await webhook({ ...event, type: 'user.updated' }).expect(200);
    await webhook({ ...event, link_id: 'lnk_unknown_member' }).expect(200);
    expect(calls).toHaveLength(0);

    // kyc.updated reads it again, once
    answers['GET /v1/kyc'] = [verified()];
    await webhook(event).expect(200);
    expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'GET /v1/kyc',
    ]);
  });

  it('ignores a late Didit result once CeyPass runs their KYC', async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({
      kyc_session_id: 'sess-old',
      kyc_status: 'IN_PROGRESS',
      kyc_provider: 'ceypass',
    });
    const { raw, headers } = diditWebhook({
      session_id: 'sess-old',
      status: 'Declined',
      webhook_type: 'status.updated',
    });
    await http().post('/didit/webhook').set(headers).send(raw).expect(201);
    expect((await member())?.kyc_status).toBe('IN_PROGRESS');
  });
});
