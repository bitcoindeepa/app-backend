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
import { softPasskey, type SoftPasskey } from './support/soft-authenticator';
import { hashToken, SessionService } from '../src/modules/auth/session.service';
import { CeyPassSwitchoverService } from '../src/modules/auth/ceypass-switchover.service';
import { MemberWalletService } from '../src/modules/member-wallet/member-wallet.service';
import { UserService } from '../src/modules/user/user.service';
import { accountIdForTelegramId } from '../src/modules/user/member-id';
import { webAccountIdFor } from '../src/modules/member-wallet/wallet.controller';
import { up as repairWallets } from '../src/migrations/20261230045146_move_wallets_of_retired_members';
import { SettlementService } from '../src/modules/settlement/settlement.service';

const ORIGIN = 'https://app.example.test';
const LINK = 'lnk_TwoWalletsTwoWallets';
/** A second Telegram account nobody here has yet */
const SECOND_TG = '100000777';

type BotCall = [string, string, Record<string, unknown>, unknown];
interface Wallet {
  id: string;
  user_id: string;
  kind: 'telegram' | 'web';
  telegram_id: string | null;
  closed_at: Date | null;
}

describe('Two wallets kept apart (e2e)', () => {
  let ctx: TestContext;
  const env: Record<string, string | undefined> = {};
  const http = () => request(ctx.app.getHttpServer());
  const sends = () =>
    (ctx.p2pBot.request.mock.calls as BotCall[]).filter(
      (c) => c[1] === '/api/v1/p2p/send',
    );
  const member = (id: string) => ctx.knex('user').where({ id }).first();
  const admin = () => ({ 'x-admin-key': process.env.ADMIN_API_KEY! });
  const openWallets = (userId: string) =>
    ctx
      .knex<Wallet>('member_wallet')
      .where({ user_id: userId })
      .whereNull('closed_at')
      .orderBy('kind');

  const addWallet = async (
    userId: string,
    wallet: { telegram?: string; web?: string },
  ) => {
    const [row] = await ctx
      .knex<Wallet>('member_wallet')
      .insert({
        user_id: userId,
        kind: wallet.web ? 'web' : 'telegram',
        telegram_id: wallet.telegram ?? null,
        app_account_id: wallet.web ?? null,
      } as Partial<Wallet>)
      .returning('*');
    return row;
  };
  const session = async (
    userId: string,
    kind: 'web' | 'miniapp',
    walletId: string | null = null,
  ) => {
    const token = createHash('sha256').update(randomUUID()).digest('base64url');
    const day = 24 * 60 * 60 * 1000;
    await ctx.knex('user_session').insert({
      user_id: userId,
      token_hash: hashToken(token),
      kind,
      wallet_id: walletId,
      idle_expires_at: new Date(Date.now() + day),
      absolute_expires_at: new Date(Date.now() + 7 * day),
    });
    return { Authorization: `Bearer ${token}` };
  };
  /** USER with their Telegram wallet and a web wallet */
  const twoWallets = async () => {
    const webAccount = randomUUID();
    return {
      webAccount,
      tg: await addWallet(USER, { telegram: USER }),
      web: await addWallet(USER, { web: webAccount }),
    };
  };
  const launch = async (telegramId: string) =>
    (
      await http()
        .post('/auth/telegram/miniapp')
        .send({ initData: signedInitData(telegramId) })
        .expect(200)
    ).body as {
      token: string;
      user: { telegram_id: string };
      ceypass: { status: string };
      walletLinked: boolean;
    };

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    for (const key of [
      'APP_URL',
      'CEYPASS_URL',
      'CEYPASS_CLIENT_ID',
      'CEYPASS_API_KEY',
      'CEYPASS_SCOPE',
    ]) {
      env[key] = process.env[key];
    }
    process.env.APP_URL = ORIGIN;
    await resetData(ctx);
    ctx.p2pBot.isConfigured.mockReturnValue(true);
    ctx.p2pBot.request.mockReset();
    ctx.p2pBot.request.mockResolvedValue({
      status: 200,
      body: { status: 'completed' },
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('POST /wallets/move', () => {
    const register = async (auth: Record<string, string>) => {
      const options = await http()
        .post('/passkey/register/options')
        .set(auth)
        .expect(200);
      const key = softPasskey(new URL(ORIGIN).hostname);
      await http()
        .post('/passkey/register')
        .set(auth)
        .send({ response: key.create(options.body, ORIGIN) })
        .expect((r) => {
          if (r.status >= 300) throw new Error(JSON.stringify(r.body));
        });
      return key;
    };
    const approve = async (
      auth: Record<string, string>,
      key: SoftPasskey,
      body: Record<string, unknown>,
    ) => {
      const options = await http()
        .post('/passkey/approve/options')
        .set(auth)
        .send({ action: 'wallet_move', ...body })
        .expect(200);
      return {
        'X-Passkey-Assertion': Buffer.from(
          JSON.stringify(key.get(options.body, ORIGIN)),
        ).toString('base64url'),
      };
    };

    it('moves sats into the web wallet in the Mini App, naming it by account ID; out of it only on the web', async () => {
      const { tg, web, webAccount } = await twoWallets();
      const auth = await session(USER, 'miniapp', tg.id);
      const key = randomUUID();
      const res = await http()
        .post('/wallets/move')
        .set(auth)
        .send({ to_wallet_id: web.id, amount: 1000, idempotency_key: key });
      expect([res.status, res.body.status]).toEqual([200, 'completed']);
      const back = await http()
        .post('/wallets/move')
        .set({ ...auth, 'X-Wallet-Id': web.id })
        .send({ to_wallet_id: tg.id, amount: 400, idempotency_key: key })
        .expect(400);
      expect(back.body.code).toBe('web_only');
      expect(sends().map((c) => [c[2], c[3]])).toEqual([
        [
          { kind: 'user', userId: USER },
          { to_account_id: webAccount, amount: 1000, idempotency_key: key },
        ],
      ]);
    });

    it('never to the same wallet, a stranger wallet, a closed one, or (Mini App) another Telegram account', async () => {
      const { tg, web } = await twoWallets();
      const stranger = await addWallet(OTHER_USER, { telegram: OTHER_USER });
      const second = await addWallet(USER, { telegram: SECOND_TG });
      const mini = await session(USER, 'miniapp', tg.id);
      const move = (to: string) =>
        http().post('/wallets/move').set(mini).send({
          to_wallet_id: to,
          amount: 5,
          idempotency_key: randomUUID(),
        });
      const codes: [number, unknown][] = [];
      for (const to of [tg.id, stranger.id, second.id, randomUUID()]) {
        const res = await move(to);
        codes.push([res.status, res.body.code]);
      }
      await ctx
        .knex('member_wallet')
        .where({ id: web.id })
        .update({ closed_at: new Date() });
      const closed = await move(web.id);
      codes.push([closed.status, closed.body.code]);
      expect(codes).toEqual([
        [400, 'same_wallet'],
        [404, 'wallet_not_found'],
        [404, 'wallet_not_found'],
        [404, 'wallet_not_found'],
        [404, 'wallet_not_found'],
      ]);
      for (const amount of [0, -5, 1.5, 'x']) {
        await http()
          .post('/wallets/move')
          .set(mini)
          .send({
            to_wallet_id: second.id,
            amount,
            idempotency_key: randomUUID(),
          })
          .expect(400);
      }
      expect(sends()).toHaveLength(0);
    });

    it('on the web needs a passkey approval for exactly this move', async () => {
      const { tg, web } = await twoWallets();
      const second = await addWallet(USER, { telegram: SECOND_TG });
      const auth = await session(USER, 'web');
      const key = await register(auth);
      const body = {
        to_wallet_id: web.id,
        amount: 1000,
        idempotency_key: randomUUID(),
      };
      const from = (id: string) => ({ ...auth, 'X-Wallet-Id': id });
      const post = (
        headers: Record<string, string>,
        sent: Record<string, unknown>,
      ) => http().post('/wallets/move').set(headers).send(sent);

      expect((await post(from(tg.id), body)).body.code).toBe(
        'passkey_approval_required',
      );
      // Another amount, target, source or key than approved
      for (const [source, sent] of [
        [tg.id, { ...body, amount: 2000 }],
        [tg.id, { ...body, to_wallet_id: second.id }],
        [second.id, body],
        [tg.id, { ...body, idempotency_key: randomUUID() }],
      ] as const) {
        const approval = await approve(from(tg.id), key, body);
        const res = await post({ ...from(source), ...approval }, sent);
        expect(res.status).toBe(403);
      }
      // A send's approval is not a move's
      expect(sends()).toHaveLength(0);

      const approval = await approve(from(tg.id), key, body);
      await post({ ...from(tg.id), ...approval }, body).expect(200);
      // Used once
      expect(
        (await post({ ...from(tg.id), ...approval }, body)).status,
      ).toBeGreaterThanOrEqual(400);
      expect(sends()).toHaveLength(1);
    });

    it('no answer from the bot is outcome_unknown, never "failed"', async () => {
      const { tg, web } = await twoWallets();
      const auth = await session(USER, 'miniapp', tg.id);
      ctx.p2pBot.request.mockRejectedValue(new Error('socket hang up'));
      const res = await http().post('/wallets/move').set(auth).send({
        to_wallet_id: web.id,
        amount: 5,
        idempotency_key: randomUUID(),
      });
      expect([res.status, res.body.code]).toEqual([502, 'outcome_unknown']);
    });
  });

  describe('a second Telegram account', () => {
    it('goes with the CeyPass link when support disconnects it, and can never put one back', async () => {
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      const own = await addWallet(USER, { telegram: USER });
      const second = await addWallet(USER, { telegram: SECOND_TG });
      await ctx.knex('subscription').insert({
        payhere_sub_id: 'S-1',
        user_id: USER,
        package_id: PACKAGE_WEEKLY,
        is_active: true,
        wallet_id: second.id,
      });
      const attacker = await session(USER, 'miniapp', second.id);

      await http()
        .post(`/auth/ceypass/admin-disconnect/${USER}`)
        .set(admin())
        .expect(200);

      await http().get('/auth/me').set(attacker).expect(401);
      expect((await openWallets(USER)).map((w) => w.id)).toEqual([own.id]);
      // The plan pays the member from now on
      expect((await ctx.knex('subscription').first()).wallet_id).toBe(own.id);

      // That Telegram account is its own member now, with its own wallet
      const again = await launch(SECOND_TG);
      expect(again.user.telegram_id).toBe(accountIdForTelegramId(SECOND_TG));
      expect((await member(USER)).ceypass_link_id).toBeNull();
      expect((await openWallets(USER)).map((w) => w.id)).toEqual([own.id]);
      expect(
        (await openWallets(again.user.telegram_id)).map((w) =>
          String(w.telegram_id),
        ),
      ).toEqual([SECOND_TG]);
    });

    it('a link support removed never comes back by itself, only when the member connects it', async () => {
      process.env.CEYPASS_URL = 'https://pass.example.test';
      process.env.CEYPASS_CLIENT_ID = 'bd-client';
      process.env.CEYPASS_API_KEY = 'ak_live_0123456789abcdef.sk_live_test';
      // CeyPass goes on naming both Telegram accounts as this link's
      const scopes =
        'openid profile contact kyc.status kyc.profile kyc.address kyc.document bank.read bank.payout telegram'.split(
          ' ',
        );
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({ status: 'signed_in', link_id: LINK, scopes }),
              { headers: { 'Content-Type': 'application/json' } },
            ),
          ),
        );
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 500,
      } as never);
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      await addWallet(USER, { telegram: USER });
      await addWallet(USER, { telegram: SECOND_TG });
      await http()
        .post(`/auth/ceypass/admin-disconnect/${USER}`)
        .set(admin())
        .expect(200);

      // Neither launch links it again
      for (const tg of [SECOND_TG, USER]) {
        expect((await launch(tg)).ceypass).toEqual({
          status: 'connect_required',
        });
      }
      expect((await member(USER)).ceypass_link_id).toBeNull();

      // Nor does somebody signing in to the web with that CeyPass account
      const intruder = randomUUID();
      await ctx.knex('user').insert({
        id: intruder,
        account_id: intruder,
        ceypass_link_id: LINK,
        first_name: 'Web',
      });
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      const theirLinked = [USER, SECOND_TG].map((id) => ({
        id,
        username: null,
      }));
      expect(await switchover.offersFor(intruder, theirLinked)).toEqual({
        offers: [],
        inTelegram: [],
        complete: true,
      });
      for (const account of theirLinked) {
        expect(await switchover.attachOffered(intruder, account)).toBe(false);
      }
      expect(await switchover.resolve(USER, LINK)).toEqual({
        kind: 'conflict',
      });
      expect(await openWallets(intruder)).toEqual([]);

      // The member connecting it themselves gets it; the account made with
      // it meanwhile ends, sessions and all
      const theirs = await session(intruder, 'web');
      expect(await switchover.resolve(USER, LINK, { byMember: true })).toEqual({
        kind: 'kept_telegram',
        memberId: USER,
      });
      await http().get('/auth/me').set(theirs).expect(401);
      expect((await member(USER)).ceypass_link_id).toBe(LINK);
    });

    it("the owner connects a new CeyPass: their Mini App isn't locked because the old one still has their Telegram", async () => {
      process.env.CEYPASS_URL = 'https://pass.example.test';
      process.env.CEYPASS_CLIENT_ID = 'bd-client';
      process.env.CEYPASS_API_KEY = 'ak_live_0123456789abcdef.sk_live_test';
      process.env.CEYPASS_SCOPE = 'openid contact';
      const realFetch = global.fetch;
      jest.spyOn(global, 'fetch').mockImplementation((input, init) =>
        String(input instanceof Request ? input.url : input).startsWith(
          'https://pass.example.test',
        )
          ? Promise.resolve(
              new Response(
                JSON.stringify({
                  status: 'signed_in',
                  link_id: LINK,
                  scopes: ['openid', 'contact'],
                  created: false,
                }),
                { headers: { 'Content-Type': 'application/json' } },
              ),
            )
          : realFetch(input, init),
      );
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      const own = await addWallet(USER, { telegram: USER });
      const state = async () =>
        (
          (await ctx.knex('member_wallet').where({ id: own.id }).first()) as {
            ceypass_telegram: string | null;
          }
        ).ceypass_telegram;
      expect((await launch(USER)).ceypass.status).toBe('connected');
      expect(await state()).toBe('linked');

      await http()
        .post(`/auth/ceypass/admin-disconnect/${USER}`)
        .set(admin())
        .expect(200);
      expect(await state()).toBeNull();

      await session(USER, 'web');
      const { id: open } = (await ctx
        .knex('user_session')
        .where({ user_id: USER })
        .whereNull('revoked_at')
        .first()) as { id: string };
      expect(
        await ctx.app
          .get(UserService)
          .connectCeyPass(USER, 'lnk_TheirNewCeyPass01', { sessionId: open }),
      ).toBe('connected');
      // CeyPass still answers the old link for this Telegram account
      const back = await launch(USER);
      expect(back.ceypass).toEqual({ status: 'connected' });
      await http()
        .post('/user/telegram-question')
        .set({ Authorization: `Bearer ${back.token}` })
        .send({ answer: 'no' })
        .expect(200);
    });

    it('signing in as the member without a link never links its own CeyPass', async () => {
      process.env.CEYPASS_URL = 'https://pass.example.test';
      process.env.CEYPASS_CLIENT_ID = 'bd-client';
      process.env.CEYPASS_API_KEY = 'ak_live_0123456789abcdef.sk_live_test';
      const fetched = jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new Error('not expected'));
      await addWallet(USER, { telegram: USER });
      await addWallet(USER, { telegram: SECOND_TG });
      const res = await launch(SECOND_TG);
      expect(res.user.telegram_id).toBe(USER);
      expect(res.ceypass).toEqual({ status: 'connect_required' });
      expect(fetched).not.toHaveBeenCalled();
      // Nor by hand: only their own Telegram account may
      const connect = await http()
        .post('/auth/ceypass/connect')
        .set({ Authorization: `Bearer ${res.token}` })
        .send({ return_to: '/', init_data: signedInitData(SECOND_TG) });
      expect([connect.status, connect.body.code]).toEqual([
        403,
        'miniapp_reopen_required',
      ]);
    });

    it('a launch under way while support disconnects is refused, and adds nothing back', async () => {
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      const own = await addWallet(USER, { telegram: USER });
      await addWallet(USER, { telegram: SECOND_TG });
      let disconnected = false;
      ctx.p2pBot.request.mockImplementation(async (_method, path) => {
        if (path === '/api/v1/init' && !disconnected) {
          disconnected = true;
          await http()
            .post(`/auth/ceypass/admin-disconnect/${USER}`)
            .set(admin())
            .expect(200);
        }
        return { status: 200, body: { status: 'completed' } };
      });
      await http()
        .post('/auth/telegram/miniapp')
        .send({ initData: signedInitData(SECOND_TG) })
        .expect(401);
      expect(disconnected).toBe(true);
      expect((await openWallets(USER)).map((w) => w.id)).toEqual([own.id]);
      expect(
        await ctx
          .knex('user_session')
          .where({ user_id: USER })
          .whereNull('revoked_at'),
      ).toEqual([]);
      // Its next launch is its own member
      expect((await launch(SECOND_TG)).user.telegram_id).toBe(
        accountIdForTelegramId(SECOND_TG),
      );
    });

    describe('of a member who joined on the web (their Telegram came in through CeyPass too)', () => {
      const takenOver = async () => {
        const id = randomUUID();
        await ctx.knex('user').insert({
          id,
          account_id: id,
          telegram_id: SECOND_TG,
          ceypass_link_id: LINK,
          first_name: 'Web',
        });
        const web = await addWallet(id, { web: id });
        await addWallet(id, { telegram: SECOND_TG });
        return { id, web };
      };
      const disconnect = (id: string, keep = '') =>
        http().post(`/auth/ceypass/admin-disconnect/${id}${keep}`).set(admin());

      it('support must say which is theirs', async () => {
        const { id } = await takenOver();
        const res = await disconnect(id);
        expect([res.status, res.body.code]).toEqual([409, 'choose_sign_in']);
        await disconnect(id, '?keep=x').expect(400);
        expect((await member(id)).ceypass_link_id).toBe(LINK);
      });

      it('keep=ceypass: the Telegram account goes and never opens the member again', async () => {
        const { id, web } = await takenOver();
        const intruder = await session(id, 'miniapp');
        await disconnect(id, '?keep=ceypass').expect(200);
        await http().get('/auth/me').set(intruder).expect(401);
        expect(await member(id)).toMatchObject({
          ceypass_link_id: LINK,
          telegram_id: null,
        });
        expect((await openWallets(id)).map((w) => w.id)).toEqual([web.id]);
        expect((await launch(SECOND_TG)).user.telegram_id).toBe(
          accountIdForTelegramId(SECOND_TG),
        );
      });

      it('keep=telegram: the link goes', async () => {
        const { id } = await takenOver();
        await disconnect(id, '?keep=telegram').expect(200);
        expect(await member(id)).toMatchObject({
          ceypass_link_id: null,
          telegram_id: SECOND_TG,
        });
      });

      it('a member who joined with Telegram keeps it', async () => {
        await ctx
          .knex('user')
          .where({ id: USER })
          .update({ ceypass_link_id: LINK });
        const res = await disconnect(USER, '?keep=ceypass');
        expect([res.status, res.body.code]).toEqual([409, 'telegram_member']);
      });
    });

    it('connecting it themselves keeps them, also when the account made meanwhile has payments', async () => {
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ ceypass_link_id: LINK });
      await http()
        .post(`/auth/ceypass/admin-disconnect/${OTHER_USER}`)
        .set(admin())
        .expect(200);
      const id = randomUUID();
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
      });
      await ctx.knex('subscription').insert({
        payhere_sub_id: 'S-9',
        user_id: id,
        package_id: PACKAGE_WEEKLY,
        is_active: true,
      });
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      expect((await switchover.resolve(OTHER_USER, LINK)).kind).toBe(
        'conflict',
      );
      expect(
        await switchover.resolve(OTHER_USER, LINK, { byMember: true }),
      ).toEqual({ kind: 'kept_telegram', memberId: OTHER_USER });
      expect((await ctx.knex('subscription').first()).user_id).toBe(OTHER_USER);
    });

    it('a connect under way while support disconnects brings nothing back; support can allow a Telegram account again', async () => {
      const users = ctx.app.get(UserService);
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      await session(USER, 'web');
      const open = (
        (await ctx.knex('user_session').where({ user_id: USER }).first()) as {
          id: string;
        }
      ).id;
      await http()
        .post(`/auth/ceypass/admin-disconnect/${USER}`)
        .set(admin())
        .expect(200);
      expect(await users.connectCeyPass(USER, LINK, { sessionId: open })).toBe(
        'signed_out',
      );
      expect(await users.connectCeyPass(USER, LINK)).toBe('other_account');
      expect((await member(USER)).ceypass_link_id).toBeNull();

      const allow = (tg: string) =>
        http().post(`/auth/ceypass/admin-allow-telegram/${tg}`);
      await allow(USER).expect(403);
      await allow('x').set(admin()).expect(400);
      const res = await allow(USER).set(admin()).expect(200);
      expect(res.body).toEqual({ allowed: 1 });
      expect(await users.connectCeyPass(USER, LINK)).toBe('connected');
    });

    it('names every member joined in before, also at one remove', async () => {
      const [a, b] = [randomUUID(), randomUUID()];
      for (const [id, into] of [
        [a, USER],
        [b, a],
      ]) {
        await ctx.knex('user').insert({
          id,
          account_id: id,
          first_name: 'Old',
          retired_at: new Date(),
          retired_into: into,
        });
      }
      expect(
        (await ctx.app.get(UserService).membersJoinedInto(USER)).sort(),
      ).toEqual([a, b].sort());
    });

    it('gets no legacy token of the member (it could not be ended)', async () => {
      await addWallet(USER, { telegram: USER });
      await addWallet(USER, { telegram: SECOND_TG });
      const legacy = (tg: string) =>
        http()
          .post('/auth/telegram')
          .send({ initData: signedInitData(tg) });
      expect((await legacy(SECOND_TG)).status).toBe(401);
      expect((await legacy(USER)).status).toBeLessThan(300);
    });

    it('a plan still being activated leaves the removed Telegram account too; a finished one stays', async () => {
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      const own = await addWallet(USER, { telegram: USER });
      const second = await addWallet(USER, { telegram: SECOND_TG });
      for (const [sub, ended_at] of [
        ['S-NEW', null],
        ['S-OLD', new Date()],
      ] as const) {
        await ctx.knex('subscription').insert({
          payhere_sub_id: sub,
          user_id: USER,
          package_id: PACKAGE_WEEKLY,
          is_active: false,
          ended_at,
          wallet_id: second.id,
        });
      }
      await http()
        .post(`/auth/ceypass/admin-disconnect/${USER}`)
        .set(admin())
        .expect(200);
      const plans = await ctx
        .knex('subscription')
        .select('payhere_sub_id', 'wallet_id')
        .orderBy('payhere_sub_id');
      expect(plans).toEqual([
        { payhere_sub_id: 'S-NEW', wallet_id: own.id },
        { payhere_sub_id: 'S-OLD', wallet_id: second.id },
      ]);
    });

    it('a connect of the link they still have is refused once support ended the session', async () => {
      const users = ctx.app.get(UserService);
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      await session(USER, 'web');
      const { id: open } = (await ctx
        .knex('user_session')
        .where({ user_id: USER })
        .first()) as { id: string };
      await ctx
        .knex('user_session')
        .where({ id: open })
        .update({ revoked_at: new Date() });
      expect(await users.connectCeyPass(USER, LINK, { sessionId: open })).toBe(
        'signed_out',
      );
      // Nor does it join them with the link's member
      const id = randomUUID();
      await ctx.knex('user').where({ id: USER }).update({
        ceypass_link_id: null,
      });
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
      });
      expect(
        await switchover.resolve(USER, LINK, {
          byMember: true,
          sessionId: open,
        }),
      ).toEqual({ kind: 'conflict' });
    });

    it('a sign-in with a link taken off meanwhile gets no session', async () => {
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      const sessions = ctx.app.get(SessionService);
      const signIn = () =>
        sessions.createIf(
          (m) => Promise.resolve(m.ceypass_link_id === LINK),
          USER,
          'web',
        );
      expect(await signIn()).not.toBeNull();
      await http()
        .post(`/auth/ceypass/admin-disconnect/${USER}`)
        .set(admin())
        .expect(200);
      expect(await signIn()).toBeNull();
    });

    it('never puts its own CeyPass on the member, also when theirs has died', async () => {
      process.env.CEYPASS_URL = 'https://pass.example.test';
      process.env.CEYPASS_CLIENT_ID = 'bd-client';
      process.env.CEYPASS_API_KEY = 'ak_live_0123456789abcdef.sk_live_test';
      const asked = jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new Error('not expected'));
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK, ceypass_state: 'needs_reconnect' });
      await addWallet(USER, { telegram: USER });
      await addWallet(USER, { telegram: SECOND_TG });
      const res = await launch(SECOND_TG);
      expect(res.ceypass).toEqual({
        status: 'connect_required',
        reconnect: true,
      });
      expect(asked).not.toHaveBeenCalled();
      expect((await member(USER)).ceypass_link_id).toBe(LINK);
    });

    it('a member joined into another one is a member again once that ends', async () => {
      const id = accountIdForTelegramId(SECOND_TG);
      await ctx.knex('user').insert({
        id,
        account_id: id,
        first_name: 'Old',
        retired_at: new Date(),
        retired_into: USER,
      });
      const res = await launch(SECOND_TG);
      expect(res.user.telegram_id).toBe(id);
      expect(await member(id)).toMatchObject({
        retired_at: null,
        retired_into: null,
        telegram_id: SECOND_TG,
      });
      expect(await openWallets(id)).toHaveLength(1);
    });
  });

  describe('a bot that does not answer the launch', () => {
    it('never passes the web wallet off as the Telegram one; the next launch settles it', async () => {
      const id = randomUUID();
      await ctx.knex('user').insert({
        id,
        account_id: id,
        telegram_id: SECOND_TG,
        ceypass_link_id: LINK,
        first_name: 'Web',
      });
      const web = await addWallet(id, { web: id });
      ctx.p2pBot.request.mockRejectedValue(new Error('timeout'));
      const down = await launch(SECOND_TG);
      expect(down.walletLinked).toBe(false);
      const auth = { Authorization: `Bearer ${down.token}` };
      ctx.p2pBot.request.mockClear();
      const me = await http().get('/p2p/me').set(auth);
      expect([me.status, me.body.code]).toEqual([409, 'wallet_required']);
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
      // Nor by name: which Telegram account this is isn't known yet
      await http()
        .get('/p2p/me')
        .set({ ...auth, 'X-Wallet-Id': web.id })
        .expect(404);
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();

      ctx.p2pBot.request.mockResolvedValue({
        status: 200,
        body: { account_id: accountIdForTelegramId(SECOND_TG) },
      });
      const up = await launch(SECOND_TG);
      const list = await http()
        .get('/wallets')
        .set({ Authorization: `Bearer ${up.token}` })
        .expect(200);
      const picked = (
        list.body.wallets as { id: string; kind: string; selected: boolean }[]
      ).find((w) => w.selected);
      expect(picked?.kind).toBe('telegram');
      expect(list.body.wallets).toHaveLength(2);
    });
  });

  describe('joining two members while other things happen', () => {
    const webMember = async () => {
      const id = randomUUID();
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        kyc_status: 'APPROVED',
        first_name: 'Web',
      });
      await addWallet(id, { web: id });
      return id;
    };

    it('a wallet row is never added to a member being retired', async () => {
      const id = await webMember();
      await addWallet(OTHER_USER, { telegram: OTHER_USER });
      const wallets = ctx.app.get(MemberWalletService);
      const joined = ctx.app
        .get(CeyPassSwitchoverService)
        .resolve(OTHER_USER, LINK);
      await Promise.all([
        joined,
        ...Array.from({ length: 10 }, () =>
          wallets.attachTelegram(OTHER_USER, OTHER_USER, null),
        ),
      ]);
      expect(await joined).toEqual({ kind: 'moved_to_web', memberId: id });
      await wallets.attachTelegram(OTHER_USER, OTHER_USER, null);
      expect(await openWallets(OTHER_USER)).toEqual([]);
      expect((await openWallets(id)).map((w) => w.kind).sort()).toEqual([
        'telegram',
        'web',
      ]);
    });

    it('ten at once: one member, every wallet once, nothing lost', async () => {
      const id = await webMember();
      await addWallet(OTHER_USER, { telegram: OTHER_USER });
      await ctx.knex('subscription').insert({
        payhere_sub_id: 'S-2',
        user_id: OTHER_USER,
        package_id: PACKAGE_WEEKLY,
        is_active: true,
      });
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      const results = await Promise.all(
        Array.from({ length: 10 }, () => switchover.resolve(OTHER_USER, LINK)),
      );
      expect(results.filter((r) => r.kind === 'moved_to_web')).toHaveLength(1);
      expect(await openWallets(id)).toHaveLength(2);
      expect((await ctx.knex('subscription').first()).user_id).toBe(id);
    });

    it('a retired member can start no checkout, and an old JWT of theirs is refused', async () => {
      const token = ctx.tokenFor(OTHER_USER);
      await webMember();
      await ctx.app.get(CeyPassSwitchoverService).resolve(OTHER_USER, LINK);
      await http()
        .get('/auth/me')
        .set({ Authorization: `Bearer ${token}` })
        .expect(401);
      const legacy = await ctx.app.get(SessionService).legacyMember(OTHER_USER);
      expect(legacy === null || legacy.id !== OTHER_USER).toBe(true);
    });

    it('the migration gives a retired member’s stranded wallet to the member they became', async () => {
      const id = await webMember();
      const stray = await addWallet(OTHER_USER, { telegram: OTHER_USER });
      await ctx.knex('user').where({ id: OTHER_USER }).update({
        retired_at: new Date(),
        retired_into: id,
        telegram_id: null,
      });
      await ctx.knex.transaction((trx) => repairWallets(trx));
      expect((await openWallets(id)).map((w) => w.id)).toContain(stray.id);
      expect(await openWallets(OTHER_USER)).toEqual([]);
      await ctx.knex.transaction((trx) => repairWallets(trx)); // again: no-op
      expect(await openWallets(id)).toHaveLength(2);

      // Joined into one that was joined later itself: the last one gets it
      const middle = randomUUID();
      await ctx.knex('user').insert({
        id: middle,
        account_id: middle,
        first_name: 'Middle',
        retired_at: new Date(),
        retired_into: id,
        ceypass_link_id: 'lnk_LeftOnARetired01',
      });
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ retired_into: middle });
      const far = await addWallet(OTHER_USER, { telegram: '100000778' });
      await ctx.knex.transaction((trx) => repairWallets(trx));
      expect((await openWallets(id)).map((w) => w.id)).toContain(far.id);
      expect((await member(middle)).ceypass_link_id).toBeNull();
    });
  });

  it('history says when the other side is another wallet of theirs', async () => {
    const { tg, webAccount } = await twoWallets();
    const auth = await session(USER, 'miniapp', tg.id);
    const row = {
      direction: 'outgoing',
      from_id: Number(USER),
      to_id: 0,
      amount: 5,
      type: 'p2p',
      memo: '',
      time: new Date().toISOString(),
    };
    ctx.bitcoinDeepa.getUserTransactions.mockResolvedValue({
      success: true,
      count: 2,
      limit: 100,
      offset: 0,
      transactions: [
        { ...row, id: 1, to_account: webAccount },
        { ...row, id: 2, to_account: randomUUID() },
      ],
    } as never);
    const res = await http()
      .get('/transaction/bot-history')
      .set(auth)
      .expect(200);
    expect(
      (res.body.transactions as { counterparty_wallet: unknown }[]).map(
        (t) => t.counterparty_wallet,
      ),
    ).toEqual([{ kind: 'web', label: 'Web wallet' }, null]);
  });

  describe('a linked Telegram account offered on the web', () => {
    const webMemberWithLink = async () => {
      const id = randomUUID();
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
      });
      return id;
    };
    const states = async (userId: string) =>
      Object.fromEntries(
        (
          (await openWallets(userId)) as (Wallet & {
            ceypass_telegram: string | null;
          })[]
        ).map((w) => [w.telegram_id, w.ceypass_telegram]),
      ) as Record<string, string | null>;

    it('is marked as confirmed by CeyPass, so removing it there is noticed', async () => {
      const id = await webMemberWithLink();
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance: 0,
        balance_lkr: '0.00',
      });
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      // One with a member here, one only the bot knows
      await addWallet(OTHER_USER, { telegram: OTHER_USER });
      for (const tgId of [OTHER_USER, SECOND_TG]) {
        expect(
          await switchover.attachOffered(id, { id: tgId, username: null }),
        ).toBe(true);
      }
      expect(await states(id)).toEqual({
        [OTHER_USER]: 'linked',
        [SECOND_TG]: 'linked',
      });
    });

    it('connected by hand, it is not: CeyPass may never have heard of it', async () => {
      const id = await webMemberWithLink();
      await ctx
        .knex('user')
        .where({ id })
        .update({ telegram_id: SECOND_TG, ceypass_state: 'needs_reconnect' });
      await addWallet(OTHER_USER, { telegram: OTHER_USER });
      expect(
        await ctx.app
          .get(CeyPassSwitchoverService)
          .attachTelegramWallet(OTHER_USER, LINK, { byMember: true }),
      ).toEqual({ memberId: id });
      expect((await states(id))[OTHER_USER]).toBeNull();
      // The link was just used, so it works
      expect((await member(id)).ceypass_state).toBeNull();
    });

    it("with sats under another CeyPass whose link is dead: waits for that one; empty: joins, and that CeyPass isn't blocked", async () => {
      const OLD = 'lnk_TheOldCeyPass001';
      const id = await webMemberWithLink();
      await ctx
        .knex('user')
        .where({ id: OTHER_USER })
        .update({ ceypass_link_id: OLD, ceypass_state: 'needs_reconnect' });
      await addWallet(OTHER_USER, { telegram: OTHER_USER });
      const account = { id: OTHER_USER, username: null };
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      const holding = (balance: number) =>
        ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
          success: true,
          balance,
          balance_lkr: '0.00',
        });
      holding(700);
      expect((await switchover.offersFor(id, [account])).offers).toEqual([]);
      expect(
        await switchover.attachTelegramWallet(OTHER_USER, LINK),
      ).toBeNull();
      expect((await switchover.resolve(OTHER_USER, LINK)).kind).toBe(
        'conflict',
      );

      holding(0);
      expect(await switchover.attachOffered(id, account)).toBe(true);
      expect((await member(OTHER_USER)).ceypass_link_id).toBeNull();
      const again = await ctx.app
        .get(UserService)
        .createCeyPassMember({ linkId: OLD, name: 'Old' });
      expect(again.member.ceypass_link_id).toBe(OLD);
    });

    it('is not offered when both have a plan, or it is only a second wallet of somebody', async () => {
      const id = randomUUID();
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
      });
      await addWallet(OTHER_USER, { telegram: OTHER_USER });
      await addWallet(OTHER_USER, { telegram: SECOND_TG });
      for (const [sub, userId] of [
        ['S-A', id],
        ['S-B', OTHER_USER],
      ]) {
        await ctx.knex('subscription').insert({
          payhere_sub_id: sub,
          user_id: userId,
          package_id: PACKAGE_WEEKLY,
          is_active: true,
        });
      }
      const switchover = ctx.app.get(CeyPassSwitchoverService);
      for (const tgId of [OTHER_USER, SECOND_TG]) {
        const account = { id: tgId, username: null };
        expect((await switchover.offersFor(id, [account])).offers).toEqual([]);
        expect(await switchover.attachOffered(id, account)).toBe(false);
      }
      expect((await member(OTHER_USER)).retired_at).toBeNull();
    });
  });

  describe('what the review of #222 found', () => {
    const holding = (balance: number) =>
      ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
        success: true,
        balance,
        balance_lkr: '0.00',
      });
    const linkedWebMember = async () => {
      const id = randomUUID();
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
      });
      await addWallet(id, { web: id });
      return id;
    };

    it.each(['sats', 'a payment record'])(
      'an offer never takes a Telegram member holding %s; their own launch still joins them',
      async (what) => {
        const id = await linkedWebMember();
        await addWallet(OTHER_USER, { telegram: OTHER_USER });
        holding(what === 'sats' ? 5000 : 0);
        if (what !== 'sats') {
          await ctx.knex('subscription').insert({
            payhere_sub_id: 'S-VICTIM',
            user_id: OTHER_USER,
            package_id: PACKAGE_WEEKLY,
            is_active: true,
          });
        }
        const switchover = ctx.app.get(CeyPassSwitchoverService);
        const account = { id: OTHER_USER, username: 'other' };
        expect((await switchover.offersFor(id, [account])).offers).toEqual([]);
        expect(await switchover.attachOffered(id, account)).toBe(false);
        expect((await member(OTHER_USER)).retired_at).toBeNull();
        expect(await openWallets(id)).toHaveLength(1);

        const joined = await switchover.resolve(OTHER_USER, LINK);
        expect(joined.kind).toBe('kept_telegram');
        expect(await openWallets(OTHER_USER)).toHaveLength(2);
      },
    );

    it("a second Telegram account's Mini App can't use, see or make the web wallet", async () => {
      const { web } = await twoWallets();
      const second = await addWallet(USER, { telegram: SECOND_TG });
      const auth = await session(USER, 'miniapp', second.id);
      const named = { ...auth, 'X-Wallet-Id': web.id };
      const key = () => randomUUID();
      await http()
        .post('/p2p/send')
        .set(named)
        .send({
          to_telegram_id: Number(OTHER_USER),
          amount: 5,
          idempotency_key: key(),
        })
        .expect(404);
      await http()
        .post('/wallets/move')
        .set(named)
        .send({ to_wallet_id: second.id, amount: 5, idempotency_key: key() })
        .expect(404);
      expect(sends()).toEqual([]);
      const list = await http().get('/wallets').set(auth).expect(200);
      expect((list.body.wallets as { id: string }[]).map((w) => w.id)).toEqual([
        second.id,
      ]);
      await http().post('/wallets/web').set(auth).expect(400);
    });

    it('a web-only member whose Telegram arrived through CeyPass cannot send or move from the web wallet in the Mini App', async () => {
      // Joined on the web; this Telegram account came in through CeyPass (so
      // possibly a taken-over CeyPass's), and is now their own one
      const id = randomUUID();
      const TG = '100000888';
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
        telegram_id: TG,
      });
      const webAccount = randomUUID();
      const web = await addWallet(id, { web: webAccount });
      const tg = await addWallet(id, { telegram: TG });
      const auth = await session(id, 'miniapp', tg.id);
      const fromWeb = { ...auth, 'X-Wallet-Id': web.id };
      const refused: [number, unknown][] = [];
      for (const call of [
        http()
          .post('/p2p/send')
          .set(fromWeb)
          .send({
            to_telegram_id: Number(OTHER_USER),
            amount: 5,
            idempotency_key: randomUUID(),
          }),
        http().post('/wallets/move').set(fromWeb).send({
          to_wallet_id: tg.id,
          amount: 5,
          idempotency_key: randomUUID(),
        }),
        http().post('/sell/quote').set(fromWeb).send({ sats: 5000 }),
      ]) {
        const res = await call;
        refused.push([res.status, res.body.code]);
      }
      expect(refused).toEqual([
        [400, 'web_only'],
        [400, 'web_only'],
        [400, 'web_only'],
      ]);
      expect(sends()).toEqual([]);

      // Seeing it, and moving sats into it, are fine
      const list = await http().get('/wallets').set(auth).expect(200);
      expect(
        (list.body.wallets as { id: string }[]).map((w) => w.id).sort(),
      ).toEqual([tg.id, web.id].sort());
      await http().get('/p2p/me').set(fromWeb).expect(200);
      const key = randomUUID();
      await http()
        .post('/wallets/move')
        .set(auth)
        .send({ to_wallet_id: web.id, amount: 5, idempotency_key: key })
        .expect(200);
      expect(sends().map((c) => c[3])).toEqual([
        { to_account_id: webAccount, amount: 5, idempotency_key: key },
      ]);
    });

    it('profile edits and invoice decode work in the Mini App with the web wallet picked; sends from it still do not', async () => {
      const id = randomUUID();
      const TG = '100000887';
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
        telegram_id: TG,
        telegram_question: 'pending',
      });
      const web = await addWallet(id, { web: randomUUID() });
      const tg = await addWallet(id, { telegram: TG });
      const fromWeb = {
        ...(await session(id, 'miniapp', tg.id)),
        'X-Wallet-Id': web.id,
      };
      ctx.p2pBot.request.mockResolvedValue({
        status: 200,
        body: { amount: 21000, description: 'Coffee', over_limit: false },
      });
      const answers: [string, number][] = [];
      for (const [name, call] of [
        [
          'avatar',
          http().patch('/user/avatar').set(fromWeb).send({ seed: 'abc' }),
        ],
        [
          'telegram-question',
          http()
            .post('/user/telegram-question')
            .set(fromWeb)
            .send({ answer: 'no' }),
        ],
        [
          'username',
          http()
            .post('/user/username')
            .set(fromWeb)
            .send({ username: 'webwallet887' }),
        ],
        [
          'decode',
          http()
            .post('/p2p/invoice/decode')
            .set(fromWeb)
            .send({ invoice: 'lnbc210u1pcoffee' }),
        ],
      ] as const) {
        const res = await call;
        answers.push([name, res.status]);
      }
      expect(answers).toEqual([
        ['avatar', 200],
        ['telegram-question', 200],
        ['username', 201],
        ['decode', 200],
      ]);
      expect(await member(id)).toMatchObject({
        avatar_seed: 'abc',
        telegram_question: null,
        username: 'webwallet887',
      });
      // Paying that invoice from the web wallet is still spending
      const pay = await http()
        .post('/p2p/invoice/pay')
        .set(fromWeb)
        .send({ invoice: 'lnbc210u1pcoffee', idempotency_key: randomUUID() });
      expect([pay.status, pay.body.code]).toEqual([400, 'web_only']);
    });

    it("a join brings the retired member's inbox along, skipping a notice the kept member already has", async () => {
      const id = await linkedWebMember();
      await addWallet(OTHER_USER, { telegram: OTHER_USER });
      holding(5000);
      const notice = (userId: string, sourceId: string, title: string) => ({
        user_id: userId,
        kind: 'BUY_SETTLED',
        category: 'MONEY',
        source_id: sourceId,
        title,
        body: 'b',
        url: '/',
      });
      await ctx
        .knex('notification')
        .insert([
          notice(id, 'PAY-ONLY-RETIRED', 'retired only'),
          notice(id, 'PAY-BOTH', 'retired copy'),
          notice(OTHER_USER, 'PAY-BOTH', 'kept copy'),
        ]);
      const joined = await ctx.app
        .get(CeyPassSwitchoverService)
        .resolve(OTHER_USER, LINK);
      expect(joined).toMatchObject({
        kind: 'kept_telegram',
        memberId: OTHER_USER,
      });
      const inbox = await ctx
        .knex('notification')
        .orderBy('title')
        .select('user_id', 'source_id', 'title');
      expect(inbox).toEqual([
        { user_id: OTHER_USER, source_id: 'PAY-BOTH', title: 'kept copy' },
        // The duplicate stays with the retired row, which no one sees
        { user_id: id, source_id: 'PAY-BOTH', title: 'retired copy' },
        {
          user_id: OTHER_USER,
          source_id: 'PAY-ONLY-RETIRED',
          title: 'retired only',
        },
      ]);
    });

    it('a member whose old web wallet went to another member in a join gets a new one, never that one', async () => {
      const TG = '100000886';
      const id = accountIdForTelegramId(TG);
      await ctx.knex('user').insert({
        id,
        account_id: id,
        first_name: 'Revived',
        telegram_id: TG,
        ceypass_link_id: 'lnk_RevivedRevivedRevived',
      });
      const tg = await addWallet(id, { telegram: TG });
      // Their first web wallet ID now names a wallet of the member it went to
      const keeper = await linkedWebMember();
      const taken = await addWallet(keeper, { web: webAccountIdFor(id) });
      const auth = await session(id, 'miniapp', tg.id);
      ctx.p2pBot.request.mockResolvedValue({
        status: 201,
        body: { created: true },
      });
      const first = await http().post('/wallets/web').set(auth).expect(200);
      const next = webAccountIdFor(id, 1);
      expect(next).not.toBe(webAccountIdFor(id));
      const made = (ctx.p2pBot.request.mock.calls as BotCall[]).filter(
        (c) => c[1] === '/api/v1/wallet',
      );
      // The bot was only ever asked for the new ID
      expect(made.map((c) => c[2])).toEqual([{ kind: 'user', userId: next }]);
      const mine = await ctx
        .knex('member_wallet')
        .where({ user_id: id, kind: 'web' })
        .whereNull('closed_at');
      expect(
        mine.map((w: { app_account_id: string }) => w.app_account_id),
      ).toEqual([next]);
      expect(first.body.selected_wallet_id).toBe(mine[0].id);
      // The other member's wallet is untouched, and asking again gives the same one
      expect(
        await ctx.knex('member_wallet').where({ id: taken.id }).first(),
      ).toMatchObject({ user_id: keeper, closed_at: null });
      const again = await http().post('/wallets/web').set(auth).expect(200);
      expect(again.body.selected_wallet_id).toBe(mine[0].id);
    });

    it("a sale can't be paid or confirmed from the Mini App on the web wallet or another Telegram account's; on its own wallet it can", async () => {
      // Joined on the web; their Telegram came in through CeyPass
      const id = randomUUID();
      const TG = '100000889';
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
        telegram_id: TG,
        kyc_status: 'APPROVED',
      });
      const web = await addWallet(id, { web: randomUUID() });
      const tg = await addWallet(id, { telegram: TG });
      const second = await addWallet(id, { telegram: SECOND_TG });
      const [bank] = await ctx
        .knex('user_bank_account')
        .insert({
          user_id: id,
          bank_code: 7010,
          bank_name: 'Bank of Ceylon',
          account_number: '0012345678',
          account_name: 'Web Member',
          status: 'VERIFIED',
          statement_key: `statements/${id}/s.pdf`,
        })
        .returning('id');
      const later = new Date(Date.now() + 5 * 60_000);
      const sale = async (wallet: Wallet, status: string) => {
        const saleId = randomUUID();
        await ctx.knex('sell_order').insert({
          id: saleId,
          user_id: id,
          user_bank_account_id: bank.id,
          wallet_id: wallet.id,
          status,
          sats: 5000,
          fee_basis_points: 100,
          btc_lkr_buying_rate: 21450000,
          gross_lkr: 1072,
          fee_lkr: 11,
          bank_charge_lkr: 30,
          amount_lkr: 1031,
          expires_at: later,
          ...(status === 'COLLECTING'
            ? { bot_collect_id: `col-${saleId}`, collect_expires_at: later }
            : {}),
        });
        return saleId;
      };
      const auth = await session(id, 'miniapp', tg.id);
      const answer = async (path: string): Promise<[number, unknown]> => {
        const res = await http().post(path).set(auth);
        return [res.status, (res.body as { code?: unknown }).code];
      };

      expect(
        await answer(`/sell/orders/${await sale(web, 'COLLECTING')}/pay`),
      ).toEqual([400, 'web_only']);
      expect(
        await answer(`/sell/orders/${await sale(second, 'COLLECTING')}/pay`),
      ).toEqual([404, 'wallet_not_found']);
      expect(
        await answer(`/sell/orders/${await sale(web, 'QUOTED')}/confirm`),
      ).toEqual([400, 'web_only']);
      expect(ctx.p2pBot.request).not.toHaveBeenCalled();
      expect(ctx.bitcoinDeepa.createCollect).not.toHaveBeenCalled();

      // Its own wallet's sale is paid as before
      const own = await sale(tg, 'COLLECTING');
      ctx.p2pBot.request.mockResolvedValue({
        status: 200,
        body: { id: 'p2p-own', status: 'completed' },
      });
      await answer(`/sell/orders/${own}/pay`);
      expect(
        (ctx.p2pBot.request.mock.calls as BotCall[]).map((c) => c[1]),
      ).toEqual([`/api/v1/p2p/collect/col-${own}/approve`]);
    });

    it('a paid buy not delivered yet never goes to a Telegram account support removed', async () => {
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_link_id: LINK });
      const own = await addWallet(USER, { telegram: USER });
      const second = await addWallet(USER, { telegram: SECOND_TG });
      const buy = (id: string, more: Record<string, unknown> = {}) => ({
        payhere_pay_id: id,
        user_id: USER,
        wallet_id: second.id,
        status: 'SUCCESS',
        kind: 'RECURRING',
        satoshis_purchased: 1000,
        btc_price_at_purchase: 1,
        settled: false,
        ...more,
      });
      await ctx
        .knex('transaction')
        .insert([
          buy('P-WAIT'),
          buy('P-HELD', { hold_reason: 'REVIEW' }),
          buy('P-DONE', { settled: true }),
        ]);
      await http()
        .post(`/auth/ceypass/admin-disconnect/${USER}`)
        .set(admin())
        .expect(200);
      expect(
        await ctx
          .knex('transaction')
          .select('payhere_pay_id', 'wallet_id')
          .orderBy('payhere_pay_id'),
      ).toEqual([
        { payhere_pay_id: 'P-DONE', wallet_id: second.id },
        { payhere_pay_id: 'P-HELD', wallet_id: own.id },
        { payhere_pay_id: 'P-WAIT', wallet_id: own.id },
      ]);
    });

    it('a delivery being prepared while support removes that Telegram account is not sent there', async () => {
      const own = await addWallet(USER, { telegram: USER });
      const second = await addWallet(USER, { telegram: SECOND_TG });
      await ctx.knex('transaction').insert({
        payhere_pay_id: 'P-RACE',
        user_id: USER,
        wallet_id: second.id,
        status: 'SUCCESS',
        kind: 'RECURRING',
        satoshis_purchased: 1000,
        btc_price_at_purchase: 1,
        settled: false,
      });
      // Read by a settlement run, then taken off before that run claims it
      const settlement = ctx.app.get<
        SettlementService,
        {
          tryTransactionSettlement(t: unknown): Promise<void>;
          retryUnsettledTransactions(): Promise<void>;
        }
      >(SettlementService);
      const real = settlement.tryTransactionSettlement.bind(settlement);
      jest
        .spyOn(settlement, 'tryTransactionSettlement')
        .mockImplementationOnce(async (row) => {
          await ctx
            .knex('transaction')
            .where({ payhere_pay_id: 'P-RACE' })
            .update({ wallet_id: own.id });
          await real(row);
        });
      await settlement.retryUnsettledTransactions();
      expect(ctx.bitcoinDeepa.transferFunds).not.toHaveBeenCalled();
      expect(
        (
          await ctx
            .knex('transaction')
            .where({ payhere_pay_id: 'P-RACE' })
            .first()
        ).retry_count,
      ).toBe(0);
    });

    it('the migration never gives a member two active plans', async () => {
      const id = await linkedWebMember();
      const stray = await addWallet(OTHER_USER, { telegram: OTHER_USER });
      for (const [sub, userId, active] of [
        ['S-KEPT', id, true],
        ['S-STRAY', OTHER_USER, true],
        ['S-ENDED', OTHER_USER, false],
      ] as const) {
        const wallet = userId === id ? null : stray.id;
        // Each plan with its checkout and a payment
        await ctx.knex('buy_order').insert({
          order_id: `O-${sub}`,
          user_id: userId,
          kind: 'RECURRING',
          package_id: PACKAGE_WEEKLY,
          wallet_id: wallet,
        });
        await ctx.knex('subscription').insert({
          payhere_sub_id: sub,
          payhere_order_id: `O-${sub}`,
          user_id: userId,
          package_id: PACKAGE_WEEKLY,
          is_active: active,
          wallet_id: wallet,
        });
        await ctx.knex('transaction').insert({
          payhere_pay_id: `P-${sub}`,
          payhere_sub_id: sub,
          user_id: userId,
          wallet_id: wallet,
          status: 'SUCCESS',
          kind: 'RECURRING',
          settled: true,
        });
      }
      await ctx.knex('user').where({ id: OTHER_USER }).update({
        retired_at: new Date(),
        retired_into: id,
        telegram_id: null,
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      await ctx.knex.transaction((trx) => repairWallets(trx));
      const plans = await ctx
        .knex('subscription')
        .select('payhere_sub_id', 'user_id')
        .orderBy('payhere_sub_id');
      expect(plans).toEqual([
        { payhere_sub_id: 'S-ENDED', user_id: id },
        { payhere_sub_id: 'S-KEPT', user_id: id },
        { payhere_sub_id: 'S-STRAY', user_id: OTHER_USER },
      ]);
      // The plan left behind keeps its checkout and payments; the ended
      // plan's move with it
      const owners = async () => ({
        orders: await ctx
          .knex('buy_order')
          .whereIn('order_id', ['O-S-STRAY', 'O-S-ENDED'])
          .select('order_id', 'user_id')
          .orderBy('order_id'),
        payments: await ctx
          .knex('transaction')
          .whereIn('payhere_pay_id', ['P-S-STRAY', 'P-S-ENDED'])
          .select('payhere_pay_id', 'user_id')
          .orderBy('payhere_pay_id'),
      });
      expect(await owners()).toEqual({
        orders: [
          { order_id: 'O-S-ENDED', user_id: id },
          { order_id: 'O-S-STRAY', user_id: OTHER_USER },
        ],
        payments: [
          { payhere_pay_id: 'P-S-ENDED', user_id: id },
          { payhere_pay_id: 'P-S-STRAY', user_id: OTHER_USER },
        ],
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('S-STRAY'));
      await ctx.knex('transaction').where({ payhere_sub_id: 'S-KEPT' }).del();
      await ctx.knex('subscription').where({ payhere_sub_id: 'S-KEPT' }).del();
      await ctx.knex.transaction((trx) => repairWallets(trx));
      expect(
        (
          await ctx
            .knex('subscription')
            .where({ payhere_sub_id: 'S-STRAY' })
            .first()
        ).user_id,
      ).toBe(id);
      expect(await owners()).toEqual({
        orders: [
          { order_id: 'O-S-ENDED', user_id: id },
          { order_id: 'O-S-STRAY', user_id: id },
        ],
        payments: [
          { payhere_pay_id: 'P-S-ENDED', user_id: id },
          { payhere_pay_id: 'P-S-STRAY', user_id: id },
        ],
      });
    });

    it('an old token names nobody once its member (id = Telegram ID) was joined', async () => {
      const id = await linkedWebMember();
      await ctx.knex('user').where({ id: OTHER_USER }).update({
        retired_at: new Date(),
        retired_into: id,
        telegram_id: null,
      });
      expect(
        await ctx.app.get(SessionService).legacyMember(OTHER_USER),
      ).toBeNull();
    });
  });
});
