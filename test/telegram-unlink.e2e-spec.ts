import * as request from 'supertest';
import { createHmac, randomUUID } from 'crypto';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { signedInitData } from './support/init-data';
import { RedisService } from '../src/modules/redis/redis.service';
import { CacheKeys } from '../src/modules/redis/utils/cache-keys.util';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

const CEYPASS = 'https://pass.example.test';
const WEBHOOK_SECRET = 'whsec_test_0123456789';
const LINK = 'lnk_UnlinkAbCdEfGh01';
const OTHER_LINK = 'lnk_SomeoneElse0123';

type Answer = { status?: number; body: Record<string, unknown> } | Error;

/**
 * A Telegram account removed from a member's CeyPass keeps its wallet, but
 * the Mini App opened from it must connect CeyPass again. Only an account
 * CeyPass once confirmed: one it never knew changes nothing.
 */
describe('Telegram account removed from CeyPass (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  let answers: Record<string, Answer[]>;
  let calls: string[];

  const answer = (key: string, ...next: Answer[]) => {
    (answers[key] ??= []).push(...next);
  };
  /** CeyPass's answer to POST /v1/auth/telegram */
  const onCeyPass = (linkId: string | null) =>
    answer(
      'POST /v1/auth/telegram',
      linkId
        ? {
            body: {
              status: 'signed_in',
              link_id: linkId,
              scopes: ['openid', 'contact'],
              created: false,
              consent_token: 'ct_1',
            },
          }
        : {
            body: {
              status: 'email_required',
              login_token: 'lt',
              expires_in: 600,
            },
          },
    );
  const launch = async (telegramId = USER) =>
    (
      await http()
        .post('/auth/telegram/miniapp')
        .send({ initData: signedInitData(telegramId) })
        .expect(200)
    ).body as { token: string; ceypass: Record<string, unknown> };
  /** A route a Mini App member without CeyPass can't use */
  const gated = (token: string) =>
    http()
      .post('/user/telegram-question')
      .set('Authorization', `Bearer ${token}`)
      .send({ answer: 'no' });
  const stateOf = async (telegramId: string) =>
    (
      await ctx
        .knex('member_wallet')
        .where({ telegram_id: telegramId })
        .whereNull('closed_at')
        .first<{ ceypass_telegram: string | null }>('ceypass_telegram')
    )?.ceypass_telegram;
  /** Launched again within 10 min: forget the last check */
  const later = (telegramId = USER) =>
    ctx.app.get(RedisService).del(CacheKeys.wallet.telegramChecked(telegramId));
  const webhook = (data: Record<string, string>) => {
    const raw = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'user.updated',
      link_id: LINK,
      created_at: new Date().toISOString(),
      data,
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
    ctx.p2pBot.isConfigured.mockReturnValue(true);
    ctx.p2pBot.request.mockReset();
    ctx.p2pBot.request.mockResolvedValue({
      status: 201,
      body: { telegram_id: Number(USER), created: true, can_message: false },
    });
    for (const key of [
      'CEYPASS_URL',
      'CEYPASS_CLIENT_ID',
      'CEYPASS_API_KEY',
      'CEYPASS_SCOPE',
      'CEYPASS_WEBHOOK_SECRET',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = 'ak_live_0123456789abcdef.sk_live_test';
    process.env.CEYPASS_SCOPE = 'openid contact';
    process.env.CEYPASS_WEBHOOK_SECRET = WEBHOOK_SECRET;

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
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);

    // USER: a Mini App member with a Telegram wallet, linked to CeyPass
    onCeyPass(null);
    await launch();
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: LINK });
    calls = [];
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('a Telegram account CeyPass never knew: nothing changes', async () => {
    onCeyPass(null);
    const res = await launch();
    expect(res.ceypass).toEqual({ status: 'connected' });
    expect(await stateOf(USER)).toBeNull();
    await gated(res.token).expect(200);
    // Asked at most every 10 min
    expect((await launch()).ceypass).toEqual({ status: 'connected' });
    expect(calls.filter((c) => c === 'POST /v1/auth/telegram')).toHaveLength(1);
  });

  it('confirmed, then removed: connect again, every session at once; linked again: back in', async () => {
    onCeyPass(LINK);
    const before = await launch();
    expect(before.ceypass).toEqual({ status: 'connected' });
    expect(await stateOf(USER)).toBe('linked');

    await later();
    onCeyPass(null);
    const after = await launch();
    expect(after.ceypass).toEqual({
      status: 'connect_required',
      reconnect: true,
      reason: 'telegram_removed',
    });
    expect(await stateOf(USER)).toBe('unlinked');
    // The wallet stays theirs
    expect(
      await ctx.knex('member_wallet').where({ telegram_id: USER }).first(),
    ).toMatchObject({ user_id: USER, closed_at: null });
    // Both sessions from this Telegram account, the older one too
    expect((await gated(after.token).expect(403)).body.code).toBe(
      'ceypass_required',
    );
    expect((await gated(before.token).expect(403)).body.code).toBe(
      'ceypass_required',
    );

    // While removed, every launch asks (no 10 min wait)
    onCeyPass(null);
    expect((await launch()).ceypass).toMatchObject({ reconnect: true });
    onCeyPass(LINK);
    const back = await launch();
    expect(back.ceypass).toEqual({ status: 'connected' });
    expect(await stateOf(USER)).toBe('linked');
    await gated(back.token).expect(200);
    await gated(before.token).expect(200);
  });

  it('moved to another CeyPass account: told so, and gated', async () => {
    onCeyPass(LINK);
    await launch();
    await later();
    onCeyPass(OTHER_LINK);
    const res = await launch();
    expect(res.ceypass).toEqual({
      status: 'conflict',
      code: 'ceypass_other_account',
    });
    expect(await stateOf(USER)).toBe('unlinked');
    await gated(res.token).expect(403);
  });

  it('CeyPass not answering changes nothing, either way', async () => {
    onCeyPass(LINK);
    await launch();
    await later();
    answer('POST /v1/auth/telegram', new TypeError('fetch failed'));
    expect((await launch()).ceypass).toEqual({ status: 'connected' });
    expect(await stateOf(USER)).toBe('linked');

    await ctx
      .knex('member_wallet')
      .where({ telegram_id: USER })
      .update({ ceypass_telegram: 'unlinked' });
    answer('POST /v1/auth/telegram', new TypeError('fetch failed'));
    expect((await launch()).ceypass).toMatchObject({ reconnect: true });
    expect(await stateOf(USER)).toBe('unlinked');
  });

  it('an account with a second factor (no initData answer): their own list decides', async () => {
    const secondFactor = () =>
      answer('POST /v1/auth/telegram', {
        status: 403,
        body: {
          error: 'second_factor_required',
          message: 'Sign in with your passkey or authenticator app',
        },
      });
    const list = (...ids: string[]) =>
      answer('GET /v1/user', {
        body: {
          link_id: LINK,
          email: null,
          name: null,
          telegram: ids.map((id) => ({ id, username: null })),
        },
      });
    await ctx
      .knex('member_wallet')
      .where({ telegram_id: USER })
      .update({ ceypass_telegram: 'unlinked' });

    // Still not on their CeyPass: still gated
    secondFactor();
    secondFactor();
    list(OTHER_USER);
    expect((await launch()).ceypass).toMatchObject({ reconnect: true });
    expect(await stateOf(USER)).toBe('unlinked');

    // Added back (its user.updated lost): let in
    secondFactor();
    secondFactor();
    list(USER);
    const res = await launch();
    expect(res.ceypass).toEqual({ status: 'connected' });
    expect(await stateOf(USER)).toBe('linked');
    await gated(res.token).expect(200);
  });

  it('a second factor confirms a never-confirmed wallet from their list', async () => {
    answer('POST /v1/auth/telegram', {
      status: 403,
      body: { error: 'second_factor_required', message: 'x' },
    });
    answer('POST /v1/auth/telegram', {
      status: 403,
      body: { error: 'second_factor_required', message: 'x' },
    });
    answer('GET /v1/user', {
      body: {
        link_id: LINK,
        email: null,
        name: null,
        telegram: [{ id: USER, username: null }],
      },
    });
    expect((await launch()).ceypass).toEqual({ status: 'connected' });
    expect(await stateOf(USER)).toBe('linked');
  });

  describe('user.updated (members who granted scope telegram)', () => {
    beforeEach(async () => {
      // OTHER_USER's Telegram account is another wallet of USER
      await ctx.knex('member_wallet').insert({
        user_id: USER,
        kind: 'telegram',
        telegram_id: OTHER_USER,
      });
    });
    const listed = (...ids: string[]) =>
      answer('GET /v1/user', {
        body: {
          link_id: LINK,
          email: null,
          name: null,
          telegram: ids.map((id) => ({ id, username: null })),
        },
      });

    it('marks the confirmed ones missing from the list, confirms the listed ones', async () => {
      await ctx
        .knex('member_wallet')
        .where({ telegram_id: USER })
        .update({ ceypass_telegram: 'linked' });
      listed(OTHER_USER);
      await webhook({ changed: 'telegram' }).expect(200);
      expect(await stateOf(USER)).toBe('unlinked');
      expect(await stateOf(OTHER_USER)).toBe('linked');

      // Linked again
      listed(USER, OTHER_USER);
      await webhook({ changed: 'telegram' }).expect(200);
      expect(await stateOf(USER)).toBe('linked');
    });

    it('never marks one CeyPass never listed; nothing without the scope', async () => {
      listed();
      await webhook({ changed: 'telegram' }).expect(200);
      expect(await stateOf(USER)).toBeNull();
      expect(await stateOf(OTHER_USER)).toBeNull();

      await ctx
        .knex('member_wallet')
        .where({ telegram_id: USER })
        .update({ ceypass_telegram: 'linked' });
      answer('GET /v1/user', {
        body: { link_id: LINK, email: null, name: null },
      });
      await webhook({ changed: 'telegram' }).expect(200);
      expect(await stateOf(USER)).toBe('linked');
    });

    it('a dead link (needs_reconnect): nothing read, nothing changed', async () => {
      await ctx
        .knex('user')
        .where({ id: USER })
        .update({ ceypass_state: 'needs_reconnect' });
      await ctx
        .knex('member_wallet')
        .where({ telegram_id: USER })
        .update({ ceypass_telegram: 'linked' });
      await webhook({ changed: 'telegram' }).expect(200);
      expect(calls).toEqual([]);
      expect(await stateOf(USER)).toBe('linked');
    });

    it('CeyPass not answering: the event fails, to be sent again', async () => {
      answer('GET /v1/user', new TypeError('fetch failed'));
      const res = await webhook({ changed: 'telegram' });
      expect(res.status).toBeGreaterThanOrEqual(500);
    });
  });
});
