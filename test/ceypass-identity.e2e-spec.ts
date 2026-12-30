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
import { PayHereService } from '../src/modules/payhere/payhere.service';
import { accountIdForTelegramId } from '../src/modules/user/member-id';
import * as backfillQuestion from '../src/migrations/20261214000006_backfill_telegram_question';
import { UserService } from '../src/modules/user/user.service';

const APP = 'https://app.example.test';
const CEYPASS = 'https://pass.example.test';
const KEY_ID = 'ak_live_0123456789abcdef';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';
/** A Telegram account nobody here has yet */
const NEW_TG = '100000009';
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
type BotCall = [string, string, Record<string, unknown>, unknown, number?];

describe('CeyPass identity: find by link, switchover, gate, popup (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  /** CeyPass's next answers to POST /v1/auth/telegram */
  let answers: Answer[];
  let ceypassCalls: number;
  /** What was sent to POST /v1/import/kyc */
  let pushes: Record<string, string>[];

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
      walletJoinError: string | null;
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
      'CEYPASS_DIDIT_APP_ID',
      'APP_URL',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = `${KEY_ID}.sk_live_test-secret`;
    process.env.CEYPASS_DIDIT_APP_ID = '6f1c9b1e-6a62-4a55-9d1e-3f1d2a6b7c80';
    delete process.env.CEYPASS_SCOPE;
    process.env.APP_URL = APP;
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);

    answers = [];
    ceypassCalls = 0;
    pushes = [];
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      if (url === `${CEYPASS}/v1/import/kyc`) {
        pushes.push(JSON.parse(init?.body as string) as Record<string, string>);
        return new Response(JSON.stringify({ kyc: 'attached' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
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
    it('adds Telegram to the web member and signs in as them; its wallet is a wallet of its own (no join)', async () => {
      const web = await webMember();
      answers.push(signedIn());
      ctx.p2pBot.request.mockResolvedValue({
        status: 201,
        body: { account_id: accountIdForTelegramId(NEW_TG), created: true },
      });
      const initData = signedInitData(NEW_TG);
      const res = await launch(initData);

      expect(res.user.telegram_id).toBe(web.id);
      expect(res.isRegistered).toBe(true);
      expect(res.walletLinked).toBe(true);
      expect(res.walletJoinError).toBeNull();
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
      // /init makes or finds this Telegram account's own wallet; never joined
      expect(botCalls('/api/v1/init')).toEqual([
        [
          'POST',
          '/api/v1/init',
          { kind: 'initData', value: initData },
          {},
          LOGIN_INIT_TIMEOUT_MS,
        ],
      ]);
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(0);
      const [wallet] = await ctx
        .knex('member_wallet')
        .where({ user_id: web.id })
        .whereNull('closed_at');
      expect(wallet).toMatchObject({ kind: 'telegram', telegram_id: NEW_TG });
      const me = await http()
        .get('/user/me')
        .set('Authorization', `Bearer ${res.token}`)
        .expect(200);
      expect(me.body).toMatchObject({
        id: web.id,
        telegram_id: NEW_TG,
        telegram_question: null,
        wallet_status: 'ready',
        wallet: { id: wallet.id, kind: 'telegram' },
      });
      expect(me.body).not.toHaveProperty('retired_at');

      // Next launch: found by Telegram ID, CeyPass not asked, same wallet
      ctx.p2pBot.request.mockClear();
      const again = await launch(signedInitData(NEW_TG));
      expect(again.user.telegram_id).toBe(web.id);
      expect(ceypassCalls).toBe(1);
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(0);
      expect(
        await ctx.knex('member_wallet').where({ user_id: web.id }),
      ).toHaveLength(1);
    });

    it('a Telegram account the bot joined to their web wallet before keeps using that web wallet', async () => {
      const web = await webMember();
      await ctx
        .knex('member_wallet')
        .insert({ user_id: web.id, kind: 'web', app_account_id: web.id });
      answers.push(signedIn());
      // /init finds the joined wallet: it names it by the web account ID
      ctx.p2pBot.request.mockResolvedValue({
        status: 200,
        body: { account_id: web.id, created: false },
      });
      const res = await launch(signedInitData(NEW_TG));
      expect(res.user.telegram_id).toBe(web.id);
      const wallets = await ctx
        .knex('member_wallet')
        .where({ user_id: web.id })
        .whereNull('closed_at');
      expect(wallets).toMatchObject([{ kind: 'web' }]);
      const me = await http()
        .get('/user/me')
        .set('Authorization', `Bearer ${res.token}`)
        .expect(200);
      expect(me.body.wallet).toMatchObject({ kind: 'web' });
    });

    it('a bot that does not answer /init never blocks login', async () => {
      const web = await webMember();
      answers.push(signedIn());
      ctx.p2pBot.request.mockRejectedValue(new Error('socket hang up'));
      const res = await launch(signedInitData(NEW_TG));
      expect(res.token).toBeTruthy();
      expect(res.user.telegram_id).toBe(web.id);
      expect(res.walletLinked).toBe(false);
      expect(res.walletJoinError).toBeNull();
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(0);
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
      // No join tried: no join error
      expect(res.walletJoinError).toBeNull();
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
      const web = await webMember({ username: 'webname' });
      await ctx.knex('user').where({ id: USER }).update({ username: null });
      await ctx.knex('user_passkey').insert([
        {
          user_id: web.id,
          credential_id: 'cred-web',
          public_key: Buffer.from('x'),
          name: 'Phone',
        },
        {
          user_id: USER,
          credential_id: 'cred-tg',
          public_key: Buffer.from('y'),
          name: 'Phone',
        },
      ]);
      answers.push(signedIn());
      const res = await launch(); // USER: KYC approved = has data
      expect(res.ceypass).toEqual({ status: 'connected' });
      // The kept member had no @username: they get the retired one's
      expect((await member(USER)).username).toBe('webname');
      expect((await member(web.id)).username).toBeNull();
      // The retired member's passkeys are gone, the kept member's stay
      expect(
        (await ctx.knex('user_passkey').select('credential_id')).map(
          (p: { credential_id: string }) => p.credential_id,
        ),
      ).toEqual(['cred-tg']);
      expect(res.user.telegram_id).toBe(USER);
      expect((await member(USER)).ceypass_link_id).toBe(LINK);
      // The member kept gets their Didit KYC pushed to CeyPass
      for (let i = 0; i < 50 && pushes.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(pushes).toEqual([
        { link_id: LINK, share_token: 'didit.share.token' },
      ]);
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
      const web = await webMember({
        kyc_status: 'APPROVED',
        username: 'webname',
      });
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ username: 'tgname' });
      await ctx.knex('user_passkey').insert({
        user_id: OTHER_USER,
        credential_id: 'cred-tg',
        public_key: Buffer.from('y'),
        name: 'Phone',
      });
      answers.push(signedIn());
      ctx.p2pBot.request.mockResolvedValue({
        status: 200,
        body: { created: false },
      });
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
        // The kept member has their own @username: the retired one's is freed
        username: null,
      });
      expect((await member(web.id)).username).toBe('webname');
      expect(
        await ctx.knex('user_passkey').where({ user_id: OTHER_USER }),
      ).toHaveLength(0);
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
      // Its Telegram wallet becomes one of theirs (kept apart, never joined)
      expect(botCalls('/api/v1/wallet/telegram')).toHaveLength(0);
      expect(botCalls('/api/v1/init').at(-1)?.[2]).toEqual({
        kind: 'initData',
        value: initData,
      });
      expect(
        await ctx
          .knex('member_wallet')
          .where({ user_id: web.id })
          .whereNull('closed_at'),
      ).toMatchObject([{ kind: 'telegram', telegram_id: OTHER_USER }]);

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

    it('a KYC here, a plan there: one member, the plan still pays into its own wallet', async () => {
      const web = await webMember();
      const [wallet] = await ctx
        .knex('member_wallet')
        .insert({ user_id: web.id, kind: 'web', app_account_id: web.id })
        .returning('*');
      await giveData(web.id); // no wallet_id: "the member's own"
      answers.push(signedIn());
      const res = await launch(); // USER: approved KYC
      expect(res.ceypass).toEqual({ status: 'connected' });
      expect(res.user.telegram_id).toBe(USER);
      expect((await member(web.id)).retired_into).toBe(USER);
      expect(await ctx.knex('subscription').first()).toMatchObject({
        user_id: USER,
        wallet_id: wallet.id,
        is_active: true,
      });
    });

    it('two active plans: conflict, nothing moves', async () => {
      const web = await webMember();
      await giveData(web.id);
      await giveData(USER);
      answers.push(signedIn());
      expect((await launch()).ceypass).toEqual({
        status: 'conflict',
        code: 'ceypass_in_use',
        reason: 'web_account',
      });
      expect((await member(USER)).ceypass_link_id).toBeNull();
      expect(await member(web.id)).toMatchObject({
        ceypass_link_id: LINK,
        retired_at: null,
      });
    });

    it('sats on either side never block it: the wallets just change member', async () => {
      const web = await webMember();
      await ctx
        .knex('member_wallet')
        .insert({ user_id: web.id, kind: 'web', app_account_id: web.id });
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 5000,
        balance_lkr: '1.00',
      });
      answers.push(signedIn());
      const res = await launch(signedInitData(OTHER_USER));
      expect(res.ceypass).toEqual({ status: 'connected' });
      expect(res.user.telegram_id).toBe(OTHER_USER);
      expect(
        (
          await ctx
            .knex('member_wallet')
            .where({ user_id: OTHER_USER })
            .whereNull('closed_at')
        )
          .map((w: { kind: string }) => w.kind)
          .sort(),
      ).toEqual(['telegram', 'web']);
    });

    it('a web member we have no wallet row for: kept when the bot has sats for them, refused when it cannot say', async () => {
      const web = await webMember();
      ctx.bitcoinDeepa.getUserBalance.mockRejectedValue(new Error('down'));
      answers.push(signedIn());
      expect((await launch(signedInitData(OTHER_USER))).ceypass).toEqual({
        status: 'conflict',
        code: 'ceypass_in_use',
        reason: 'web_account',
      });
      expect((await member(web.id)).retired_at).toBeNull();
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 5,
        balance_lkr: '1.00',
      });
      answers.push(signedIn());
      expect((await launch(signedInitData(OTHER_USER))).ceypass).toEqual({
        status: 'connected',
      });
      expect(
        await ctx.knex('member_wallet').where({ app_account_id: web.id }),
      ).toMatchObject([{ user_id: OTHER_USER, closed_at: null }]);
    });

    it('the bot saying "no wallet" is not an unreadable balance', async () => {
      const web = await webMember();
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: false,
        message: 'User not found or has no wallet',
      });
      answers.push(signedIn());
      expect((await launch()).ceypass).toEqual({ status: 'connected' });
      expect((await member(web.id)).retired_into).toBe(USER);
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
        reason: 'other_telegram',
        telegram_username: null,
        // USER holds data (approved KYC): nothing to offer
        can_switch: false,
      });
      expect((await member(OTHER_USER)).retired_at).toBeNull();
    });

    it('a KYC started but never finished is not data: they are joined', async () => {
      // Web member's Didit session never finished; USER holds data
      const web = await webMember({ kyc_status: 'IN_PROGRESS' });
      answers.push(signedIn());
      expect((await launch()).ceypass).toEqual({ status: 'connected' });
      expect((await member(USER)).ceypass_link_id).toBe(LINK);
      expect((await member(web.id)).retired_into).toBe(USER);
    });

    it('an abandoned or expired KYC on the Telegram side is not data either', async () => {
      for (const kyc_status of ['ABANDONED', 'EXPIRED']) {
        await resetData(ctx);
        const web = await webMember({ kyc_status: 'APPROVED' });
        await ctx.knex('user').where({ id: OTHER_USER }).update({ kyc_status });
        answers.push(signedIn());
        ctx.p2pBot.request.mockResolvedValue({
          status: 200,
          body: { created: false },
        });
        const res = await launch(signedInitData(OTHER_USER));
        expect(res.ceypass).toEqual({ status: 'connected' });
        expect(res.user.telegram_id).toBe(web.id);
        expect((await member(OTHER_USER)).retired_into).toBe(web.id);
      }
    });

    it('a finished KYC is still data: not joined', async () => {
      for (const kyc_status of [
        'APPROVED',
        'IN_REVIEW',
        'DECLINED',
        'KYC_EXPIRED',
      ]) {
        await resetData(ctx);
        const web = await webMember({ kyc_status });
        answers.push(signedIn());
        // USER holds data too (approved KYC)
        expect((await launch()).ceypass).toEqual({
          status: 'conflict',
          code: 'ceypass_in_use',
          reason: 'web_account',
        });
        expect((await member(web.id)).retired_at).toBeNull();
        expect((await member(USER)).ceypass_link_id).toBeNull();
      }
    });
  });

  describe('"already in use" by a member with Telegram (two Telegram accounts, one CeyPass)', () => {
    /** USER (@first_account) holds the link; OTHER_USER opens the Mini App */
    const firstAccountHoldsTheLink = () =>
      ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK, tg_username: 'first_account' });
    const otherLaunch = async () => {
      answers.push(signedIn());
      return (await launch(signedInitData(OTHER_USER))).ceypass;
    };

    it('this Telegram account, holding nothing, becomes a wallet of the member: signed in as them', async () => {
      await firstAccountHoldsTheLink();
      answers.push(signedIn());
      // Telegram says this account is @second_account: the wallet's name
      const res = await launch(
        signedInitData(OTHER_USER, {
          user: JSON.stringify({
            id: Number(OTHER_USER),
            first_name: 'Member',
            username: 'second_account',
          }),
        }),
      );
      expect(res.ceypass).toEqual({ status: 'connected' });
      expect(res.user.telegram_id).toBe(USER);
      // OTHER_USER is retired into USER; its Telegram is USER's second wallet
      expect(await member(OTHER_USER)).toMatchObject({
        telegram_id: null,
        retired_into: USER,
      });
      expect(await member(USER)).toMatchObject({
        telegram_id: USER, // their own Telegram stays theirs
        ceypass_link_id: LINK,
      });
      const wallets = await ctx
        .knex('member_wallet')
        .where({ user_id: USER })
        .whereNull('closed_at')
        .orderBy('created_at');
      expect(wallets).toMatchObject([
        { kind: 'telegram', telegram_id: OTHER_USER, label: '@second_account' },
      ]);
      // The session works with that wallet, which the bot names by its
      // Telegram account's account ID
      const me = await http()
        .get('/user/me')
        .set('Authorization', `Bearer ${res.token}`)
        .expect(200);
      expect(me.body.wallet).toEqual({
        id: wallets[0].id,
        kind: 'telegram',
        label: '@second_account',
      });
      ctx.p2pBot.request.mockResolvedValue({ status: 200, body: {} });
      await http()
        .get('/p2p/me')
        .set('Authorization', `Bearer ${res.token}`)
        .expect(200);
      expect(botCalls('/api/v1/p2p/me').at(-1)?.[2]).toEqual({
        kind: 'user',
        userId: accountIdForTelegramId(OTHER_USER),
      });
      // The old member is signed out; the next launch finds USER at once
      await http()
        .get('/auth/me')
        .set('Authorization', `Bearer ${ctx.tokenFor(OTHER_USER)}`)
        .expect(401);
      const again = await launch(signedInitData(OTHER_USER));
      expect(again.user.telegram_id).toBe(USER);
      expect(again.ceypass).toEqual({ status: 'connected' });
    });

    it('a Telegram account nobody has yet becomes a wallet of the member at once', async () => {
      await firstAccountHoldsTheLink();
      answers.push(signedIn());
      const res = await launch(signedInitData(NEW_TG));
      expect(res.user.telegram_id).toBe(USER);
      expect(res.isRegistered).toBe(true);
      expect(res.ceypass).toEqual({ status: 'connected' });
      expect(await ctx.knex('user').where({ telegram_id: NEW_TG })).toEqual([]);
      expect(
        await ctx
          .knex('member_wallet')
          .where({ telegram_id: NEW_TG })
          .whereNull('closed_at'),
      ).toMatchObject([{ user_id: USER, kind: 'telegram' }]);
      // Found by the wallet next time, CeyPass not asked
      const calls = ceypassCalls;
      expect((await launch(signedInitData(NEW_TG))).user.telegram_id).toBe(
        USER,
      );
      expect(ceypassCalls).toBe(calls);
    });

    it('with sats and payments: still attached, with them', async () => {
      await firstAccountHoldsTheLink();
      await giveData(OTHER_USER);
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 5,
        balance_lkr: '1.00',
      });
      expect(await otherLaunch()).toEqual({ status: 'connected' });
      const [wallet] = await ctx
        .knex('member_wallet')
        .where({ telegram_id: OTHER_USER })
        .whereNull('closed_at');
      expect(wallet.user_id).toBe(USER);
      expect(await ctx.knex('subscription').first()).toMatchObject({
        user_id: USER,
        wallet_id: wallet.id,
      });
    });

    it('names the Telegram account it is used with when this one has a finished KYC', async () => {
      await firstAccountHoldsTheLink();
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ kyc_status: 'IN_REVIEW' });
      expect(await otherLaunch()).toEqual({
        status: 'conflict',
        code: 'ceypass_in_use',
        reason: 'other_telegram',
        telegram_username: 'first_account',
        can_switch: false,
      });
      // Nothing moved
      expect((await member(USER)).ceypass_link_id).toBe(LINK);
      expect(await member(OTHER_USER)).toMatchObject({
        ceypass_link_id: null,
        retired_at: null,
      });
    });

    it('a started but unfinished KYC is not data: still attached', async () => {
      await firstAccountHoldsTheLink();
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ kyc_status: 'IN_PROGRESS' });
      expect(await otherLaunch()).toEqual({ status: 'connected' });
      expect((await member(OTHER_USER)).retired_into).toBe(USER);
    });

    it('no Telegram username on the other member: null', async () => {
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ kyc_status: 'APPROVED' });
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK, tg_username: null });
      expect(await otherLaunch()).toEqual(
        expect.objectContaining({
          reason: 'other_telegram',
          telegram_username: null,
        }),
      );
    });
  });

  describe('Mini App CeyPass gate', () => {
    const bearer = (id = USER) => ({
      Authorization: `Bearer ${ctx.tokenFor(id)}`,
    });

    it('off while CeyPass is not set up: nothing gated, required: false', async () => {
      delete process.env.CEYPASS_CLIENT_ID;
      expect(
        (await http().get('/auth/ceypass').expect(200)).body.required,
      ).toBe(false);
      await http().get('/transaction/list').set(bearer()).expect(200);
    });

    it('off with a client ID but no API key (the login reports ceypass: off)', async () => {
      delete process.env.CEYPASS_API_KEY;
      expect(
        (await http().get('/auth/ceypass').expect(200)).body.required,
      ).toBe(false);
      await http().get('/transaction/list').set(bearer()).expect(200);
      await http().get('/bank-accounts').set(bearer()).expect(200);
    });

    it('a Mini App member without CeyPass may only see who they are, log out and connect', async () => {
      expect(
        (await http().get('/auth/ceypass').expect(200)).body.required,
      ).toBe(true);
      for (const [method, path] of [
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
        .set('Cookie', connect.headers['set-cookie'][0].split(';')[0])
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

    it('still lets a gated member cancel their plan or a sale and read their money, nothing more', async () => {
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
      const saleId = randomUUID();
      await ctx.knex('sell_order').insert({
        id: saleId,
        user_id: USER,
        user_bank_account_id: bank.id,
        status: 'QUOTED',
        sats: 20000,
        fee_basis_points: 100,
        btc_lkr_buying_rate: 21450000,
        gross_lkr: 4290,
        fee_lkr: 43,
        bank_charge_lkr: 30,
        amount_lkr: 4217,
        expires_at: new Date(Date.now() + 60_000),
      });
      await ctx.knex('subscription').insert({
        payhere_sub_id: 'S1',
        user_id: USER,
        package_id: PACKAGE_WEEKLY,
        is_active: true,
      });

      // Money-moving and data-changing routes stay shut
      for (const [method, path, body] of [
        ['post', '/buy/payhere-link', { amount_lkr: 1000 }],
        ['post', '/subscription/payhere-link', { package_id: PACKAGE_WEEKLY }],
        ['post', '/sell/quote', { sats: 20000 }],
        ['post', `/sell/orders/${saleId}/confirm`, {}],
        ['post', `/sell/orders/${saleId}/pay`, {}],
        ['post', '/p2p/send', {}],
        ['post', '/p2p/resolve', { to: 'someone' }],
        ['get', '/bank-accounts', undefined],
      ] as const) {
        const res = await http()
          [method](path)
          .set(bearer())
          .send(body)
          .expect(403);
        expect(res.body).toMatchObject({ code: 'ceypass_required' });
      }
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();

      // Reads of their balance, history, plan and orders
      ctx.p2pBot.request.mockResolvedValueOnce({
        status: 200,
        body: { balance: 1234, limits: {} },
      });
      expect(
        (await http().get('/p2p/me').set(bearer()).expect(200)).body.balance,
      ).toBe(1234);
      await http().get('/transaction/list').set(bearer()).expect(200);
      await http().get('/transaction/dca-summary').set(bearer()).expect(200);
      await http().get('/transaction/bot-history').set(bearer()).expect(200);
      // 404 = no payment yet, past the gate
      await http().get('/transaction/latest').set(bearer()).expect(404);
      await http().get('/subscription/current').set(bearer()).expect(200);
      await http().get('/sell/orders').set(bearer()).expect(200);
      await http().get(`/sell/orders/${saleId}`).set(bearer()).expect(200);
      await http().get(`/buy/orders/${randomUUID()}`).set(bearer()).expect(404);

      // ... and the two cancels
      const sale = await http()
        .post(`/sell/orders/${saleId}/cancel`)
        .set(bearer())
        .expect(200);
      expect(sale.body.status).toBe('EXPIRED');
      // (afterEach restores every spy, test-app's PayHere stub included)
      const payHereCancel = jest
        .spyOn(ctx.app.get(PayHereService), 'cancelSubscription')
        .mockResolvedValue({ status: 1, msg: 'Successfully cancelled' });
      await http().post('/subscription/cancel').set(bearer()).expect(201);
      expect(payHereCancel).toHaveBeenCalledWith('S1');
    });

    it('lets linked Mini App members and web sessions through; KYC keeps its 409', async () => {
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
    it('backfill (migration 20261214000006) marks only web-only CeyPass members not asked yet', async () => {
      const web = randomUUID();
      const asked = randomUUID();
      const retired = randomUUID();
      const noLink = randomUUID();
      await ctx.knex('user').insert([
        {
          id: web,
          account_id: web,
          first_name: 'W',
          ceypass_link_id: 'lnk_web',
        },
        {
          id: asked,
          account_id: asked,
          first_name: 'A',
          ceypass_link_id: 'lnk_asked',
          telegram_question: 'pending',
        },
        {
          id: retired,
          account_id: retired,
          first_name: 'R',
          ceypass_link_id: 'lnk_retired',
          retired_at: new Date(),
          retired_into: USER,
        },
        { id: noLink, account_id: noLink, first_name: 'N' },
      ]);
      // USER has Telegram; OTHER_USER is an old-shape row (id = Telegram ID)
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: 'lnk_tg', telegram_question: null });
      await ctx.knex('user').where({ id: OTHER_USER }).update({
        ceypass_link_id: 'lnk_old',
        telegram_id: null,
        telegram_question: null,
      });

      await ctx.knex.transaction((trx) => backfillQuestion.up(trx));
      const question = async (id: string) =>
        (await member(id)).telegram_question as string | null;
      expect(await question(web)).toBe('pending');
      expect(await question(asked)).toBe('pending');
      expect(await question(retired)).toBeNull();
      expect(await question(noLink)).toBeNull();
      expect(await question(USER)).toBeNull();
      expect(await question(OTHER_USER)).toBeNull();
      // down() is a no-op
      await backfillQuestion.down();
      expect(await question(web)).toBe('pending');
    });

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
      await ctx.app.get(UserService).telegramMemberExists(OTHER_USER),
    ).toBe(false);
  });
});
