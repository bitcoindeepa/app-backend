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
    ]) {
      env[key] = process.env[key];
    }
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
    expect((await member())?.kyc_status).toBe('IN_PROGRESS');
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
    expect(JSON.parse(calls[1].raw)).toEqual({ link_id: LINK });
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

  it('a member who has not allowed KYC on CeyPass is sent back to connect', async () => {
    await link();
    answers['GET /v1/kyc'] = [
      { status: 403, body: { error: 'insufficient_scope', message: 'No' } },
    ];
    answers['POST /v1/kyc/session'] = [
      { status: 403, body: { error: 'insufficient_scope', message: 'No' } },
    ];
    const res = await http().post('/user/kyc/initiate').set(auth()).expect(409);
    expect(res.body.code).toBe('ceypass_consent_required');
  });

  it('keeps an approval Didit gave until the member verifies on CeyPass', async () => {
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
    expect(res.body.status).toBe('APPROVED');
    expect(await member()).toMatchObject({
      kyc_status: 'APPROVED',
      kyc_full_name: 'TEST USER',
    });
  });

  it("registers a Didit-approved member with CeyPay from Didit's decision", async () => {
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
    await originator.post(USER);
    expect(ctx.didit.getDecision).toHaveBeenCalledWith('sess-didit');
    expect(ctx.ceyPay.upsertUser).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ cddReference: 'sess-didit' }),
    );
  });

  it('reads the status from CeyPass, keeps the ID name, and asks at most every 10 s', async () => {
    await link();
    answers['GET /v1/kyc'] = [verified()];
    const res = await http().get('/user/kyc/status').set(auth()).expect(200);
    expect(res.body).toMatchObject({
      status: 'APPROVED',
      session_id: null,
      url: null,
    });
    const row = await member();
    expect(row?.kyc_full_name).toBe('NIMAL PERERA');
    expect(row?.kyc_verified_at?.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    // The ID number is never stored
    expect(JSON.stringify(row)).not.toContain('199012345678');

    await http().get('/user/kyc/status').set(auth()).expect(200);
    expect(calls).toHaveLength(1);
  });

  it('keeps the last status when CeyPass is down', async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({ kyc_status: 'APPROVED' });
    answers['GET /v1/kyc'] = [new TypeError('fetch failed')];
    const res = await http().get('/user/kyc/status').set(auth()).expect(200);
    expect(res.body.status).toBe('APPROVED');
  });

  it('follows kyc.updated: verified, then failed', async () => {
    await link();
    answers['GET /v1/kyc'] = [
      verified(),
      { body: { link_id: LINK, status: 'FAILED', verified_at: null } },
    ];
    const event = {
      id: 'evt_1',
      type: 'kyc.updated',
      link_id: LINK,
      created_at: new Date().toISOString(),
    };
    await webhook(event).expect(200);
    expect((await member())?.kyc_status).toBe('APPROVED');

    await webhook({ ...event, id: 'evt_2' }).expect(200);
    const row = await member();
    expect(row?.kyc_status).toBe('DECLINED');
    expect(row?.kyc_full_name).toBeNull();
    expect(row?.kyc_rejection_reason).toContain('Verification failed');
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

    // CeyPass down: 503 so it sends the event again
    answers['GET /v1/kyc'] = [new TypeError('fetch failed')];
    await webhook(event).expect(503);
  });

  it('keeps Didit in charge until CeyPass has a status: a review goes on, an expiry applies', async () => {
    await link();
    await ctx.knex('user').where('id', USER).update({
      kyc_status: 'IN_REVIEW',
      kyc_provider: 'didit',
      kyc_session_id: 'sess-didit',
    });
    // CeyPass knows nothing yet: the Didit review stays
    answers['GET /v1/kyc'] = [
      { body: { link_id: LINK, status: 'NOT_STARTED' } },
    ];
    await http().get('/user/kyc/status').set(auth()).expect(200);
    expect((await member())?.kyc_status).toBe('IN_REVIEW');

    // Didit's reviewer approves: applied
    const approved = diditWebhook({
      session_id: 'sess-didit',
      status: 'Approved',
      webhook_type: 'status.updated',
    });
    await http()
      .post('/didit/webhook')
      .set(approved.headers)
      .send(approved.raw)
      .expect(201);
    expect((await member())?.kyc_status).toBe('APPROVED');

    // Later the ID expires on Didit: applied too, not kept approved
    const expired = diditWebhook({
      session_id: 'sess-didit',
      status: 'Kyc Expired',
      webhook_type: 'status.updated',
    });
    await http()
      .post('/didit/webhook')
      .set(expired.headers)
      .send(expired.raw)
      .expect(201);
    expect((await member())?.kyc_status).not.toBe('APPROVED');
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
