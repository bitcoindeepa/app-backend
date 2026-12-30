import * as request from 'supertest';
import { createHash, createHmac, randomUUID } from 'crypto';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { hashToken } from '../src/modules/auth/session.service';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

const CEYPASS = 'https://pass.example.test';
const WEBHOOK_SECRET = 'whsec_test_0123456789';
const LINK = 'lnk_OffersAbCdEfGh01';

type Answer = { status?: number; body: Record<string, unknown> } | Error;

/**
 * "We found @name in your CeyPass. Add it as a wallet?": the Telegram
 * accounts a member's CeyPass shares are offered, worked out live, and one
 * becomes a wallet only when they choose it.
 */
describe('Telegram wallet offers (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  let answers: Record<string, Answer[]>;
  let calls: string[];
  let member: string;
  let token: string;

  const answer = (key: string, ...next: Answer[]) => {
    (answers[key] ??= []).push(...next);
  };
  /** CeyPass's GET /v1/user: these Telegram accounts are linked */
  const linked = (...telegram: { id: string; username: string | null }[]) =>
    answer('GET /v1/user', {
      body: { link_id: LINK, email: null, name: null, telegram },
    });
  const sessionFor = async (
    userId: string,
    kind: 'web' | 'miniapp' = 'web',
  ): Promise<string> => {
    const raw = createHash('sha256')
      .update(`offers:${userId}:${kind}:${randomUUID()}`)
      .digest('base64url');
    const day = 24 * 60 * 60 * 1000;
    await ctx.knex('user_session').insert({
      user_id: userId,
      token_hash: hashToken(raw),
      kind,
      idle_expires_at: new Date(Date.now() + day),
      absolute_expires_at: new Date(Date.now() + 7 * day),
    });
    return raw;
  };
  const bearer = (t = token) => ({ Authorization: `Bearer ${t}` });
  const offers = async (t = token) =>
    (await http().get('/wallets/telegram-offers').set(bearer(t)).expect(200))
      .body.offers as { telegram_id: string; username: string | null }[];
  const add = (telegramId: string) =>
    http().post(`/wallets/telegram-offers/${telegramId}/add`).set(bearer());
  const walletsOf = async (userId: string) =>
    (
      await ctx
        .knex('member_wallet')
        .where({ user_id: userId })
        .whereNull('closed_at')
        .pluck<string[]>('telegram_id')
    ).sort();
  /** A webhook signed the way CeyPass signs it */
  const webhook = (type: string, data?: Record<string, string>) => {
    const raw = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type,
      link_id: LINK,
      created_at: new Date().toISOString(),
      ...(data ? { data } : {}),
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
    process.env.CEYPASS_API_KEY =
      'ak_live_0123456789abcdef.sk_live_test-secret';
    process.env.CEYPASS_WEBHOOK_SECRET = WEBHOOK_SECRET;

    // A member who joined on the web, linked to CeyPass, no Telegram yet
    member = randomUUID();
    await ctx.knex('user').insert({
      id: member,
      account_id: member,
      ceypass_link_id: LINK,
      first_name: 'Web',
      last_name: 'Member',
    });
    token = await sessionFor(member);
    // OTHER_USER: a Telegram member holding nothing; USER: approved KYC
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ kyc_status: 'APPROVED' });
    ctx.bitcoinDeepa.getUserBalance.mockResolvedValue({
      success: true,
      balance: 0,
      balance_lkr: '0.00',
    });

    answers = {};
    calls = [];
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      const key = `${init?.method ?? 'GET'} ${url.slice(CEYPASS.length).split('?')[0]}`;
      calls.push(key);
      const next = answers[key]?.shift();
      if (!next) throw new Error(`No CeyPass answer for ${key}`);
      if (next instanceof Error) throw next;
      return new Response(JSON.stringify(next.body), {
        status: next.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyTelegram')
      .mockResolvedValue(true);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('offers what could be added, read once and then kept for a while; nothing changes', async () => {
    linked(
      { id: OTHER_USER, username: 'other_account' },
      { id: USER, username: 'holds_data' },
    );
    expect(await offers()).toEqual([
      { telegram_id: OTHER_USER, username: 'other_account' },
    ]);
    // From the cache: CeyPass is asked once
    expect(await offers()).toHaveLength(1);
    expect(calls).toEqual(['GET /v1/user']);
    expect(await walletsOf(member)).toEqual([]);
    expect(
      await ctx.knex('user').where({ id: OTHER_USER }).first(),
    ).toMatchObject({ retired_at: null });
  });

  it('adds the one they choose, after asking CeyPass again', async () => {
    linked({ id: OTHER_USER, username: 'other_account' });
    expect(await offers()).toHaveLength(1);

    linked({ id: OTHER_USER, username: 'other_account' });
    await add(OTHER_USER).expect(200, { added: true });
    expect(await walletsOf(member)).toEqual([OTHER_USER]);
    expect(
      await ctx.knex('user').where({ id: OTHER_USER }).first(),
    ).toMatchObject({ retired_into: member });
    const dm = jest.mocked(ctx.app.get(TelegramLoggerService).notifyTelegram);
    expect(dm).toHaveBeenCalledWith(
      OTHER_USER,
      expect.stringMatching(/added to your Bitcoin Deepa web account/),
    );

    // Theirs now: no longer offered (the cache was dropped)
    linked({ id: OTHER_USER, username: 'other_account' });
    expect(await offers()).toEqual([]);
  });

  it('adds nothing that was unlinked meanwhile, holds data, or was never linked', async () => {
    linked({ id: USER, username: 'holds_data' });
    expect((await add(USER).expect(404)).body.code).toBe('offer_not_found');
    linked();
    expect((await add(OTHER_USER).expect(404)).body.code).toBe(
      'offer_not_found',
    );
    expect(await walletsOf(member)).toEqual([]);
    await add('not-an-id').expect(400);
  });

  it("user.updated with changed telegram drops the cache; other changes don't", async () => {
    linked();
    expect(await offers()).toEqual([]);

    await webhook('user.updated', { changed: 'email' }).expect(200);
    expect(await offers()).toEqual([]);
    expect(calls).toEqual(['GET /v1/user']);

    // The event also reads the list once (TelegramUnlinkService)
    linked({ id: OTHER_USER, username: null });
    await webhook('user.updated', { changed: 'telegram' }).expect(200);
    linked({ id: OTHER_USER, username: null });
    expect(await offers()).toEqual([
      { telegram_id: OTHER_USER, username: null },
    ]);
    expect(calls).toEqual(['GET /v1/user', 'GET /v1/user', 'GET /v1/user']);
  });

  it('none while CeyPass is down (and nothing cached), none for a dead link', async () => {
    answer('GET /v1/user', new Error('connect ECONNREFUSED'));
    expect(await offers()).toEqual([]);
    linked({ id: OTHER_USER, username: null });
    expect(await offers()).toHaveLength(1);

    await ctx
      .knex('user')
      .where({ id: member })
      .update({ ceypass_state: 'needs_reconnect' });
    expect(await offers()).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it('drops a cached offer once it is their wallet (added from the Mini App meanwhile)', async () => {
    linked({ id: OTHER_USER, username: 'other_account' });
    expect(await offers()).toHaveLength(1);
    await ctx.knex('member_wallet').insert({
      user_id: member,
      kind: 'telegram',
      telegram_id: OTHER_USER,
    });
    expect(await offers()).toEqual([]);
    expect(calls).toEqual(['GET /v1/user']);
  });

  it("isn't kept while the bot doesn't answer: asked again next time", async () => {
    const botOnly = { id: '100000081', username: 'bot_only' };
    const balance = jest.mocked(ctx.bitcoinDeepa.getUserBalance);
    balance.mockResolvedValue({
      success: false,
      message: 'timeout of 2000ms exceeded',
      unreachable: true,
    });
    linked(botOnly);
    const unsure = await http()
      .get('/wallets/telegram-offers')
      .set(bearer())
      .expect(200);
    // It may hold sats: only its own Mini App launch adds it
    expect(unsure.body).toEqual({
      offers: [],
      open_in_telegram: [{ telegram_id: '100000081', username: 'bot_only' }],
    });

    // The bot is back: read again, not 10 min later
    balance.mockResolvedValue({
      success: true,
      balance: 0,
      balance_lkr: '0.00',
    });
    linked(botOnly);
    expect(await offers()).toEqual([
      { telegram_id: '100000081', username: 'bot_only' },
    ]);
    // And now kept
    expect(await offers()).toHaveLength(1);
    expect(calls).toEqual(['GET /v1/user', 'GET /v1/user']);
  });

  it('a wallet only the bot has, holding sats: open in Telegram, never added from the web', async () => {
    const botSats = { id: '100000091', username: 'bot_sats' };
    jest
      .mocked(ctx.bitcoinDeepa.getUserBalance)
      .mockImplementation((who: string) =>
        Promise.resolve(
          who === botSats.id
            ? { success: true, balance: 1200, balance_lkr: '1.00' }
            : { success: true, balance: 0, balance_lkr: '0.00' },
        ),
      );
    linked(botSats, { id: OTHER_USER, username: 'other_account' });
    const res = await http()
      .get('/wallets/telegram-offers')
      .set(bearer())
      .expect(200);
    expect(res.body).toEqual({
      offers: [{ telegram_id: OTHER_USER, username: 'other_account' }],
      open_in_telegram: [{ telegram_id: botSats.id, username: 'bot_sats' }],
    });
    linked(botSats, { id: OTHER_USER, username: 'other_account' });
    expect((await add(botSats.id).expect(404)).body.code).toBe(
      'offer_not_found',
    );
    expect(await walletsOf(member)).toEqual([]);
  });

  it('adding needs an unlocked session when they have a passkey', async () => {
    await ctx.knex('user_passkey').insert({
      user_id: member,
      credential_id: 'cred-offers',
      public_key: Buffer.from('x'),
      name: 'Phone',
    });
    const locked = await add(OTHER_USER).expect(403);
    expect(locked.body.code).toBe('passkey_required');
    expect(calls).toEqual([]);

    await ctx
      .knex('user_session')
      .where({ user_id: member })
      .update({ unlocked_at: new Date() });
    linked({ id: OTHER_USER, username: 'other_account' });
    await add(OTHER_USER).expect(200, { added: true });
  });

  it('the Mini App gets 400 web_only', async () => {
    const miniApp = await sessionFor(member, 'miniapp');
    const res = await http()
      .get('/wallets/telegram-offers')
      .set(bearer(miniApp))
      .expect(400);
    expect(res.body.code).toBe('web_only');
  });
});
