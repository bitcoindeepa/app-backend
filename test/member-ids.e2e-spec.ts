import * as request from 'supertest';
import { createHmac } from 'crypto';
import {
  createTestApp,
  resetData,
  TestContext,
  USER,
  OTHER_USER,
} from './support/test-app';
import * as migration from '../src/migrations/20261214000001_add_user_account_ids';
import { accountIdForTelegramId } from '../src/modules/user/member-id';

/** A member who joined without Telegram: user.id is their (v4) account ID */
const APP_MEMBER = '0b7f3c1e-4a2d-4c8e-9f10-2a3b4c5d6e7f';

/** Mini App initData signed the way Telegram does */
function signedInitData(userId: string): string {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000) - 5),
    user: JSON.stringify({ id: Number(userId), first_name: 'Mini' }),
  };
  const dcs = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData')
    .update(process.env.TELEGRAM_BOT_TOKEN!)
    .digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

describe('Member account IDs (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const auth = (userId = USER) => ({
    Authorization: `Bearer ${ctx.tokenFor(userId)}`,
  });
  // By Telegram ID: a new member's user.id is their account ID
  const ids = (telegramId: string) =>
    ctx
      .knex('user')
      .where({ telegram_id: telegramId })
      .orWhere({ id: telegramId })
      .first<{
        account_id: string | null;
        telegram_id: string | null;
      }>('account_id', 'telegram_id');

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
      body: { created: true, can_message: true },
    });
  });

  it('the migration gives existing Telegram members their account ID', async () => {
    await migration.down(ctx.knex);
    try {
      await ctx.knex('user').insert({ id: '111', first_name: 'Alice' });
    } finally {
      await migration.up(ctx.knex);
    }
    // The bot's own vector (internal/telegram/account_test.go)
    expect(await ids('111')).toEqual({
      account_id: '5e687c9e-1a1f-5f4c-8f72-a92e9e6e07db',
      telegram_id: '111',
    });
    expect(await ids(USER)).toEqual({
      account_id: accountIdForTelegramId(USER),
      telegram_id: USER,
    });
  });

  it('a Telegram login stores them for a new member and fills them in for an old row', async () => {
    const NEW_USER = '100000777';
    await http()
      .post('/auth/telegram/miniapp')
      .send({ initData: signedInitData(NEW_USER) })
      .expect(200);
    expect(await ids(NEW_USER)).toEqual({
      account_id: accountIdForTelegramId(NEW_USER),
      telegram_id: NEW_USER,
    });

    // A row the previous release wrote while the migration ran: none stored
    await ctx
      .knex('user')
      .where({ id: OTHER_USER })
      .update({ account_id: null, telegram_id: null });
    await http()
      .post('/auth/telegram/miniapp')
      .send({ initData: signedInitData(OTHER_USER) })
      .expect(200);
    expect(await ids(OTHER_USER)).toEqual({
      account_id: accountIdForTelegramId(OTHER_USER),
      telegram_id: OTHER_USER,
    });
  });

  it('labels a bot-history transfer with a member without Telegram by account ID', async () => {
    await ctx.knex('user').insert({
      id: APP_MEMBER,
      account_id: APP_MEMBER,
      first_name: 'App',
      username: 'app_only',
    });
    ctx.bitcoinDeepa.getUserTransactions.mockResolvedValueOnce({
      success: true,
      count: 1,
      limit: 50,
      offset: 0,
      transactions: [
        {
          id: 1,
          time: '2026-12-01T10:00:00Z',
          direction: 'incoming',
          from_id: 0,
          to_id: Number(USER),
          from_account: APP_MEMBER,
          to_account: accountIdForTelegramId(USER),
          type: 'p2p_send',
          amount: 1000,
          amount_lkr: '300',
          success: true,
        },
      ],
    });
    const history = await http()
      .get('/transaction/bot-history?limit=50&offset=0')
      .set(auth())
      .expect(200);
    expect(history.body.transactions[0].counterparty_username).toBe('app_only');
    expect(ctx.bitcoinDeepa.getUserTransactions).toHaveBeenCalledWith(
      USER,
      50,
      0,
    );
  });

  it("can't be found as a send recipient yet", async () => {
    await ctx.knex('user').insert({
      id: APP_MEMBER,
      account_id: APP_MEMBER,
      first_name: 'App',
      username: 'app_only',
    });
    const res = await http()
      .post('/p2p/resolve')
      .set(auth())
      .send({ to: '@app_only' })
      .expect(404);
    expect(res.body.code).toBe('recipient_not_found');
  });
});
