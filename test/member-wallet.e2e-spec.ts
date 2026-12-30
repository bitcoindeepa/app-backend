import * as request from 'supertest';
import {
  createTestApp,
  resetData,
  payhereNotification,
  TestContext,
  USER,
  OTHER_USER,
  PACKAGE_WEEKLY,
} from './support/test-app';
import * as migration from '../src/migrations/20261216000001_create_member_wallet';
import * as selection from '../src/migrations/20261217000001_member_wallet_selection';
import * as ceypassTelegram from '../src/migrations/20261218000001_member_wallet_ceypass_telegram';
import { accountIdForTelegramId } from '../src/modules/user/member-id';
import { SettlementService } from '../src/modules/settlement/settlement.service';
import { MemberWalletService } from '../src/modules/member-wallet/member-wallet.service';
import { UserService } from '../src/modules/user/user.service';

/** Members who joined without Telegram: user.id is their (v4) account ID */
const APP_MEMBER = '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f';
const APP_WITH_TG = '1c8f4d2f-5b3e-4d9f-8a21-3b4c5d6e7f80';
const RETIRED_TG = '100000077';

interface WalletRow {
  id: string;
  user_id: string;
  kind: 'telegram' | 'web';
  telegram_id: string | null;
  app_account_id: string | null;
  closed_at: Date | null;
}

describe('Member wallets (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const wallets = (userId: string) =>
    ctx
      .knex<WalletRow>('member_wallet')
      .where('user_id', userId)
      .orderBy('created_at');

  /** A plan checkout for USER, paid once (payment P1) */
  async function paidPlan(): Promise<string> {
    const res = await http()
      .post('/subscription/payhere-link')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .send({ package_id: PACKAGE_WEEKLY })
      .expect(201);
    const orderId = new URL(res.body.link as string).searchParams.get(
      'order_id',
    )!;
    await http()
      .post('/transaction/payhere-webhook')
      .type('form')
      .send(
        payhereNotification({
          order_id: orderId,
          payment_id: 'P1',
          subscription_id: 'S1',
        }),
      )
      .expect(200);
    return orderId;
  }

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(() => resetData(ctx));

  it('the migration gives every member the wallet the backend uses, and every record its wallet', async () => {
    // The later migrations sit on what the create migration adds: taken
    // down first, put back after
    await ceypassTelegram.down(ctx.knex);
    await selection.down(ctx.knex);
    await migration.down(ctx.knex);
    try {
      await ctx.knex('user').insert([
        // Old shape, Telegram ID column not filled
        { id: '111', first_name: 'Old' },
        { id: APP_MEMBER, account_id: APP_MEMBER, first_name: 'Web' },
        // A web member who added Telegram: still named by user.id
        {
          id: APP_WITH_TG,
          account_id: APP_WITH_TG,
          telegram_id: RETIRED_TG,
          first_name: 'Joined',
        },
        // Folded into APP_WITH_TG by the switchover: its Telegram ID moved
        {
          id: RETIRED_TG,
          first_name: 'Retired',
          retired_at: new Date(),
          retired_into: APP_WITH_TG,
        },
      ]);
      await ctx.knex('buy_order').insert([
        { order_id: 'O-USER', user_id: USER, package_id: PACKAGE_WEEKLY },
        { order_id: 'O-APP', user_id: APP_MEMBER, package_id: PACKAGE_WEEKLY },
      ]);
    } finally {
      await migration.up(ctx.knex);
      await selection.up(ctx.knex);
      await ceypassTelegram.up(ctx.knex);
    }

    expect(await wallets(USER)).toMatchObject([
      { kind: 'telegram', telegram_id: USER, app_account_id: null },
    ]);
    expect(await wallets('111')).toMatchObject([
      { kind: 'telegram', telegram_id: '111', closed_at: null },
    ]);
    expect(await wallets(APP_MEMBER)).toMatchObject([
      { kind: 'web', app_account_id: APP_MEMBER, telegram_id: null },
    ]);
    expect(await wallets(APP_WITH_TG)).toMatchObject([
      { kind: 'web', app_account_id: APP_WITH_TG },
    ]);
    // The retired member's Telegram wallet is there, closed
    const [retired] = await wallets(RETIRED_TG);
    expect(retired).toMatchObject({
      kind: 'telegram',
      telegram_id: RETIRED_TG,
    });
    expect(retired.closed_at).not.toBeNull();

    const orders = await ctx
      .knex('buy_order as o')
      .join('member_wallet as w', 'o.wallet_id', 'w.id')
      .orderBy('o.order_id')
      .select('o.order_id', 'w.user_id');
    expect(orders).toEqual([
      { order_id: 'O-APP', user_id: APP_MEMBER },
      { order_id: 'O-USER', user_id: USER },
    ]);
  });

  it('refuses a wallet without its ID, or a second open wallet for one Telegram account', async () => {
    await expect(
      ctx.knex('member_wallet').insert({ user_id: USER, kind: 'telegram' }),
    ).rejects.toThrow(/member_wallet_kind_check/);
    await ctx
      .knex('member_wallet')
      .insert({ user_id: USER, kind: 'telegram', telegram_id: USER });
    await expect(
      ctx
        .knex('member_wallet')
        .insert({ user_id: OTHER_USER, kind: 'telegram', telegram_id: USER }),
    ).rejects.toThrow(/uq_member_wallet_telegram_open/);
  });

  it('a plan, its checkout and its payments use the member wallet, and settle to it as before', async () => {
    await paidPlan();
    const [wallet] = await wallets(USER);
    expect(wallet).toMatchObject({ kind: 'telegram', telegram_id: USER });
    expect(
      await ctx.knex('buy_order').where('user_id', USER).first('wallet_id'),
    ).toEqual({ wallet_id: wallet.id });
    expect(
      await ctx
        .knex('subscription')
        .where('payhere_sub_id', 'S1')
        .first('wallet_id'),
    ).toEqual({ wallet_id: wallet.id });
    expect(
      await ctx
        .knex('transaction')
        .where('payhere_pay_id', 'P1')
        .first('wallet_id'),
    ).toEqual({ wallet_id: wallet.id });

    await ctx.app.get(SettlementService).retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds).toHaveBeenCalledTimes(1);
    expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][1]).toBe(USER);
  });

  it("settles a payment to its own wallet, not the member's first one", async () => {
    await paidPlan();
    const [other] = await ctx
      .knex('member_wallet')
      .insert({ user_id: USER, kind: 'telegram', telegram_id: '42' })
      .returning<{ id: string }[]>('id');
    await ctx
      .knex('transaction')
      .where('payhere_pay_id', 'P1')
      .update({ wallet_id: other.id });

    await ctx.app.get(SettlementService).retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][1]).toBe(
      accountIdForTelegramId('42'),
    );
  });

  it("never settles to another member's wallet", async () => {
    await paidPlan();
    const [theirs] = await ctx
      .knex('member_wallet')
      .insert({ user_id: OTHER_USER, kind: 'telegram', telegram_id: '42' })
      .returning<{ id: string }[]>('id');
    await ctx
      .knex('transaction')
      .where('payhere_pay_id', 'P1')
      .update({ wallet_id: theirs.id });
    await ctx.app.get(SettlementService).retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][1]).toBe(USER);
  });

  it('a payment from before wallets settles to the member, as before', async () => {
    await paidPlan();
    await ctx
      .knex('transaction')
      .where('payhere_pay_id', 'P1')
      .update({ wallet_id: null });
    await ctx.app.get(SettlementService).retryUnsettledTransactions();
    expect(ctx.bitcoinDeepa.transferFunds.mock.calls[0][1]).toBe(USER);
  });

  it('new Telegram members get their wallet; new web members none until they ask', async () => {
    const users = ctx.app.get(UserService);
    const tg = await users.upsertTelegramUser({
      id: '555',
      first_name: 'New',
    } as never);
    expect(await wallets(tg.id)).toMatchObject([
      { kind: 'telegram', telegram_id: '555' },
    ]);
    // No wallet is made silently: "Set up your wallet" (POST /wallets/web)
    const { member: web, created } = await users.createCeyPassMember({
      linkId: 'lnk_wallet',
    });
    expect(created).toBe(true);
    // Two first sign-ins at once: the second finds the member, not a new one
    expect(
      await users.createCeyPassMember({ linkId: 'lnk_wallet' }),
    ).toMatchObject({ member: { id: web.id }, created: false });
    expect(await wallets(web.id)).toEqual([]);
    // Idempotent
    await users.upsertTelegramUser({ id: '555', first_name: 'New' } as never);
    expect(await wallets(tg.id)).toHaveLength(1);
  });

  it("primaryWalletOf leaves out another live member's Telegram wallet", async () => {
    await ctx
      .knex('member_wallet')
      .insert({ user_id: OTHER_USER, kind: 'telegram', telegram_id: USER });
    const svc = ctx.app.get(MemberWalletService);
    expect(
      await svc.primaryWalletOf({ id: USER, telegram_id: USER }),
    ).toBeUndefined();
    expect(await svc.primaryWalletIdFor(USER)).toBeNull();
  });

  it('follows a re-key (user.id moves, the wallet follows)', async () => {
    await ctx.app.get(MemberWalletService).primaryWalletIdFor(USER);
    const newId = accountIdForTelegramId(USER);
    await ctx.knex('user').where('id', USER).update({ id: newId });
    expect(await wallets(newId)).toMatchObject([
      { kind: 'telegram', telegram_id: USER },
    ]);
  });
});
