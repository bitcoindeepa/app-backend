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
import { MemberWalletService } from '../src/modules/member-wallet/member-wallet.service';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

type BotCall = [string, string, { kind: string; userId?: string }, unknown];

interface WalletRow {
  id: string;
  user_id: string;
  kind: 'telegram' | 'web';
  telegram_id: string | null;
  app_account_id: string | null;
  closed_at: Date | null;
}

const PROFILE = {
  first_name: 'Test',
  last_name: 'Member',
  email: 'member@example.com',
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
  /** A web tab showing this wallet */
  const tab = (token: string, walletId: string) => ({
    ...bearer(token),
    'X-Wallet-Id': walletId,
  });

  /** A member who joined on the web (v4 id, no Telegram, no wallet yet) */
  const webMember = async (extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await ctx.knex('user').insert({
      id,
      account_id: id,
      ceypass_link_id: `lnk_${id.replace(/-/g, '').slice(0, 16)}`,
      kyc_status: 'APPROVED',
      kyc_full_name: 'Test Member',
      ...PROFILE,
      ...extra,
    });
    return id;
  };
  const telegramWallet = async (userId: string, telegramId: string) => {
    const [row] = await ctx
      .knex<WalletRow>('member_wallet')
      .insert({ user_id: userId, kind: 'telegram', telegram_id: telegramId })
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

    it('"Use a web wallet" makes it on the bot and answers it selected; asking again gives the same one', async () => {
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
          {
            id: wallet.id,
            kind: 'web',
            label: 'Web wallet',
            selected: true,
            primary: true,
          },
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
      ctx.p2pBot.request.mockResolvedValue({
        status: 200,
        body: { telegram_id: 0, balance: 0 },
      });
      const p2pMe = await http().get('/p2p/me').set(bearer(token)).expect(200);
      expect(botCalls('/api/v1/p2p/me')[0][2]).toEqual({
        kind: 'user',
        userId: id,
      });
      // The bot's 0 (no Telegram account) is null here
      expect(p2pMe.body).toEqual({ telegram_id: null, balance: 0 });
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

    it('the Mini App can add one too, and lists it next to its Telegram wallet', async () => {
      const token = await sessionFor(USER, 'miniapp');
      const res = await http()
        .post('/wallets/web')
        .set(bearer(token))
        .expect(200);
      const { wallets, selected_wallet_id } = res.body as {
        wallets: { id: string; kind: string }[];
        selected_wallet_id: string;
      };
      expect(wallets.map((w) => w.kind).sort()).toEqual(['telegram', 'web']);
      expect(wallets.find((w) => w.id === selected_wallet_id)?.kind).toBe(
        'web',
      );
    });
  });

  describe('picking a wallet on the web: each tab names its own (X-Wallet-Id)', () => {
    it('without a header the first wallet; the header picks one; two tabs never move each other', async () => {
      const id = await webMember();
      const a = await telegramWallet(id, '100000021');
      const b = await telegramWallet(id, '100000022');
      const [web] = await ctx
        .knex<WalletRow>('member_wallet')
        .insert({ user_id: id, kind: 'web', app_account_id: id })
        .returning('*');
      const token = await sessionFor(id);
      const botUserOfLastMe = () => botCalls('/api/v1/p2p/me').at(-1)?.[2];

      // No header: the member's first wallet
      const list = await http().get('/wallets').set(bearer(token)).expect(200);
      expect(list.body.selected_wallet_id).toBe(a.id);
      expect(list.body.wallets).toHaveLength(3);
      // Old records (no wallet) belong to the web member's own web wallet
      expect(
        list.body.wallets
          .filter((w: { primary: boolean }) => w.primary)
          .map((w: { id: string }) => w.id),
      ).toEqual([web.id]);
      await http().get('/p2p/me').set(bearer(token)).expect(200);
      expect(botUserOfLastMe()).toEqual({
        kind: 'user',
        userId: accountIdForTelegramId('100000021'),
      });

      // Two tabs of one session, each on its own wallet, back and forth
      for (const [walletId, botUser] of [
        [b.id, accountIdForTelegramId('100000022')],
        [a.id, accountIdForTelegramId('100000021')],
        [b.id, accountIdForTelegramId('100000022')],
        [web.id, id],
      ]) {
        await http().get('/p2p/me').set(tab(token, walletId)).expect(200);
        expect(botUserOfLastMe()).toEqual({ kind: 'user', userId: botUser });
      }
      const me = await http().get('/user/me').set(tab(token, b.id)).expect(200);
      expect(me.body.wallet).toEqual({
        id: b.id,
        kind: 'telegram',
        label: 'Telegram',
      });
      // (any letter case)
      const picked = await http()
        .get('/wallets')
        .set(tab(token, b.id.toUpperCase()))
        .expect(200);
      expect(picked.body.selected_wallet_id).toBe(b.id);

      // A one-time buy pays into the tab's wallet; a plan is bound to its own
      const buy = await http()
        .post('/buy/payhere-link')
        .set(tab(token, web.id))
        .send({ amount_lkr: 5000 })
        .expect(201);
      expect(
        await ctx
          .knex('buy_order')
          .where({ order_id: buy.body.order_id })
          .first(),
      ).toMatchObject({ user_id: id, wallet_id: web.id });
      const plan = await http()
        .post('/subscription/payhere-link')
        .set(tab(token, b.id))
        .send({ package_id: PACKAGE_WEEKLY })
        .expect(201);
      const planOrder = new URL(plan.body.link as string).searchParams.get(
        'order_id',
      );
      expect(
        await ctx.knex('buy_order').where({ order_id: planOrder }).first(),
      ).toMatchObject({ wallet_id: b.id });

      // Nothing about the pick is stored on the session
      expect(
        (await ctx.knex('user_session').where({ user_id: id }).first())
          .wallet_id,
      ).toBeNull();
    });

    it('the browser may send the header (CORS preflight allows it)', async () => {
      const res = await http()
        .options('/wallets')
        .set('Origin', 'https://app.example.test')
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', 'authorization,x-wallet-id')
        .expect(204);
      expect(
        String(res.headers['access-control-allow-headers']).toLowerCase(),
      ).toContain('x-wallet-id');
    });

    it("a header naming another member's wallet, a closed one, or no wallet: 404, nothing done", async () => {
      const id = await webMember();
      await telegramWallet(id, '100000031');
      const token = await sessionFor(id);
      const foreign = await telegramWallet(OTHER_USER, OTHER_USER);
      const closed = await telegramWallet(id, '100000032');
      await ctx
        .knex('member_wallet')
        .where({ id: closed.id })
        .update({ closed_at: new Date() });
      for (const walletId of [foreign.id, closed.id, randomUUID(), 'nope']) {
        for (const res of [
          await http().get('/wallets').set(tab(token, walletId)),
          await http().get('/p2p/me').set(tab(token, walletId)),
          await http()
            .post('/buy/payhere-link')
            .set(tab(token, walletId))
            .send({ amount_lkr: 5000 }),
        ]) {
          expect([res.status, res.body.code]).toEqual([
            404,
            'wallet_not_found',
          ]);
        }
      }
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
      expect(await ctx.knex('buy_order').where({ user_id: id })).toEqual([]);
    });

    it('a session row naming a wallet means nothing on the web (each tab names its own)', async () => {
      const id = await webMember();
      const foreign = await telegramWallet(OTHER_USER, OTHER_USER);
      const sneaky = await sessionFor(id, 'web', foreign.id);
      const me = await http().get('/user/me').set(bearer(sneaky)).expect(200);
      expect(me.body).toMatchObject({ wallet_status: 'none', wallet: null });
    });

    it('opening the Mini App from another Telegram account moves no web tab', async () => {
      const id = await webMember();
      const first = await telegramWallet(id, '100000033');
      const second = await telegramWallet(id, '100000034');
      const token = await sessionFor(id);
      const miniApp = await sessionFor(id, 'miniapp', second.id);
      await ctx.knex('user').where({ id }).update({ ceypass_state: null });

      await http().get('/p2p/me').set(bearer(miniApp)).expect(200);
      expect(botCalls('/api/v1/p2p/me').at(-1)?.[2]).toEqual({
        kind: 'user',
        userId: accountIdForTelegramId('100000034'),
      });
      const list = await http().get('/wallets').set(bearer(token)).expect(200);
      expect(list.body.selected_wallet_id).toBe(first.id);
    });

    it('limits stay per member: buys into two wallets share one daily limit', async () => {
      const id = await webMember();
      const a = await telegramWallet(id, '100000041');
      const b = await telegramWallet(id, '100000042');
      const token = await sessionFor(id);
      const buy = (walletId: string) =>
        http()
          .post('/buy/payhere-link')
          .set(tab(token, walletId))
          .send({ amount_lkr: 100_000 }); // BUY_MAX_LKR; daily 250,000
      await buy(a.id).expect(201);
      await buy(b.id).expect(201);
      await buy(b.id).expect(400); // 300,000 today across both
      const orders = await ctx
        .knex<{ user_id: string; wallet_id: string | null }>('buy_order')
        .where({ user_id: id })
        .orderBy('created_at')
        .select('wallet_id');
      expect(orders.map((o) => o.wallet_id)).toEqual([a.id, b.id]);
    });
  });

  describe('Mini App sessions', () => {
    it("work with the wallet they were opened from, or the web wallet when named; never another Telegram account's", async () => {
      const id = await webMember();
      const tg = await telegramWallet(id, '100000051');
      const [web] = await ctx
        .knex<WalletRow>('member_wallet')
        .insert({ user_id: id, kind: 'web', app_account_id: id })
        .returning('*');
      const token = await sessionFor(id, 'miniapp', tg.id);
      await ctx
        .knex('user')
        .where({ id })
        .update({ ceypass_state: null, telegram_id: '100000051' });
      await http().get('/p2p/me').set(bearer(token)).expect(200);
      // Naming its own wallet is fine
      await http().get('/p2p/me').set(tab(token, tg.id)).expect(200);
      expect(botCalls('/api/v1/p2p/me').map((c) => c[2])).toEqual([
        { kind: 'user', userId: accountIdForTelegramId('100000051') },
        { kind: 'user', userId: accountIdForTelegramId('100000051') },
      ]);
      const buy = await http()
        .post('/buy/payhere-link')
        .set(bearer(token))
        .send({ amount_lkr: 5000 })
        .expect(201);
      expect(
        await ctx
          .knex('buy_order')
          .where({ order_id: buy.body.order_id })
          .first(),
      ).toMatchObject({ wallet_id: tg.id });

      // The web wallet, named: read, and bought into; never spent from here
      const spend = await http()
        .post('/p2p/send')
        .set(tab(token, web.id))
        .send({
          to_telegram_id: Number(OTHER_USER),
          amount: 5,
          idempotency_key: randomUUID(),
        })
        .expect(400);
      expect(spend.body.code).toBe('web_only');
      ctx.p2pBot.request.mockClear();
      await http().get('/p2p/me').set(tab(token, web.id)).expect(200);
      expect(botCalls('/api/v1/p2p/me')[0][2]).toEqual({
        kind: 'user',
        userId: id,
      });
      const webBuy = await http()
        .post('/buy/payhere-link')
        .set(tab(token, web.id))
        .send({ amount_lkr: 5000 })
        .expect(201);
      expect(
        await ctx
          .knex('buy_order')
          .where({ order_id: webBuy.body.order_id })
          .first(),
      ).toMatchObject({ wallet_id: web.id });

      // Another Telegram account of theirs, or another member's: unknown here
      const second = await telegramWallet(id, '100000052');
      const foreign = await telegramWallet(OTHER_USER, OTHER_USER);
      ctx.p2pBot.request.mockClear();
      for (const other of [second, foreign]) {
        const res = await http().get('/p2p/me').set(tab(token, other.id));
        expect([res.status, res.body.code]).toEqual([404, 'wallet_not_found']);
      }
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
      const list = await http().get('/wallets').set(bearer(token)).expect(200);
      expect(
        (list.body.wallets as { id: string }[]).map((w) => w.id).sort(),
      ).toEqual([tg.id, web.id].sort());
      expect(list.body.selected_wallet_id).toBe(tg.id);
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

  describe('only routes that use a wallet look one up', () => {
    it('prices, KYC and the rest never read member_wallet', async () => {
      const id = await webMember();
      await telegramWallet(id, '100000061');
      const token = await sessionFor(id);
      const forRequest = jest.spyOn(
        ctx.app.get(MemberWalletService),
        'forRequest',
      );
      try {
        await http().get('/buy/price').set(bearer(token));
        await http().get('/subscription/current').set(bearer(token));
        expect(forRequest).not.toHaveBeenCalled();
        await http().get('/p2p/me').set(bearer(token)).expect(200);
        expect(forRequest).toHaveBeenCalledTimes(1);
      } finally {
        forRequest.mockRestore();
      }
    });
  });

  describe('history per wallet', () => {
    it("lists, and dates the latest charge, from the request's wallet only; records without one are the primary wallet's", async () => {
      // USER's primary wallet is their own Telegram account's
      const own = await telegramWallet(USER, USER);
      const second = await telegramWallet(USER, '100000091');
      const token = await sessionFor(USER);
      const ago = (minutes: number) =>
        ctx.knex.raw(`now() - interval '${minutes} minutes'`);
      await ctx.knex('subscription').insert({
        payhere_sub_id: 'S-OWN',
        user_id: USER,
        package_id: PACKAGE_WEEKLY,
        is_active: true,
        wallet_id: own.id,
      });
      await ctx.knex('transaction').insert([
        {
          payhere_pay_id: 'P-OLD',
          user_id: USER,
          status: 'SUCCESS',
          payhere_sub_id: 'S-OWN',
          created_at: ago(30),
        },
        {
          payhere_pay_id: 'P-OWN',
          user_id: USER,
          status: 'SUCCESS',
          payhere_sub_id: 'S-OWN',
          wallet_id: own.id,
          created_at: ago(20),
        },
        {
          payhere_pay_id: 'P-SECOND',
          user_id: USER,
          status: 'SUCCESS',
          wallet_id: second.id,
          created_at: ago(10),
        },
      ]);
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
      const sale = randomUUID();
      await ctx.knex('sell_order').insert({
        id: sale,
        user_id: USER,
        user_bank_account_id: bank.id,
        wallet_id: second.id,
        status: 'PAYOUT_PENDING',
        sats: 20000,
        fee_basis_points: 100,
        btc_lkr_buying_rate: 21450000,
        gross_lkr: 4290,
        fee_lkr: 43,
        bank_charge_lkr: 30,
        amount_lkr: 4217,
        expires_at: new Date(Date.now() + 60_000),
      });
      const ids = async (headers: Record<string, string> = bearer(token)) => {
        const res = await http()
          .get('/transaction/list')
          .set(headers)
          .expect(200);
        return (
          res.body.transactions as {
            type: string;
            payhere_pay_id?: string;
            sell_order?: { id: string };
          }[]
        ).map((t) => t.payhere_pay_id ?? t.sell_order?.id);
      };

      expect(await ids()).toEqual(['P-OWN', 'P-OLD']);
      const latest = await http()
        .get('/transaction/latest')
        .set(bearer(token))
        .expect(200);
      expect(latest.body.payhere_pay_id).toBe('P-OWN');

      // A tab on the other wallet
      expect(await ids(tab(token, second.id))).toEqual([sale, 'P-SECOND']);
      // The plan pays into the other wallet
      await http()
        .get('/transaction/latest')
        .set(tab(token, second.id))
        .expect(404);
      // Its last reward is its own charge, from a tab on either wallet
      const lastReward = async (headers: Record<string, string>) =>
        (await http().get('/subscription/current').set(headers).expect(200))
          .body.last_reward_at as string;
      const [ownCharge] = await ctx
        .knex('transaction')
        .where('payhere_pay_id', 'P-OWN')
        .select('created_at');
      const want = new Date(ownCharge.created_at).toISOString();
      expect(await lastReward(bearer(token))).toBe(want);
      expect(await lastReward(tab(token, second.id))).toBe(want);

      // /sell/orders lists every wallet's sales, each saying whose it is
      const orders = await http()
        .get('/sell/orders')
        .set(bearer(token))
        .expect(200);
      expect(orders.body).toEqual([
        expect.objectContaining({ id: sale, walletId: second.id }),
      ]);
      // The Mini App opened from their own Telegram account sees its wallet
      expect(await ids(bearer(ctx.tokenFor(USER)))).toEqual(['P-OWN', 'P-OLD']);
    });

    it('a web member without a wallet has an empty history', async () => {
      const id = await webMember();
      const token = await sessionFor(id);
      const res = await http()
        .get('/transaction/list')
        .set(bearer(token))
        .expect(200);
      expect(res.body).toMatchObject({ transactions: [], total_count: 0 });
      await http().get('/transaction/latest').set(bearer(token)).expect(404);
    });
  });

  describe('Telegram accounts CeyPass shares (scope telegram): offered, added only when chosen', () => {
    it('the browser sign-in asks for the scope, once', () => {
      expect(ceypassWebScopes().filter((s) => s === 'telegram')).toEqual([
        'telegram',
      ]);
    });

    it('offers an empty Telegram member and a wallet the bot has, never one holding data, and changes nothing', async () => {
      const dm = jest
        .spyOn(ctx.app.get(TelegramLoggerService), 'notifyTelegram')
        .mockResolvedValue(true);
      const id = await webMember();
      // OTHER_USER: holds nothing (balance 0, no KYC): offered
      // USER: approved KYC → data: not offered
      // 100000061: only the bot has it, empty: offered; 100000062: nobody
      // has it; 100000063: only the bot has it, with sats: open in Telegram
      ctx.bitcoinDeepa.getUserBalance.mockImplementation((who: string) =>
        Promise.resolve(
          who === '100000063'
            ? { success: true, balance: 1200, balance_lkr: '1.00' }
            : who === '100000062'
              ? { success: false, message: 'Not found' }
              : { success: true, balance: 0, balance_lkr: '0.00' },
        ),
      );
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      const linked = [
        { id: OTHER_USER, username: 'other' },
        { id: USER, username: 'user' },
        { id: '100000061', username: 'botonly' },
        { id: '100000062', username: null },
        { id: '100000063', username: 'botsats' },
      ];
      expect(await switchover.offersFor(id, linked)).toEqual({
        offers: [
          { id: OTHER_USER, username: 'other' },
          { id: '100000061', username: 'botonly' },
        ],
        inTelegram: [{ id: '100000063', username: 'botsats' }],
        complete: true,
      });
      // Nothing changed, nobody was told
      expect(await openWallets(id)).toEqual([]);
      expect(
        await ctx.knex('user').where({ id: OTHER_USER }).first(),
      ).toMatchObject({ retired_at: null, telegram_id: OTHER_USER });
      expect(dm).not.toHaveBeenCalled();

      // They add both
      expect(await switchover.attachOffered(id, linked[0])).toBe(true);
      expect(await switchover.attachOffered(id, linked[2])).toBe(true);
      // Never one holding data, nor a bot wallet with sats, even when asked
      expect(await switchover.attachOffered(id, linked[1])).toBe(false);
      expect(await switchover.attachOffered(id, linked[4])).toBe(false);
      expect(dm.mock.calls.map(([to]) => to).sort()).toEqual(
        [OTHER_USER, '100000061'].sort(),
      );
      expect(dm.mock.calls[0][1]).toMatch(
        /added to your Bitcoin Deepa web account/,
      );
      expect(
        await ctx.knex('user').where({ id: OTHER_USER }).first(),
      ).toMatchObject({ retired_into: id, telegram_id: null });
      expect(await ctx.knex('user').where({ id: USER }).first()).toMatchObject({
        retired_at: null,
        telegram_id: USER,
      });
      expect((await openWallets(id)).map((w) => w.telegram_id).sort()).toEqual(
        [OTHER_USER, '100000061'].sort(),
      );
      // The member had no Telegram: the first one added is theirs now
      expect((await ctx.knex('user').where({ id }).first()).telegram_id).toBe(
        OTHER_USER,
      );

      // Theirs now: not offered again, and adding again does nothing
      dm.mockClear();
      expect((await switchover.offersFor(id, linked)).offers).toEqual([]);
      expect(await switchover.attachOffered(id, linked[0])).toBe(false);
      expect(dm).not.toHaveBeenCalled();
      dm.mockRestore();
    });

    it('asks the bot about every account at once, and waits at most 3 s in all', async () => {
      const id = await webMember();
      const later = <T>(ms: number, value: T) =>
        new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
      const has = { success: true, balance: 0, balance_lkr: '0.00' };
      // Three bot-only wallets answering in 700 ms each, and one that only
      // answers after the limit
      ctx.bitcoinDeepa.getUserBalance.mockImplementation((who: string) =>
        who === '100000074' ? later(5000, has) : later(700, has),
      );
      const started = Date.now();
      const { offers, inTelegram, complete } = await ctx.app
        .get(CeyPassSwitchoverService)
        .offersFor(id, [
          { id: '100000071', username: null },
          { id: '100000072', username: null },
          { id: '100000073', username: null },
          { id: '100000074', username: null },
        ]);
      const took = Date.now() - started;
      // One after another it would be 2.1 s for the three, and 2 s more for
      // the slow one: together it is the 3 s limit
      expect(took).toBeGreaterThanOrEqual(2900);
      expect(took).toBeLessThan(4000);
      expect(offers.map((o) => o.id)).toEqual([
        '100000071',
        '100000072',
        '100000073',
      ]);
      // The slow one may have a wallet: not a final answer, and only its own
      // Mini App launch adds it
      expect(inTelegram.map((o) => o.id)).toEqual(['100000074']);
      expect(complete).toBe(false);
    }, 15_000);
  });

  describe('folding an empty member whose CeyPass link is dead', () => {
    it("attaches it even when the dead link was another CeyPass account's: it holds nothing to keep", async () => {
      // M: a member with Telegram, holding CeyPass link `lnk_m`
      const m = await webMember({ ceypass_link_id: 'lnk_m_account' });
      await ctx
        .knex('user')
        .where({ id: m })
        .update({ telegram_id: '100000095' });
      await telegramWallet(m, '100000095');
      // T: OTHER_USER, empty, whose link to another CeyPass account is dead
      await ctx.knex('user').where({ id: OTHER_USER }).update({
        ceypass_link_id: 'lnk_other_account',
        ceypass_state: 'needs_reconnect',
      });
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 0,
        balance_lkr: '0.00',
      });
      const switchover = ctx.app.get(CeyPassSwitchoverService);

      // Held data (approved KYC) is never folded, dead link or not
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ kyc_status: 'APPROVED' });
      expect(
        await switchover.attachTelegramWallet(OTHER_USER, 'lnk_m_account'),
      ).toBeNull();
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ kyc_status: 'NOT_STARTED' });

      expect(
        await switchover.attachTelegramWallet(OTHER_USER, 'lnk_m_account'),
      ).toEqual({ memberId: m });
      expect(
        await ctx.knex('user').where({ id: OTHER_USER }).first(),
      ).toMatchObject({ retired_into: m, telegram_id: null });
      expect((await openWallets(m)).map((w) => w.telegram_id).sort()).toEqual([
        '100000002',
        '100000095',
      ]);
      // M keeps its own link; the dead one stays with the retired member
      expect(await ctx.knex('user').where({ id: m }).first()).toMatchObject({
        ceypass_link_id: 'lnk_m_account',
      });
    });

    it('a live link to another CeyPass account stops it', async () => {
      const m = await webMember({ ceypass_link_id: 'lnk_m_live' });
      await ctx
        .knex('user')
        .where({ id: m })
        .update({ telegram_id: '100000096' });
      await ctx.knex('user').where({ id: OTHER_USER }).update({
        ceypass_link_id: 'lnk_other_live',
        ceypass_state: null,
      });
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 0,
        balance_lkr: '0.00',
      });
      expect(
        await ctx.app
          .get(CeyPassSwitchoverService)
          .attachTelegramWallet(OTHER_USER, 'lnk_m_live'),
      ).toBeNull();
      expect(
        await ctx.knex('user').where({ id: OTHER_USER }).first(),
      ).toMatchObject({ retired_at: null, telegram_id: OTHER_USER });
    });
  });
});
