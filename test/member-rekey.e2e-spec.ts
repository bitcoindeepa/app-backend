import * as request from 'supertest';
import {
  createTestApp,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
  OTHER_USER,
} from './support/test-app';
import { signedInitData } from './support/init-data';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';
import { accountIdForTelegramId } from '../src/modules/user/member-id';
import {
  membersToRekey,
  rekeyMember,
  type RekeyResult,
} from '../src/modules/user/rekey-members';
import * as fkMigration from '../src/migrations/20261214000004_member_fks_on_update_cascade';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';
import { UserService } from '../src/modules/user/user.service';

const USER_ACCOUNT = accountIdForTelegramId(USER);
const OTHER_ACCOUNT = accountIdForTelegramId(OTHER_USER);

describe('One member ID: re-keying Telegram members to their account ID (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());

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
      body: { created: false, can_message: true },
    });
  });

  const rekeyAll = async (execute = true) => {
    const results: RekeyResult[] = [];
    for (const id of await membersToRekey(ctx.knex)) {
      results.push(await rekeyMember(ctx.knex, id, { execute }));
    }
    return results;
  };

  /** A member with a row in every table that names them */
  async function giveUserData() {
    await ctx.knex('buy_order').insert({
      order_id: 'ord-1',
      user_id: USER,
      package_id: PACKAGE_WEEKLY,
    });
    await ctx.knex('subscription').insert({
      payhere_sub_id: 'sub-1',
      user_id: USER,
      package_id: PACKAGE_WEEKLY,
      is_active: true,
      payhere_order_id: 'ord-1',
    });
    await ctx.knex('transaction').insert({
      payhere_pay_id: 'pay-1',
      user_id: USER,
      payhere_sub_id: 'sub-1',
      status: 'SUCCESS',
      gross_amount: '1000.00',
    });
    await ctx.knex('user_bank_account').insert({
      user_id: USER,
      bank_code: 7010,
      bank_name: 'Bank of Ceylon',
      account_number: '1234567890',
      account_name: 'Test User',
      statement_key: `bank-statements/${USER}/00000000-0000-0000-0000-000000000000.pdf`,
      status: 'VERIFIED',
    });
  }

  it('the migration made every foreign key to user.id follow it (ON UPDATE CASCADE)', async () => {
    const { rows } = await ctx.knex.raw<{
      rows: { table: string; update_rule: string }[];
    }>(
      `SELECT c.conrelid::regclass::text AS "table", c.confupdtype AS update_rule
         FROM pg_constraint c
        WHERE c.contype = 'f' AND c.confrelid = '"user"'::regclass`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(7);
    expect(rows.filter((r) => r.update_rule !== 'c')).toEqual([]);

    // down() puts NO ACTION back and keeps each ON DELETE rule
    const deleteRules = async () =>
      (
        await ctx.knex.raw<{ rows: { t: string; u: string; d: string }[] }>(
          `SELECT c.conrelid::regclass::text AS t, c.confupdtype AS u, c.confdeltype AS d
             FROM pg_constraint c
            WHERE c.contype = 'f' AND c.confrelid = '"user"'::regclass
            ORDER BY 1`,
        )
      ).rows;
    const before = await deleteRules();
    await fkMigration.down(ctx.knex);
    try {
      const down = await deleteRules();
      expect(down.map((r) => r.u)).toEqual(down.map(() => 'a'));
      expect(down.map((r) => r.d)).toEqual(before.map((r) => r.d));
    } finally {
      await fkMigration.up(ctx.knex);
    }
    expect(await deleteRules()).toEqual(before);
  });

  it('a dry run changes nothing; --execute moves the member and everything that names them', async () => {
    await giveUserData();
    await ctx.knex('user').where({ id: USER }).update({ avatar_seed: null });
    await ctx
      .knex('user')
      .where({ id: OTHER_USER })
      .update({ avatar_seed: 'chosen-seed' });

    const dry = await rekeyAll(false);
    expect(dry.map((r) => r.outcome)).toEqual(['would_rekey', 'would_rekey']);
    expect(await ctx.knex('user').where({ id: USER }).first()).toBeDefined();

    const done = await rekeyAll();
    expect(done).toEqual([
      { oldId: USER, newId: USER_ACCOUNT, outcome: 'rekeyed' },
      { oldId: OTHER_USER, newId: OTHER_ACCOUNT, outcome: 'rekeyed' },
    ]);
    const member = await ctx.knex('user').where({ id: USER_ACCOUNT }).first();
    expect(member).toMatchObject({
      account_id: USER_ACCOUNT,
      telegram_id: USER,
      // The app drew the avatar from the old id: same picture
      avatar_seed: USER,
    });
    // A chosen seed is kept
    expect(
      (await ctx.knex('user').where({ id: OTHER_ACCOUNT }).first()).avatar_seed,
    ).toBe('chosen-seed');
    expect(await ctx.knex('user').where({ id: USER }).first()).toBeUndefined();
    for (const table of [
      'buy_order',
      'subscription',
      'transaction',
      'user_bank_account',
      'user_session',
    ]) {
      expect(
        (await ctx.knex(table).where({ user_id: USER_ACCOUNT })).length,
      ).toBeGreaterThan(0);
      expect(await ctx.knex(table).where({ user_id: USER })).toEqual([]);
    }

    // Idempotent: nothing left to do
    expect(await membersToRekey(ctx.knex)).toEqual([]);
  });

  it('keeps the member signed in, and /auth/me names them by account ID', async () => {
    await rekeyAll();
    const me = await http()
      .get('/auth/me')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .expect(200);
    expect(me.body.user).toEqual({
      id: USER_ACCOUNT,
      telegram_id: USER_ACCOUNT,
      account_id: USER_ACCOUNT,
      username: null,
    });
    const profile = await http()
      .get('/user/me')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .expect(200);
    expect(profile.body).toMatchObject({ id: USER_ACCOUNT, telegram_id: USER });
  });

  it('a legacy JWT (Telegram ID) still finds the re-keyed member', async () => {
    await rekeyAll();
    const me = await http()
      .get('/auth/me')
      .set('Authorization', `Bearer ${ctx.legacyTokenFor(USER)}`)
      .expect(200);
    expect(me.body.user.id).toBe(USER_ACCOUNT);
  });

  it('skips a row that does not add up, and a member whose row is busy', async () => {
    await ctx
      .knex('user')
      .where({ id: OTHER_USER })
      .update({ account_id: '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f' });
    const odd = await rekeyMember(ctx.knex, OTHER_USER, { execute: true });
    expect(odd.outcome).toBe('skipped');
    expect(
      await ctx.knex('user').where({ id: OTHER_USER }).first(),
    ).toBeDefined();

    const trx = await ctx.knex.transaction();
    try {
      await trx('user').where({ id: USER }).forUpdate().first();
      const busy = await rekeyMember(ctx.knex, USER, { execute: true });
      expect(busy.outcome).toBe('busy');
    } finally {
      await trx.rollback();
    }
    expect((await rekeyMember(ctx.knex, USER, { execute: true })).outcome).toBe(
      'rekeyed',
    );
  });

  describe('logins work for both shapes', () => {
    const miniAppLogin = (telegramId: string) =>
      http()
        .post('/auth/telegram/miniapp')
        .send({ initData: signedInitData(telegramId) })
        .expect(200);

    it('an old-shape member logs in as user.id = Telegram ID', async () => {
      const res = await miniAppLogin(USER);
      expect(res.body.user).toEqual({ telegram_id: USER });
      expect(res.body.isRegistered).toBe(true);
      expect(await ctx.knex('user').where({ telegram_id: USER })).toHaveLength(
        1,
      );
    });

    it('a re-keyed member is found by telegram_id, never made twice', async () => {
      await rekeyAll();
      const res = await miniAppLogin(USER);
      expect(res.body.user).toEqual({ telegram_id: USER_ACCOUNT });
      expect(res.body.isRegistered).toBe(true);
      const me = await http()
        .get('/auth/me')
        .set('Authorization', `Bearer ${res.body.token}`)
        .expect(200);
      expect(me.body.user.id).toBe(USER_ACCOUNT);
      expect(await ctx.knex('user').where({ telegram_id: USER })).toHaveLength(
        1,
      );
      // The bot is told about them by account ID
      const [, , caller] = ctx.p2pBot.request.mock.calls[0];
      expect(caller).toMatchObject({ kind: 'initData' });
    });

    it('a new Telegram member gets their account ID as user.id', async () => {
      const NEW = '100000777';
      const res = await miniAppLogin(NEW);
      const id = accountIdForTelegramId(NEW);
      expect(res.body.user).toEqual({ telegram_id: id });
      expect(res.body.isRegistered).toBe(false);
      expect(await ctx.knex('user').where({ id }).first()).toMatchObject({
        account_id: id,
        telegram_id: NEW,
      });
      // Again: the same member
      await miniAppLogin(NEW);
      expect(await ctx.knex('user').where({ telegram_id: NEW })).toHaveLength(
        1,
      );
    });

    it('telegramMemberExists finds both shapes', async () => {
      await rekeyMember(ctx.knex, USER, { execute: true });
      const users = ctx.app.get(UserService);
      for (const id of [USER, OTHER_USER]) {
        expect(await users.telegramMemberExists(id)).toBe(true);
      }
      expect(await users.telegramMemberExists('100000999')).toBe(false);
    });

    // It answered anyone whether a Telegram ID had signed up (#91).
    it('GET /user/exists/:telegramId is gone', async () => {
      await http().get(`/user/exists/${USER}`).expect(404);
    });
  });

  it('labels bot-history counterparties and keeps P2P working for a re-keyed member', async () => {
    await ctx
      .knex('user')
      .where({ id: OTHER_USER })
      .update({ username: 'other_one' });
    await rekeyAll();
    const auth = { Authorization: `Bearer ${ctx.tokenFor(USER)}` };
    ctx.bitcoinDeepa.getUserTransactions.mockResolvedValueOnce({
      success: true,
      count: 2,
      limit: 50,
      offset: 0,
      transactions: [
        // An older bot: Telegram ID only
        {
          id: 1,
          direction: 'incoming',
          from_id: Number(OTHER_USER),
          to_id: Number(USER),
          type: 'p2p_send',
          amount: 1,
          success: true,
        },
        // Account IDs
        {
          id: 2,
          direction: 'outgoing',
          from_id: 0,
          to_id: 0,
          from_account: USER_ACCOUNT,
          to_account: OTHER_ACCOUNT,
          type: 'p2p_send',
          amount: 1,
          success: true,
        },
      ],
    });
    const history = await http()
      .get('/transaction/bot-history?limit=50&offset=0')
      .set(auth)
      .expect(200);
    expect(
      history.body.transactions.map(
        (t: { counterparty_username: string | null }) =>
          t.counterparty_username,
      ),
    ).toEqual(['other_one', 'other_one']);
    expect(ctx.bitcoinDeepa.getUserTransactions).toHaveBeenCalledWith(
      USER_ACCOUNT,
      50,
      0,
    );

    // Resolved by @username: the send still names them by Telegram ID
    const resolved = await http()
      .post('/p2p/resolve')
      .set(auth)
      .send({ to: '@other_one' })
      .expect(200);
    expect(resolved.body).toMatchObject({
      telegram_id: Number(OTHER_USER),
      account_id: OTHER_ACCOUNT,
    });

    // No bot wallet: a Telegram member logs in again (/init), never an app
    // wallet (the bot refuses a v5 account ID there)
    ctx.p2pBot.request.mockResolvedValue({
      status: 403,
      body: { code: 'sender_not_found', message: 'no wallet' },
    });
    const me = await http().get('/p2p/me').set(auth).expect(403);
    expect(me.body.code).toBe('relogin_required');
    expect(ctx.p2pBot.request).toHaveBeenCalledTimes(1);
    expect(ctx.p2pBot.request).toHaveBeenCalledWith(
      'GET',
      '/api/v1/p2p/me',
      { kind: 'user', userId: USER_ACCOUNT },
      undefined,
    );
  });

  it('DMs go to telegram_id, not user.id', async () => {
    await rekeyAll();
    const logger = ctx.app.get(TelegramLoggerService);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    try {
      // The real notifyUser (the test app stubs the instance's)
      const sent = await TelegramLoggerService.prototype.notifyUser.call(
        logger,
        USER_ACCOUNT,
        'hello',
      );
      expect(sent).toBe(true);
      const body = JSON.parse(
        (fetchMock.mock.calls[0][1] as { body: string }).body,
      ) as { chat_id: string };
      expect(body.chat_id).toBe(USER);

      // A member without Telegram gets nothing
      const APP = '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f';
      await ctx
        .knex('user')
        .insert({ id: APP, account_id: APP, first_name: 'App' });
      fetchMock.mockClear();
      expect(
        await TelegramLoggerService.prototype.notifyUser.call(
          logger,
          APP,
          'hello',
        ),
      ).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('the admin views carry telegramId and every search matches it', async () => {
    await giveUserData();
    await rekeyMember(ctx.knex, USER, { execute: true });
    await ctx.knex('user_bank_account').update({ status: 'PENDING_REVIEW' });
    const cookies = await signInAdmin(ctx);
    const get = async (path: string) =>
      (
        await http()
          .get(path)
          .set('Origin', ADMIN_ORIGIN)
          .set('Cookie', cookies)
          .expect(200)
      ).body as { items: Record<string, unknown>[] };

    const members = await get(`/admin/members?q=${USER}`);
    expect(members.items).toEqual([
      expect.objectContaining({ id: USER_ACCOUNT, telegramId: USER }),
    ]);
    // Old shape: the id is the Telegram ID
    expect((await get(`/admin/members?q=${OTHER_USER}`)).items).toEqual([
      expect.objectContaining({ id: OTHER_USER, telegramId: OTHER_USER }),
    ]);
    expect((await get(`/admin/members?q=${USER_ACCOUNT}`)).items).toHaveLength(
      1,
    );

    const tx = await get(`/admin/transactions?q=${USER}`);
    expect(tx.items).toEqual([
      expect.objectContaining({
        user: expect.objectContaining({
          id: USER_ACCOUNT,
          telegramId: USER,
        }) as unknown,
      }),
    ]);

    // Bank reviews are flat: telegramId next to userId
    const reviews = await get(`/admin/bank-reviews?q=${USER}`);
    expect(reviews.items).toEqual([
      expect.objectContaining({ userId: USER_ACCOUNT, telegramId: USER }),
    ]);

    // A member without Telegram: null
    const APP = '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f';
    await ctx
      .knex('user')
      .insert({ id: APP, account_id: APP, first_name: 'App' });
    expect((await get(`/admin/members?q=${APP}`)).items).toEqual([
      expect.objectContaining({ id: APP, telegramId: null }),
    ]);
  });
});
