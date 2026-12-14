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
import { hashToken } from '../src/modules/auth/session.service';
import { accountIdForTelegramId } from '../src/modules/user/member-id';
import { webAccountIdFor } from '../src/modules/member-wallet/wallet.controller';
import { CeyPassSwitchoverService } from '../src/modules/auth/ceypass-switchover.service';
import { ceypassWebScopes } from '../src/modules/auth/ceypass-oidc.service';

type BotCall = [string, string, { kind: string; userId?: string }, unknown];

interface WalletRow {
  id: string;
  user_id: string;
  kind: 'telegram' | 'web';
  telegram_id: string | null;
  app_account_id: string | null;
  closed_at: Date | null;
  last_used_at?: Date | null;
}

const PROFILE = {
  first_name: 'Nimal',
  last_name: 'Perera',
  email: 'nimal@example.com',
  phone: '0771234567',
  address: 'No.1, Galle Road',
  city: 'Colombo',
  country: 'Sri Lanka',
};

describe('Multi-wallet: one member, several wallets (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const botCalls = (path: string) =>
    (ctx.p2pBot.request.mock.calls as BotCall[]).filter((c) => c[1] === path);
  const openWallets = (userId: string) =>
    ctx
      .knex<WalletRow>('member_wallet')
      .where({ user_id: userId })
      .whereNull('closed_at')
      .orderBy('created_at');

  /** A session of `kind` for the member; its Bearer token */
  const sessionFor = async (
    userId: string,
    kind: 'web' | 'miniapp' = 'web',
    walletId: string | null = null,
  ): Promise<string> => {
    const token = createHash('sha256')
      .update(`mw:${userId}:${kind}:${randomUUID()}`)
      .digest('base64url');
    const day = 24 * 60 * 60 * 1000;
    await ctx.knex('user_session').insert({
      user_id: userId,
      token_hash: hashToken(token),
      kind,
      wallet_id: walletId,
      idle_expires_at: new Date(Date.now() + day),
      absolute_expires_at: new Date(Date.now() + 7 * day),
    });
    return token;
  };
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  /** A member who joined on the web (v4 id, no Telegram, no wallet yet) */
  const webMember = async (extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await ctx.knex('user').insert({
      id,
      account_id: id,
      ceypass_link_id: `lnk_${id.replace(/-/g, '').slice(0, 16)}`,
      kyc_status: 'APPROVED',
      kyc_full_name: 'Nimal Perera',
      ...PROFILE,
      ...extra,
    });
    return id;
  };
  const telegramWallet = async (
    userId: string,
    telegramId: string,
    lastUsed?: Date,
  ) => {
    const [row] = await ctx
      .knex<WalletRow>('member_wallet')
      .insert({
        user_id: userId,
        kind: 'telegram',
        telegram_id: telegramId,
        last_used_at: lastUsed ?? null,
      })
      .returning('*');
    return row;
  };

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    await resetData(ctx);
    ctx.p2pBot.isConfigured.mockReturnValue(true);
    ctx.p2pBot.request.mockReset();
    ctx.p2pBot.request.mockResolvedValue({
      status: 200,
      body: { balance: 0 },
    });
  });

  describe('a web member without a wallet', () => {
    it('is told to set one up, and every money action answers 409 wallet_required', async () => {
      const id = await webMember();
      const token = await sessionFor(id);

      const me = await http().get('/user/me').set(bearer(token)).expect(200);
      expect(me.body).toMatchObject({ wallet_status: 'none', wallet: null });
      expect(
        (await http().get('/wallets').set(bearer(token)).expect(200)).body,
      ).toEqual({ wallets: [], selected_wallet_id: null });

      const refused = [
        await http().get('/p2p/me').set(bearer(token)),
        await http()
          .post('/buy/payhere-link')
          .set(bearer(token))
          .send({ amount_lkr: 5000 }),
        await http()
          .post('/subscription/payhere-link')
          .set(bearer(token))
          .send({ package_id: PACKAGE_WEEKLY }),
      ];
      for (const res of refused) {
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'wallet_required' });
      }
      // Nothing was made on the bot, nothing stored
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
      expect(await ctx.knex('buy_order').where({ user_id: id })).toEqual([]);

      // Reads show an empty wallet, without asking the bot
      const summary = await http()
        .get('/transaction/dca-summary')
        .set(bearer(token))
        .expect(200);
      expect(summary.body).toMatchObject({
        total_balance: 0,
        balance_available: false,
      });
      const history = await http()
        .get('/transaction/bot-history')
        .set(bearer(token))
        .expect(200);
      expect(history.body).toMatchObject({ success: true, transactions: [] });
      expect(ctx.bitcoinDeepa.getUserBalance).not.toHaveBeenCalled();
      expect(ctx.bitcoinDeepa.getUserTransactions).not.toHaveBeenCalled();
    });

    it('"Use a web wallet" makes it on the bot and selects it; asking again gives the same one', async () => {
      const id = await webMember();
      const token = await sessionFor(id);
      ctx.p2pBot.request.mockResolvedValue({
        status: 201,
        body: { account_id: id, created: true },
      });
      const first = await http()
        .post('/wallets/web')
        .set(bearer(token))
        .expect(200);
      // Named by their own (v4) account ID, as before
      expect(botCalls('/api/v1/wallet')).toEqual([
        [
          'POST',
          '/api/v1/wallet',
          { kind: 'user', userId: id },
          {},
          expect.any(Number),
        ],
      ]);
      const [wallet] = await openWallets(id);
      expect(wallet).toMatchObject({ kind: 'web', app_account_id: id });
      expect(first.body).toEqual({
        wallets: [
          { id: wallet.id, kind: 'web', label: 'Web wallet', selected: true },
        ],
        selected_wallet_id: wallet.id,
      });

      const again = await http()
        .post('/wallets/web')
        .set(bearer(token))
        .expect(200);
      expect(again.body.selected_wallet_id).toBe(wallet.id);
      expect(await openWallets(id)).toHaveLength(1);

      const me = await http().get('/user/me').set(bearer(token)).expect(200);
      expect(me.body).toMatchObject({
        wallet_status: 'ready',
        wallet: { id: wallet.id, kind: 'web', label: 'Web wallet' },
      });
      // Money actions work now, from that wallet
      ctx.p2pBot.request.mockResolvedValue({ status: 200, body: {} });
      await http().get('/p2p/me').set(bearer(token)).expect(200);
      expect(botCalls('/api/v1/p2p/me')[0][2]).toEqual({
        kind: 'user',
        userId: id,
      });
    });

    it('a bot that will not make it: 503 wallet_unavailable, nothing stored', async () => {
      const id = await webMember();
      const token = await sessionFor(id);
      ctx.p2pBot.request.mockResolvedValue({
        status: 404,
        body: { code: 'not_found', message: 'x' },
      });
      const res = await http()
        .post('/wallets/web')
        .set(bearer(token))
        .expect(503);
      expect(res.body).toMatchObject({ code: 'wallet_unavailable' });
      expect(await openWallets(id)).toEqual([]);
    });

    it('a Telegram member asking for a web wallet gets one with its own v4 account ID', async () => {
      const token = await sessionFor(USER);
      const accountId = webAccountIdFor(USER);
      expect(accountId[14]).toBe('4'); // never a Telegram (v5) account ID
      expect(webAccountIdFor(USER)).toBe(accountId); // the same every time
      await http().post('/wallets/web').set(bearer(token)).expect(200);
      expect(botCalls('/api/v1/wallet')[0][2]).toEqual({
        kind: 'user',
        userId: accountId,
      });
      const wallets = await openWallets(USER);
      expect(wallets.map((w) => w.kind).sort()).toEqual(['telegram', 'web']);
    });

    it('the Mini App never switches or makes a web wallet (400 web_only)', async () => {
      const token = await sessionFor(USER, 'miniapp');
      const [own] = await openWallets(USER).then(async (rows) =>
        rows.length ? rows : [await telegramWallet(USER, USER)],
      );
      for (const res of [
        await http()
          .post('/wallets/select')
          .set(bearer(token))
          .send({ wallet_id: own.id }),
        await http().post('/wallets/web').set(bearer(token)),
      ]) {
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: 'web_only' });
      }
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
    });
  });

  describe('switching on the web', () => {
    it('defaults to the most recently used Telegram wallet, then follows the choice', async () => {
      const id = await webMember();
      const older = await telegramWallet(id, '100000021', new Date(2026, 0, 1));
      const recent = await telegramWallet(id, '100000022', new Date());
      const [web] = await ctx
        .knex<WalletRow>('member_wallet')
        .insert({ user_id: id, kind: 'web', app_account_id: id })
        .returning('*');
      const token = await sessionFor(id);

      const list = await http().get('/wallets').set(bearer(token)).expect(200);
      expect(list.body.selected_wallet_id).toBe(recent.id);
      expect(list.body.wallets).toHaveLength(3);

      // The balance read is the selected wallet's, as the bot names it
      await http().get('/p2p/me').set(bearer(token)).expect(200);
      expect(botCalls('/api/v1/p2p/me').at(-1)?.[2]).toEqual({
        kind: 'user',
        userId: accountIdForTelegramId('100000022'),
      });

      await http()
        .post('/wallets/select')
        .set(bearer(token))
        .send({ wallet_id: older.id })
        .expect(200);
      await http().get('/p2p/me').set(bearer(token)).expect(200);
      expect(botCalls('/api/v1/p2p/me').at(-1)?.[2]).toEqual({
        kind: 'user',
        userId: accountIdForTelegramId('100000021'),
      });

      // A one-time buy pays into the selected wallet
      await http()
        .post('/wallets/select')
        .set(bearer(token))
        .send({ wallet_id: web.id })
        .expect(200);
      const buy = await http()
        .post('/buy/payhere-link')
        .set(bearer(token))
        .send({ amount_lkr: 5000 })
        .expect(201);
      const order = await ctx
        .knex('buy_order')
        .where({ order_id: buy.body.order_id })
        .first();
      expect(order).toMatchObject({ user_id: id, wallet_id: web.id });

      // A plan is bound to the wallet it was bought for
      await http()
        .post('/wallets/select')
        .set(bearer(token))
        .send({ wallet_id: recent.id })
        .expect(200);
      const plan = await http()
        .post('/subscription/payhere-link')
        .set(bearer(token))
        .send({ package_id: PACKAGE_WEEKLY })
        .expect(201);
      const planOrder = new URL(plan.body.link as string).searchParams.get(
        'order_id',
      );
      expect(
        await ctx.knex('buy_order').where({ order_id: planOrder }).first(),
      ).toMatchObject({ wallet_id: recent.id });
    });

    it("never selects another member's wallet, or a closed one (404)", async () => {
      const id = await webMember();
      const token = await sessionFor(id);
      const foreign = await telegramWallet(OTHER_USER, OTHER_USER);
      const closed = await telegramWallet(id, '100000031');
      await ctx
        .knex('member_wallet')
        .where({ id: closed.id })
        .update({ closed_at: new Date() });
      for (const walletId of [foreign.id, closed.id, randomUUID()]) {
        const res = await http()
          .post('/wallets/select')
          .set(bearer(token))
          .send({ wallet_id: walletId })
          .expect(404);
        expect(res.body).toMatchObject({ code: 'wallet_not_found' });
      }
      await http()
        .post('/wallets/select')
        .set(bearer(token))
        .send({ wallet_id: 'not-a-uuid' })
        .expect(400);
      // A session pointing at another member's wallet (never written by us)
      // is ignored: the member's own default
      const sneaky = await sessionFor(id, 'web', foreign.id);
      const me = await http().get('/user/me').set(bearer(sneaky)).expect(200);
      expect(me.body).toMatchObject({ wallet_status: 'none', wallet: null });
    });

    it('limits stay per member: buys into two wallets share one daily limit', async () => {
      const id = await webMember();
      const a = await telegramWallet(id, '100000041', new Date());
      const b = await telegramWallet(id, '100000042');
      const token = await sessionFor(id);
      const buy = () =>
        http()
          .post('/buy/payhere-link')
          .set(bearer(token))
          .send({ amount_lkr: 100_000 }); // BUY_MAX_LKR; daily 250,000
      await buy().expect(201); // into a (the default)
      await http()
        .post('/wallets/select')
        .set(bearer(token))
        .send({ wallet_id: b.id })
        .expect(200);
      await buy().expect(201); // into b
      await buy().expect(400); // 300,000 today across both
      const orders = await ctx
        .knex<{ user_id: string; wallet_id: string | null }>('buy_order')
        .where({ user_id: id })
        .orderBy('created_at')
        .select('wallet_id');
      expect(orders.map((o) => o.wallet_id)).toEqual([a.id, b.id]);
    });
  });

  describe('Mini App sessions', () => {
    it('work with the wallet they were opened from, whatever the web selected', async () => {
      const id = await webMember();
      const tg = await telegramWallet(id, '100000051');
      await ctx
        .knex('member_wallet')
        .insert({ user_id: id, kind: 'web', app_account_id: id });
      const token = await sessionFor(id, 'miniapp', tg.id);
      await ctx.knex('user').where({ id }).update({ ceypass_state: null });
      await http().get('/p2p/me').set(bearer(token)).expect(200);
      expect(botCalls('/api/v1/p2p/me')[0][2]).toEqual({
        kind: 'user',
        userId: accountIdForTelegramId('100000051'),
      });
    });

    it('sessions from before (no wallet) keep the member wallet, as before', async () => {
      await http()
        .get('/p2p/me')
        .set(bearer(ctx.tokenFor(USER)))
        .expect(200);
      expect(botCalls('/api/v1/p2p/me')[0][2]).toEqual({
        kind: 'user',
        userId: USER,
      });
    });
  });

  describe('Case A: Telegram accounts CeyPass shares (scope telegram)', () => {
    const env = process.env.CEYPASS_TELEGRAM_SCOPE;
    afterEach(() => {
      if (env === undefined) delete process.env.CEYPASS_TELEGRAM_SCOPE;
      else process.env.CEYPASS_TELEGRAM_SCOPE = env;
    });

    it('asks for the scope only when CEYPASS_TELEGRAM_SCOPE=on', () => {
      delete process.env.CEYPASS_TELEGRAM_SCOPE;
      expect(ceypassWebScopes()).not.toContain('telegram');
      process.env.CEYPASS_TELEGRAM_SCOPE = 'on';
      expect(ceypassWebScopes()).toContain('telegram');
    });

    it('attaches an empty Telegram member, never one holding data, and a bot-only wallet only if the bot has it', async () => {
      const id = await webMember();
      // OTHER_USER: holds nothing (balance 0, no KYC) → retired into `id`
      // USER: approved KYC → data, left alone
      ctx.bitcoinDeepa.getUserBalance.mockImplementation((who: string) =>
        Promise.resolve(
          who === '100000061'
            ? { success: true, balance: 1200, balance_lkr: '1.00' }
            : who === '100000062'
              ? { success: false, message: 'Not found' }
              : { success: true, balance: 0, balance_lkr: '0.00' },
        ),
      );
      const attached = await ctx.app
        .get(CeyPassSwitchoverService)
        .attachLinkedTelegrams(id, [
          { id: OTHER_USER, username: 'other' },
          { id: USER, username: 'user' },
          { id: '100000061', username: 'botonly' },
          { id: '100000062', username: null },
        ]);
      expect(attached).toBe(2);

      expect(
        await ctx.knex('user').where({ id: OTHER_USER }).first(),
      ).toMatchObject({ retired_into: id, telegram_id: null });
      expect(await ctx.knex('user').where({ id: USER }).first()).toMatchObject({
        retired_at: null,
        telegram_id: USER,
      });
      const wallets = await openWallets(id);
      expect(wallets.map((w) => w.telegram_id).sort()).toEqual([
        OTHER_USER,
        '100000061',
      ]);
      // The member had no Telegram: the first attached one is theirs now
      expect((await ctx.knex('user').where({ id }).first()).telegram_id).toBe(
        OTHER_USER,
      );

      // Again: nothing more to do
      expect(
        await ctx.app
          .get(CeyPassSwitchoverService)
          .attachLinkedTelegrams(id, [{ id: OTHER_USER, username: null }]),
      ).toBe(0);
    });
  });
});
