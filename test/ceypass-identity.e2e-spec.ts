import * as request from 'supertest';
import { createHash, randomUUID } from 'crypto';
import {
  createTestApp,
  OTHER_USER,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { signedInitData } from './support/init-data';
import { hashToken } from '../src/modules/auth/session.service';
import { LOGIN_INIT_TIMEOUT_MS } from '../src/modules/p2p/p2p.service';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

const APP = 'https://app.example.test';
const CEYPASS = 'https://pass.example.test';
const KEY_ID = 'ak_live_0123456789abcdef';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';
/** A Telegram account nobody here has yet */
const NEW_TG = '100000009';
const SCOPES = [
  'openid',
  'contact',
  'kyc.status',
  'kyc.profile',
  'kyc.address',
  'kyc.document',
  'bank.read',
  'bank.payout',
];

type Answer = { status?: number; body: Record<string, unknown> } | Error;
type BotCall = [string, string, Record<string, unknown>, unknown, number?];

describe('CeyPass identity: find by link, switchover, gate, popup (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  /** CeyPass's next answers to POST /v1/auth/telegram */
  let answers: Answer[];
  let ceypassCalls: number;

  const signedIn = () => ({
    body: { status: 'signed_in', link_id: LINK, scopes: SCOPES },
  });
  const launch = async (initData = signedInitData()) =>
    (await http().post('/auth/telegram/miniapp').send({ initData }).expect(200))
      .body as {
      token: string;
      user: { telegram_id: string };
      isRegistered: boolean;
      walletLinked: boolean;
      ceypass: Record<string, unknown>;
    };
  const member = (id: string) => ctx.knex('user').where({ id }).first();
  const botCalls = (path: string) =>
    (ctx.p2pBot.request.mock.calls as BotCall[]).filter((c) => c[1] === path);

  /** A member who joined with Sign in with CeyPass (no Telegram), with a web session */
  const webMember = async (extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await ctx.knex('user').insert({
      id,
      account_id: id,
      ceypass_link_id: LINK,
      first_name: 'Web',
      kyc_status: 'NOT_STARTED',
      telegram_question: 'pending',
      ...extra,
    });
    const token = createHash('sha256').update(`web:${id}`).digest('base64url');
    const day = 24 * 60 * 60 * 1000;
    await ctx.knex('user_session').insert({
      user_id: id,
      token_hash: hashToken(token),
      kind: 'web',
      idle_expires_at: new Date(Date.now() + day),
      absolute_expires_at: new Date(Date.now() + 7 * day),
    });
    return { id, token };
  };
  /** Give a member data: a subscription */
  const giveData = (userId: string) =>
    ctx.knex('subscription').insert({
      payhere_sub_id: `sub-${userId.slice(0, 8)}`,
      user_id: userId,
      package_id: PACKAGE_WEEKLY,
      is_active: true,
    });
  const joinAnswer = (accountId: string, moved = 0) => ({
    status: 200,
    body: {
      account_id: accountId,
      telegram_id: Number(NEW_TG),
      moved_sats: moved,
      retired_account_id: null,
    },
  });

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    await resetData(ctx);
    ctx.p2pBot.isConfigured.mockReturnValue(true);
    ctx.p2pBot.request.mockReset();
    ctx.p2pBot.request.mockResolvedValue({
      status: 201,
      body: { created: true, can_message: false },
    });
    for (const key of [
      'CEYPASS_URL',
      'CEYPASS_CLIENT_ID',
      'CEYPASS_API_KEY',
      'CEYPASS_SCOPE',
      'CEYPASS_REQUIRED',
      'APP_URL',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = `${KEY_ID}.sk_live_test-secret`;
    delete process.env.CEYPASS_SCOPE;
    delete process.env.CEYPASS_REQUIRED;
    process.env.APP_URL = APP;
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);

    answers = [];
    ceypassCalls = 0;
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      expect(url).toBe(`${CEYPASS}/v1/auth/telegram`);
      ceypassCalls++;
      const answer = answers.shift();
      if (!answer) throw new Error('No CeyPass answer');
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

  describe('Mini App login finds a web member by their CeyPass link', () => {
    it('adds Telegram to the web member, signs in as them and joins the wallets on the bot', async () => {
      const web = await webMember();
      answers.push(signedIn());
      ctx.p2pBot.request.mockResolvedValue(joinAnswer(web.id, 1500));
      const initData = signedInitData(NEW_TG);
      const res = await launch(initData);

      expect(res.user.telegram_id).toBe(web.id);
      expect(res.isRegistered).toBe(true);
      expect(res.walletLinked).toBe(true);
      expect(res.ceypass).toEqual({ status: 'connected' });
      expect(ceypassCalls).toBe(1); // asked once, not again by the check
      expect(await member(web.id)).toMatchObject({
        telegram_id: NEW_TG,
        account_id: web.id, // keeps its v4 account ID
        telegram_question: null,
      });
      // No Telegram member was made
      expect(
        await ctx.knex('user').where({ telegram_id: NEW_TG }),
      ).toHaveLength(1);
      // The join, signed like /init; never /init for an app wallet
      expect(botCalls('/api/v1/init')).toHaveLength(0);
      expect(botCalls('/api/v1/wallet/telegram')).toEqual([
        [
          'POST',
          '/api/v1/wallet/telegram',
          { kind: 'initData', value: initData },
          { account_id: web.id },
          LOGIN_INIT_TIMEOUT_MS,
        ],
      ]);
      const me = await http()
        .get('/user/me')
        .set('Authorization', `Bearer ${res.token}`)
        .expect(200);
      expect(me.body).toMatchObject({
        id: web.id,
        telegram_id: NEW_TG,
        telegram_question: null,
      });
      expect(me.body).not.toHaveProperty('retired_at');

      // Next launch: found by Telegram ID, CeyPass not asked, join repeated
      ctx.p2pBot.request.mockClear();
      const again = await launch(signedInitData(NEW_TG));
      expect(again.user.telegram_id).toBe(web.id);
      expect(ceypassCalls).toBe(1);
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(1);
    });

    it('a refused or failed join never blocks login, and is tried again next launch', async () => {
      const web = await webMember();
      answers.push(signedIn());
      const refusals = [
        { status: 409, body: { code: 'telegram_wallet_busy', message: 'x' } },
        { status: 403, body: { code: 'sender_not_allowed', message: 'x' } },
        { status: 409, body: { code: 'telegram_in_use', message: 'x' } },
        { status: 404, body: { error: 'Not Found' } }, // older bot
        { status: 503, body: { code: 'wallet_unavailable', message: 'x' } },
      ];
      for (const refusal of refusals) {
        ctx.p2pBot.request.mockResolvedValueOnce(refusal);
        const res = await launch(signedInitData(NEW_TG));
        expect(res.token).toBeTruthy();
        expect(res.user.telegram_id).toBe(web.id);
        expect(res.walletLinked).toBe(false);
      }
      ctx.p2pBot.request.mockRejectedValueOnce(new Error('socket hang up'));
      expect((await launch(signedInitData(NEW_TG))).walletLinked).toBe(false);
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(
        refusals.length + 1,
      );
      expect(botCalls('/api/v1/init')).toHaveLength(0);
    });

    it('creates a Telegram member as before when the link is nobody, or already has Telegram', async () => {
      // CeyPass doesn't know them
      answers.push({
        body: { status: 'consent_required', consent_token: 'ct' },
      });
      const res = await launch(signedInitData(NEW_TG));
      const created = await ctx
        .knex('user')
        .where({ telegram_id: NEW_TG })
        .first();
      expect(created.id[14]).toBe('5');
      expect(res.ceypass).toEqual({ status: 'connect_required' });
      expect(botCalls('/api/v1/init')).toHaveLength(1);
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(0);
    });

    it('a Telegram member always gets /init, never the join', async () => {
      answers.push({
        body: { status: 'consent_required', consent_token: 'ct' },
      });
      await launch();
      expect(botCalls('/api/v1/init')).toHaveLength(1);
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(0);
    });
  });

  describe('switchover at Mini App launch (the link is a web member without Telegram)', () => {
    it('Telegram member has data, web member empty: the link moves, the web member is retired', async () => {
      const web = await webMember();
      answers.push(signedIn());
      const res = await launch(); // USER: KYC approved = has data
      expect(res.ceypass).toEqual({ status: 'connected' });
      expect(res.user.telegram_id).toBe(USER);
      expect((await member(USER)).ceypass_link_id).toBe(LINK);
      const retired = await member(web.id);
      expect(retired.ceypass_link_id).toBeNull();
      expect(retired.retired_at).not.toBeNull();
      expect(retired.retired_into).toBe(USER);
      // Signed out everywhere, and can't come back
      await http()
        .get('/auth/me')
        .set('Cookie', `sid=${web.token}`)
        .expect(401);
      expect(
        await ctx
          .knex('user_session')
          .where({ user_id: web.id })
          .whereNull('revoked_at'),
      ).toHaveLength(0);
    });

    it('Telegram member empty, web member has data: Telegram moves to the web member, who is signed in', async () => {
      const web = await webMember({ kyc_status: 'APPROVED' });
      answers.push(signedIn());
      ctx.p2pBot.request.mockImplementation((_m: string, path: string) =>
        Promise.resolve(
          path === '/api/v1/wallet/telegram'
            ? joinAnswer(web.id)
            : { status: 200, body: { created: false } },
        ),
      );
      const initData = signedInitData(OTHER_USER);
      const res = await launch(initData); // OTHER_USER: nothing
      expect(res.ceypass).toEqual({ status: 'connected' });
      expect(res.user.telegram_id).toBe(web.id);
      expect(await member(web.id)).toMatchObject({
        telegram_id: OTHER_USER,
        ceypass_link_id: LINK,
        telegram_question: null,
      });
      expect(await member(OTHER_USER)).toMatchObject({
        telegram_id: null,
        retired_into: web.id,
      });
      // The new session is the web member's; the old one is gone
      const me = await http()
        .get('/auth/me')
        .set('Authorization', `Bearer ${res.token}`)
        .expect(200);
      expect(me.body.user.id).toBe(web.id);
      await http()
        .get('/auth/me')
        .set('Authorization', `Bearer ${ctx.tokenFor(OTHER_USER)}`)
        .expect(401);
      // The wallets are joined on the bot with this launch's initData
      expect(botCalls('/api/v1/wallet/telegram')).toEqual([
        [
          'POST',
          '/api/v1/wallet/telegram',
          { kind: 'initData', value: initData },
          { account_id: web.id },
          LOGIN_INIT_TIMEOUT_MS,
        ],
      ]);

      // Next launch finds the web member straight away
      ctx.p2pBot.request.mockClear();
      const again = await launch(signedInitData(OTHER_USER));
      expect(again.user.telegram_id).toBe(web.id);
      expect(again.ceypass).toEqual({ status: 'connected' });
    });

    it('both empty: keeps the Telegram member', async () => {
      const web = await webMember();
      answers.push(signedIn());
      const res = await launch(signedInitData(OTHER_USER));
      expect(res.user.telegram_id).toBe(OTHER_USER);
      expect((await member(OTHER_USER)).ceypass_link_id).toBe(LINK);
      expect((await member(web.id)).retired_into).toBe(OTHER_USER);
    });

    it('both hold data: conflict as before, nothing moves', async () => {
      const web = await webMember();
      await giveData(web.id);
      answers.push(signedIn());
      const res = await launch(); // USER has data too
      expect(res.token).toBeTruthy();
      expect(res.ceypass).toEqual({
        status: 'conflict',
        code: 'ceypass_in_use',
      });
      expect((await member(USER)).ceypass_link_id).toBeNull();
      expect(await member(web.id)).toMatchObject({
        ceypass_link_id: LINK,
        retired_at: null,
      });
    });

    it('a bot balance it cannot read, or above 0, counts as data', async () => {
      const web = await webMember();
      ctx.bitcoinDeepa.getUserBalance.mockRejectedValue(new Error('down'));
      answers.push(signedIn());
      expect((await launch(signedInitData(OTHER_USER))).ceypass).toEqual({
        status: 'conflict',
        code: 'ceypass_in_use',
      });
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 5,
        balance_lkr: '1.00',
      });
      answers.push(signedIn());
      expect((await launch(signedInitData(OTHER_USER))).ceypass).toEqual({
        status: 'conflict',
        code: 'ceypass_in_use',
      });
      expect((await member(web.id)).retired_at).toBeNull();
      expect((await member(OTHER_USER)).retired_at).toBeNull();
    });

    it('never folds a link held by a member who has Telegram', async () => {
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ ceypass_link_id: LINK });
      answers.push(signedIn());
      expect((await launch()).ceypass).toEqual({
        status: 'conflict',
        code: 'ceypass_in_use',
      });
      expect((await member(OTHER_USER)).retired_at).toBeNull();
    });
  });

  describe('CEYPASS_REQUIRED gate', () => {
    const bearer = (id = USER) => ({
      Authorization: `Bearer ${ctx.tokenFor(id)}`,
    });

    it('off by default: nothing gated, required: false', async () => {
      expect(
        (await http().get('/auth/ceypass').expect(200)).body.required,
      ).toBe(false);
      await http().get('/transaction/list').set(bearer()).expect(200);
    });

    it('a Mini App member without CeyPass may only see who they are, log out and connect', async () => {
      process.env.CEYPASS_REQUIRED = 'true';
      expect(
        (await http().get('/auth/ceypass').expect(200)).body.required,
      ).toBe(true);
      for (const [method, path] of [
        ['get', '/transaction/list'],
        ['get', '/subscription/current'],
        ['get', '/user/kyc/status'],
        ['post', '/user/kyc/initiate'],
        ['get', '/bank-accounts'],
        ['post', '/user/telegram-question'],
      ] as const) {
        const res = await http()[method](path).set(bearer()).expect(403);
        expect(res.body).toMatchObject({ code: 'ceypass_required' });
      }
      await http().get('/auth/me').set(bearer()).expect(200);
      await http().get('/user/me').set(bearer()).expect(200);
      const connect = await http()
        .post('/auth/ceypass/connect')
        .set(bearer())
        .send({ return_to: '/dashboard', init_data: signedInitData() })
        .expect(200);
      expect(connect.body.url).toContain('/auth/ceypass/miniapp-start?ticket=');
      const ticket = new URL(connect.body.url);
      await http()
        .get(ticket.pathname + ticket.search)
        .expect(302)
        .expect('Location', /^https:\/\/pass\.example\.test\//);
      await http().post('/auth/logout').set(bearer()).expect(204);

      // The Mini App login still answers a token
      answers.push({
        body: { status: 'consent_required', consent_token: 'ct' },
      });
      const res = await launch();
      expect(res.token).toBeTruthy();
      expect(res.ceypass).toEqual({ status: 'connect_required' });
    });

    it('lets linked Mini App members and web sessions through; KYC keeps its 409', async () => {
      process.env.CEYPASS_REQUIRED = 'true';
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      await http().get('/transaction/list').set(bearer()).expect(200);

      await ctx
        .knex('user_session')
        .where({ user_id: OTHER_USER })
        .update({ kind: 'web' });
      await http().get('/transaction/list').set(bearer(OTHER_USER)).expect(200);
      const kyc = await http()
        .post('/user/kyc/initiate')
        .set(bearer(OTHER_USER))
        .expect(409);
      expect(kyc.body.code).toBe('ceypass_required');
    });
  });

  describe('the "do you use Telegram?" question', () => {
    it('is pending for a CeyPass member until they answer; null for everyone else', async () => {
      const web = await webMember();
      const auth = { Cookie: `sid=${web.token}` };
      expect(
        (await http().get('/user/me').set(auth).expect(200)).body
          .telegram_question,
      ).toBe('pending');
      expect(
        (
          await http()
            .get('/user/me')
            .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
            .expect(200)
        ).body.telegram_question,
      ).toBeNull();

      await http()
        .post('/user/telegram-question')
        .set(auth)
        .set('Origin', APP)
        .send({ answer: 'maybe' })
        .expect(400);
      const answered = await http()
        .post('/user/telegram-question')
        .set(auth)
        .set('Origin', APP)
        .send({ answer: 'no' })
        .expect(200);
      expect(answered.body).toMatchObject({
        id: web.id,
        telegram_question: null,
      });
      expect((await member(web.id)).telegram_question).toBeNull();
    });
  });

  it('a retired member is never found or signed in', async () => {
    await ctx
      .knex('user')
      .where({ id: OTHER_USER })
      .update({ retired_at: new Date() });
    await http()
      .get('/auth/me')
      .set('Authorization', `Bearer ${ctx.tokenFor(OTHER_USER)}`)
      .expect(401);
    expect(
      (await http().get(`/user/exists/${OTHER_USER}`).expect(200)).body,
    ).toEqual({ registered: false });
  });
});
