import * as request from 'supertest';
import { createHmac } from 'crypto';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { signedInitData } from './support/init-data';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';
import { UserService } from '../src/modules/user/user.service';

const CEYPASS = 'https://pass.example.test';
const KEY_ID = 'ak_live_0123456789abcdef';
const KEY_SECRET = 'sk_live_test-secret';
const WEBHOOK_SECRET = 'whsec_test_0123456789';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';
const NEW_LINK = 'lnk_ZyXwVuTsRqPoNmLk';
const SCOPES = [
  'openid',
  'profile',
  'contact',
  'kyc.status',
  'kyc.profile',
  'kyc.address',
  'kyc.document',
  'bank.read',
  'bank.payout',
];

type Answer = { status?: number; body: Record<string, unknown> } | Error;

/** CeyPass's answer to GET /v1/user/status */
const status = (reason: 'suspended' | 'deleted' | 'revoked' | null) => ({
  body: { link_id: LINK, active: reason === null, reason },
});
/** CeyPass's error shape */
const failure = (httpStatus: number, code: string) => ({
  status: httpStatus,
  body: { error: { code, message: code } },
});

describe('CeyPass account events: revoked, deleted, suspended, restored (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  /** CeyPass's next answers per "METHOD path" (query left out) */
  let answers: Record<string, Answer[]>;
  let calls: string[];

  const bearer = (id = USER) => ({
    Authorization: `Bearer ${ctx.tokenFor(id)}`,
  });
  const member = async (id = USER) =>
    ctx.knex('user').where('id', id).first<{
      ceypass_link_id: string | null;
      ceypass_state: string | null;
    }>('ceypass_link_id', 'ceypass_state');
  const setMember = (fields: Record<string, unknown>, id = USER) =>
    ctx.knex('user').where('id', id).update(fields);
  const answer = (key: string, ...next: Answer[]) => {
    (answers[key] ??= []).push(...next);
  };
  /** A webhook signed the way CeyPass signs it */
  const webhook = (type: string, linkId = LINK) => {
    const raw = JSON.stringify({
      id: `evt_${type}`,
      type,
      link_id: linkId,
      created_at: new Date().toISOString(),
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
  const launch = async () =>
    (
      await http()
        .post('/auth/telegram/miniapp')
        .send({ initData: signedInitData() })
        .expect(200)
    ).body as { token: string; ceypass: Record<string, unknown> };
  /** A route only a member in good standing may use (no CeyPass call) */
  const blocked = (headers = bearer()) =>
    http().post('/user/telegram-question').set(headers).send({ answer: 'no' });

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    await resetData(ctx);
    ctx.p2pBot.isConfigured.mockReturnValue(true);
    ctx.p2pBot.request.mockResolvedValue({
      status: 201,
      body: { telegram_id: Number(USER), created: true, can_message: false },
    });
    for (const key of [
      'CEYPASS_URL',
      'CEYPASS_CLIENT_ID',
      'CEYPASS_API_KEY',
      'CEYPASS_WEBHOOK_SECRET',
      'CEYPASS_SCOPE',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = `${KEY_ID}.${KEY_SECRET}`;
    process.env.CEYPASS_WEBHOOK_SECRET = WEBHOOK_SECRET;
    delete process.env.CEYPASS_SCOPE;
    await setMember({ ceypass_link_id: LINK });

    answers = {};
    calls = [];
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      const path = url.slice(CEYPASS.length);
      const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
      calls.push(key);
      const next = answers[key]?.shift();
      if (!next) throw new Error(`No CeyPass answer for ${key}`);
      if (next instanceof Error) throw next;
      return new Response(JSON.stringify(next.body), {
        status: next.status ?? 200,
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

  describe.each([
    ['consent.revoked', 'revoked'],
    ['user.deleted', 'deleted'],
  ] as const)('%s', (type, reason) => {
    it('makes the member connect again: gated, "Connect CeyPass again", and a reconnect clears it', async () => {
      answer('GET /v1/user/status', status(reason));
      await webhook(type).expect(200);
      expect(await member()).toEqual({
        ceypass_link_id: LINK,
        ceypass_state: 'needs_reconnect',
      });
      expect(calls).toEqual(['GET /v1/user/status']);

      // Treated as not connected: the gate's few routes only
      const res = await blocked().expect(403);
      expect(res.body.code).toBe('ceypass_required');
      await http().get('/transaction/list').set(bearer()).expect(200);
      const me = await http().get('/user/me').set(bearer()).expect(200);
      expect(me.body.ceypass_state).toBe('needs_reconnect');
      // KYC is not read with the dead link
      expect(me.body.kyc_status).toBe('NOT_STARTED');
      expect(calls).toEqual(['GET /v1/user/status']);

      // The launch says so, and asks CeyPass about this Telegram account
      answer('POST /v1/auth/telegram', {
        body: { status: 'consent_required', consent_token: 'ct' },
      });
      expect((await launch()).ceypass).toEqual({
        status: 'connect_required',
        reconnect: true,
      });

      const signedIn = (linkId: string) => ({
        body: {
          status: 'signed_in',
          link_id: linkId,
          scopes: SCOPES,
          consent_token: 'ct',
        },
      });
      if (reason === 'revoked') {
        // They stopped sharing; the old account still exists: another
        // CeyPass account is refused and nothing changes
        answer('POST /v1/auth/telegram', signedIn(NEW_LINK));
        answer('GET /v1/user/status', status('revoked'));
        expect((await launch()).ceypass).toEqual({
          status: 'conflict',
          code: 'ceypass_reconnect_same_account',
        });
        expect(await member()).toEqual({
          ceypass_link_id: LINK,
          ceypass_state: 'needs_reconnect',
        });
        // The same account gets the same link back: connected
        answer('POST /v1/auth/telegram', signedIn(LINK));
        expect((await launch()).ceypass).toEqual({ status: 'connected' });
        expect(await member()).toEqual({
          ceypass_link_id: LINK,
          ceypass_state: null,
        });
      } else {
        // The old account is gone: another CeyPass account replaces the link
        answer('POST /v1/auth/telegram', signedIn(NEW_LINK));
        answer('GET /v1/user/status', status('deleted'));
        expect((await launch()).ceypass).toEqual({ status: 'connected' });
        expect(await member()).toEqual({
          ceypass_link_id: NEW_LINK,
          ceypass_state: null,
        });
      }
      await blocked().expect(200);
    });

    it('is the same answer twice, and later events for the old link are ignored', async () => {
      answer('GET /v1/user/status', status(reason), status(reason));
      await webhook(type).expect(200);
      await webhook(type).expect(200);
      expect((await member()).ceypass_state).toBe('needs_reconnect');

      // Reconnected with another account: the old link is nobody's now
      await setMember({ ceypass_link_id: NEW_LINK, ceypass_state: null });
      await webhook(type, LINK).expect(200);
      expect(await member()).toEqual({
        ceypass_link_id: NEW_LINK,
        ceypass_state: null,
      });
    });
  });

  it('connecting the same CeyPass account again (same link back) clears it', async () => {
    await setMember({ ceypass_state: 'needs_reconnect' });
    expect(await ctx.app.get(UserService).connectCeyPass(USER, LINK)).toBe(
      'connected',
    );
    expect(await member()).toEqual({
      ceypass_link_id: LINK,
      ceypass_state: null,
    });
  });

  it("never takes a CeyPass account that is another member's", async () => {
    await setMember({ ceypass_state: 'needs_reconnect' });
    await setMember({ ceypass_link_id: NEW_LINK }, OTHER_USER);
    answer('GET /v1/user/status', status('deleted'));
    expect(await ctx.app.get(UserService).connectCeyPass(USER, NEW_LINK)).toBe(
      'in_use',
    );
    expect(await member()).toEqual({
      ceypass_link_id: LINK,
      ceypass_state: 'needs_reconnect',
    });
  });

  describe('connecting again with another CeyPass account', () => {
    const connect = () =>
      ctx.app.get(UserService).connectCeyPass(USER, NEW_LINK);

    it('is refused while the old account exists (stopped sharing, or held), with nothing changed', async () => {
      for (const reason of ['revoked', 'suspended', null] as const) {
        await setMember({
          ceypass_link_id: LINK,
          ceypass_state: 'needs_reconnect',
        });
        answer('GET /v1/user/status', status(reason));
        expect(await connect()).toBe('reconnect_same_account');
        expect(await member()).toEqual({
          ceypass_link_id: LINK,
          ceypass_state: 'needs_reconnect',
        });
      }
    });

    it('is allowed once the old account is deleted, or CeyPass no longer knows the old link', async () => {
      answer('GET /v1/user/status', status('deleted'));
      await setMember({ ceypass_state: 'needs_reconnect' });
      expect(await connect()).toBe('connected');
      expect(await member()).toEqual({
        ceypass_link_id: NEW_LINK,
        ceypass_state: null,
      });

      await setMember({
        ceypass_link_id: LINK,
        ceypass_state: 'needs_reconnect',
      });
      answer('GET /v1/user/status', failure(404, 'link_not_found'));
      expect(await connect()).toBe('connected');
      expect((await member()).ceypass_link_id).toBe(NEW_LINK);
    });

    it("throws (no change) when CeyPass can't say; the Mini App launch answers unavailable", async () => {
      await setMember({ ceypass_state: 'needs_reconnect' });
      answer('GET /v1/user/status', failure(503, 'unavailable'));
      await expect(connect()).rejects.toThrow();
      expect(await member()).toEqual({
        ceypass_link_id: LINK,
        ceypass_state: 'needs_reconnect',
      });

      answer('POST /v1/auth/telegram', {
        body: {
          status: 'signed_in',
          link_id: NEW_LINK,
          scopes: SCOPES,
          consent_token: 'ct',
        },
      });
      answer('GET /v1/user/status', new Error('offline'));
      expect((await launch()).ceypass).toEqual({ status: 'unavailable' });
      expect((await member()).ceypass_link_id).toBe(LINK);
    });

    it('never asks CeyPass for a member who is not reconnecting', async () => {
      await setMember({ ceypass_link_id: null, ceypass_state: null });
      expect(await connect()).toBe('connected');
      expect(calls).toEqual([]);
    });
  });

  describe('user.suspended', () => {
    it('puts the member on hold: 403 account_on_hold but for the gate few, in the Mini App and on the web', async () => {
      answer('GET /v1/user/status', status('suspended'));
      await webhook('user.suspended').expect(200);
      expect((await member()).ceypass_state).toBe('on_hold');

      for (const kind of ['miniapp', 'web']) {
        await ctx.knex('user_session').where('user_id', USER).update({ kind });
        const res = await blocked().expect(403);
        expect(res.body).toMatchObject({ code: 'account_on_hold' });
        for (const [method, path, body] of [
          ['post', '/buy/payhere-link', { amount_lkr: 1000 }],
          ['post', '/sell/quote', { sats: 20000 }],
          ['get', '/bank-accounts', undefined],
        ] as const) {
          const refused = await http()
            [method](path)
            .set(bearer())
            .send(body)
            .expect(403);
          expect(refused.body.code).toBe('account_on_hold');
        }
        // Their money and plan stay readable, and they can stop paying
        await http().get('/transaction/list').set(bearer()).expect(200);
        // 404 = no plan, past the gate
        await http().get('/subscription/current').set(bearer()).expect(404);
        await http().get('/auth/me').set(bearer()).expect(200);
        answer('GET /v1/kyc', failure(403, 'user_suspended'));
        answer('GET /v1/user/status', status('suspended'));
        const me = await http().get('/user/me').set(bearer()).expect(200);
        expect(me.body.ceypass_state).toBe('on_hold');
      }
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
    });

    it('the launch says on_hold, and finds out about a restore it missed', async () => {
      await setMember({ ceypass_state: 'on_hold' });
      answer('GET /v1/user/status', status('suspended'));
      expect((await launch()).ceypass).toEqual({ status: 'on_hold' });

      answer('GET /v1/user/status', status(null));
      expect((await launch()).ceypass).toEqual({ status: 'connected' });
      expect((await member()).ceypass_state).toBeNull();

      // CeyPass not answering: still on hold
      await setMember({ ceypass_state: 'on_hold' });
      answer('GET /v1/user/status', failure(500, 'internal_error'));
      expect((await launch()).ceypass).toEqual({ status: 'on_hold' });
      expect((await member()).ceypass_state).toBe('on_hold');
    });
  });

  it('user.restored lifts the hold', async () => {
    await setMember({ ceypass_state: 'on_hold' });
    await blocked().expect(403);
    answer('GET /v1/user/status', status(null));
    await webhook('user.restored').expect(200);
    expect((await member()).ceypass_state).toBeNull();
    await blocked().expect(200);
  });

  it('saves what CeyPass says now, whatever order the events arrive in', async () => {
    // A late user.suspended after the restore: CeyPass says active
    answer('GET /v1/user/status', status(null));
    await webhook('user.suspended').expect(200);
    expect((await member()).ceypass_state).toBeNull();
  });

  it('answers 503 while CeyPass cannot say (it sends the event again), and 200 for a link that is nobody', async () => {
    answer('GET /v1/user/status', failure(500, 'internal_error'));
    await webhook('consent.revoked').expect(503);
    expect((await member()).ceypass_state).toBeNull();

    await webhook('consent.revoked', 'lnk_unknown_member_1').expect(200);
    // CeyPass doesn't know the link for us (wrong key?): never "they left"
    answer('GET /v1/user/status', failure(404, 'link_not_found'));
    await webhook('consent.revoked').expect(200);
    expect((await member()).ceypass_state).toBeNull();
  });

  describe('a live read finds the link gone (a missed webhook)', () => {
    const withoutNameReads = () =>
      calls.filter((call) => call !== 'GET /v1/user');

    it('checks the status and makes them connect again', async () => {
      answer('GET /v1/kyc', failure(404, 'link_not_found'));
      answer('GET /v1/user/status', status('revoked'));
      await http().get('/user/me').set(bearer()).expect(200);
      expect((await member()).ceypass_state).toBe('needs_reconnect');
      // Leaving out /user/me's name read (no answer here: our copy is shown)
      expect(withoutNameReads()).toEqual([
        'GET /v1/kyc',
        'GET /v1/user/status',
      ]);
      await blocked().expect(403);
    });

    it('a suspended answer puts them on hold', async () => {
      answer('GET /v1/kyc', failure(403, 'user_suspended'));
      answer('GET /v1/user/status', status('suspended'));
      await http().get('/user/me').set(bearer()).expect(200);
      expect((await member()).ceypass_state).toBe('on_hold');
    });

    it('never changes anything on a transient error, or when the status cannot be read', async () => {
      answer('GET /v1/kyc', failure(500, 'internal_error'));
      await http().get('/user/me').set(bearer()).expect(200);
      answer('GET /v1/kyc', new Error('network'));
      await http().get('/user/me').set(bearer()).expect(200);
      expect(withoutNameReads()).toEqual(['GET /v1/kyc', 'GET /v1/kyc']);

      answer('GET /v1/kyc', failure(404, 'link_not_found'));
      answer('GET /v1/user/status', failure(503, 'unavailable'));
      await http().get('/user/me').set(bearer()).expect(200);
      expect((await member()).ceypass_state).toBeNull();
      await blocked().expect(200);
    });
  });

  it('stops a legacy 7-day JWT too while on hold', async () => {
    await setMember({ ceypass_state: 'on_hold' });
    const legacy = { Authorization: `Bearer ${ctx.legacyTokenFor(USER)}` };
    const res = await blocked(legacy).expect(403);
    expect(res.body.code).toBe('account_on_hold');
    // The gate's few still answer
    await http().get('/transaction/list').set(legacy).expect(200);

    await setMember({ ceypass_state: null });
    await blocked(legacy).expect(200);
  });

  it("admin lists don't ask CeyPass about a dead or held link, and say why", async () => {
    await setMember({ ceypass_state: 'needs_reconnect' });
    await setMember(
      { ceypass_link_id: NEW_LINK, ceypass_state: 'on_hold' },
      OTHER_USER,
    );
    const bank = (userId: string) => ({
      user_id: userId,
      bank_code: 7010,
      bank_name: 'Bank of Ceylon',
      account_number: '0001234567',
      account_name: 'Test User',
      statement_key: `statements/${userId}.pdf`,
      status: 'PENDING_REVIEW',
    });
    await ctx.knex('user_bank_account').insert([bank(USER), bank(OTHER_USER)]);
    const cookies = await signInAdmin(ctx);
    const admin = (path: string) =>
      http().get(path).set('Origin', ADMIN_ORIGIN).set('Cookie', cookies);

    const members = await admin('/admin/members').expect(200);
    const byId = new Map(
      (members.body.items as Record<string, unknown>[]).map((item) => [
        item.id,
        item,
      ]),
    );
    expect(byId.get(USER)).toMatchObject({
      kycStatus: null,
      email: null,
      liveUnavailable: false,
      ceypassState: 'needs_reconnect',
    });
    expect(byId.get(OTHER_USER)).toMatchObject({
      kycStatus: null,
      liveUnavailable: false,
      ceypassState: 'on_hold',
    });

    const reviews = await admin('/admin/bank-reviews').expect(200);
    const byUser = new Map(
      (reviews.body.items as Record<string, unknown>[]).map((item) => [
        item.userId,
        item,
      ]),
    );
    expect(byUser.get(USER)).toMatchObject({
      kycStatus: null,
      verifiedName: null,
      liveUnavailable: false,
      ceypassState: 'needs_reconnect',
    });
    expect(byUser.get(OTHER_USER)).toMatchObject({
      kycStatus: null,
      liveUnavailable: false,
      ceypassState: 'on_hold',
    });
    expect(calls).toEqual([]);
  });
});
