import * as request from 'supertest';
import { createHash, createHmac } from 'crypto';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { signedInitData } from './support/init-data';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';
import { RedisService } from '../src/modules/redis/redis.service';

const CEYPASS = 'https://pass.example.test';
const KEY_ID = 'ak_live_0123456789abcdef';
const KEY_SECRET = 'sk_live_test-secret';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';

type Answer = { status?: number; body: Record<string, unknown> } | Error;

describe('Mini App launch: link members CeyPass already knows (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  /** CeyPass's next answers to POST /v1/auth/telegram, and what it was sent */
  let answers: Answer[];
  let calls: { raw: string; headers: Record<string, string> }[];
  /** What was sent to POST /v1/import/kyc, and CeyPass's answer */
  let pushes: Record<string, string>[];
  let pushAnswer: Answer;

  const launch = async (initData = signedInitData()) =>
    (await http().post('/auth/telegram/miniapp').send({ initData }).expect(200))
      .body as {
      token: string;
      user: { telegram_id: string };
      ceypass: Record<string, unknown>;
    };
  const linkOf = async (userId: string) =>
    (
      await ctx
        .knex('user')
        .where('id', userId)
        .first<{ ceypass_link_id: string | null }>('ceypass_link_id')
    )?.ceypass_link_id ?? null;
  const kycImport = async () =>
    (
      await ctx
        .knex('user')
        .where('id', USER)
        .first<{ ceypass_kyc_import: string | null }>('ceypass_kyc_import')
    )?.ceypass_kyc_import ?? null;
  /** The hour between retries has passed */
  const anHourLater = () =>
    ctx.app.get(RedisService).delByPattern('dca:ceypass-import-push:*');
  const waitForPushes = async (count: number) => {
    for (let i = 0; i < 50 && pushes.length < count; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(pushes).toHaveLength(count);
  };
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const signedIn = (
    scopes = [
      'openid',
      'profile',
      'contact',
      'kyc.status',
      'kyc.profile',
      'kyc.address',
      'kyc.document',
      'bank.read',
      'bank.payout',
    ],
  ) => ({
    body: {
      status: 'signed_in',
      link_id: LINK,
      scopes,
      created: false,
      consent_token: 'ct_1',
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
      body: { telegram_id: Number(USER), created: true, can_message: false },
    });
    for (const key of [
      'CEYPASS_URL',
      'CEYPASS_CLIENT_ID',
      'CEYPASS_API_KEY',
      'CEYPASS_SCOPE',
      'CEYPASS_DIDIT_APP_ID',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = `${KEY_ID}.${KEY_SECRET}`;
    delete process.env.CEYPASS_SCOPE;
    process.env.CEYPASS_DIDIT_APP_ID = '6f1c9b1e-6a62-4a55-9d1e-3f1d2a6b7c80';

    answers = [];
    calls = [];
    pushes = [];
    pushAnswer = { body: { kyc: 'attached' } };
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      if (url === `${CEYPASS}/v1/import/kyc`) {
        pushes.push(JSON.parse(init?.body as string) as Record<string, string>);
        if (pushAnswer instanceof Error) throw pushAnswer;
        return new Response(JSON.stringify(pushAnswer.body), {
          status: pushAnswer.status ?? 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      expect(url).toBe(`${CEYPASS}/v1/auth/telegram`);
      calls.push({
        raw: typeof init?.body === 'string' ? init.body : '',
        headers: init?.headers as Record<string, string>,
      });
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

  it('is off without an API key: login as before, CeyPass never called', async () => {
    delete process.env.CEYPASS_API_KEY;
    expect((await launch()).ceypass).toEqual({ status: 'off' });
    expect(calls).toHaveLength(0);
  });

  it('links a member CeyPass knows, with a signed call, then stops asking', async () => {
    const notify = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);
    answers.push(signedIn());
    const initData = signedInitData();
    const res = await launch(initData);
    expect(res.ceypass).toEqual({ status: 'connected' });
    expect(await linkOf(USER)).toBe(LINK);
    expect(JSON.stringify(res)).not.toContain('ct_1');

    const [call] = calls;
    expect(JSON.parse(call.raw)).toEqual({ init_data: initData });
    expect(call.headers['x-api-key']).toBe(KEY_ID);
    const expected = createHmac(
      'sha256',
      createHash('sha256').update(KEY_SECRET).digest('hex'),
    )
      .update(
        `v2\n${call.headers['x-timestamp']}\nPOST\n/v1/auth/telegram\n${call.raw}`,
      )
      .digest('hex');
    expect(call.headers['x-signature']).toBe(`v2=${expected}`);

    // Told, like a connect: a new way to sign in
    expect(notify).toHaveBeenCalledWith(
      USER,
      expect.stringContaining(
        `<a href="${process.env.CEYPASS_URL}/profile">CeyPass</a> was connected`,
      ),
    );
    // Nothing in the app disconnects it (409 ceypass_required)
    expect(notify).not.toHaveBeenCalledWith(
      USER,
      expect.stringContaining('Settings'),
    );

    // Linked: later launches only check it still has this Telegram
    // account, at most every 10 min (telegram-unlink.e2e-spec.ts)
    answers.push(signedIn());
    expect((await launch()).ceypass).toEqual({ status: 'connected' });
    expect((await launch()).ceypass).toEqual({ status: 'connected' });
    expect(calls).toHaveLength(2);
  });

  it("pushes the member's Didit KYC to CeyPass once they are linked", async () => {
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);
    answers.push(signedIn());
    expect((await launch()).ceypass).toEqual({ status: 'connected' });
    await waitForPushes(1);
    expect(pushes).toEqual([
      { link_id: LINK, share_token: 'didit.share.token' },
    ]);
    // The share token is for CeyPass's Didit application, from their session
    expect(ctx.didit.createShareToken).toHaveBeenCalledWith(
      expect.any(String),
      process.env.CEYPASS_DIDIT_APP_ID,
    );
    await settle();
    expect(await kycImport()).toBe('attached');
    // Linked already, and answered: not pushed again
    await anHourLater();
    await launch();
    await settle();
    expect(pushes).toHaveLength(1);
  });

  it('a push CeyPass refuses or never answers never blocks the login', async () => {
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);
    pushAnswer = { status: 500, body: { error: { code: 'server_error' } } };
    answers.push(signedIn());
    const res = await launch();
    expect(res.token).toBeTruthy();
    expect(res.ceypass).toEqual({ status: 'connected' });
    await waitForPushes(1);

    await ctx.knex('user').where('id', USER).update({ ceypass_link_id: null });
    pushAnswer = new TypeError('fetch failed');
    answers.push(signedIn());
    expect((await launch()).ceypass).toEqual({ status: 'connected' });
    await waitForPushes(2);
    await settle();
    expect(await kycImport()).toBeNull();
  });

  describe('push retry', () => {
    beforeEach(() => {
      jest
        .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
        .mockResolvedValue(true);
    });

    it('retries an unanswered push at a later launch, at most hourly', async () => {
      pushAnswer = {
        status: 503,
        body: { error: { code: 'didit_unavailable' } },
      };
      answers.push(signedIn());
      await launch();
      await waitForPushes(1);
      await settle();
      expect(await kycImport()).toBeNull();

      // Within the hour: not again
      await launch();
      await settle();
      expect(pushes).toHaveLength(1);

      // An hour later it's tried again, and answered this time
      await anHourLater();
      pushAnswer = { body: { kyc: 'already_verified' } };
      await launch();
      await waitForPushes(2);
      await settle();
      expect(await kycImport()).toBe('already_verified');
    });

    it('records a final refusal and never sends it again', async () => {
      const alert = jest
        .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
        .mockResolvedValue(undefined);
      pushAnswer = {
        status: 422,
        body: { error: { code: 'share_token_invalid', message: 'expired' } },
      };
      answers.push(signedIn());
      await launch();
      await waitForPushes(1);
      await settle();
      expect(await kycImport()).toBe('refused:share_token_invalid');
      expect(alert).toHaveBeenCalledTimes(1);

      await anHourLater();
      await launch();
      await settle();
      expect(pushes).toHaveLength(1);
    });

    it('a conflict is final too, with an alert', async () => {
      const alert = jest
        .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
        .mockResolvedValue(undefined);
      pushAnswer = { body: { kyc: 'conflict' } };
      answers.push(signedIn());
      await launch();
      await waitForPushes(1);
      await settle();
      expect(await kycImport()).toBe('conflict');
      expect(alert).toHaveBeenCalledWith(
        'CeyPass',
        expect.any(String),
        expect.objectContaining({ title: 'Import not attached' }),
      );
    });

    it('retries from GET /auth/me too (web)', async () => {
      await ctx
        .knex('user')
        .where('id', USER)
        .update({ ceypass_link_id: LINK });
      await http()
        .get('/auth/me')
        .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
        .expect(200);
      await waitForPushes(1);
      await settle();
      expect(await kycImport()).toBe('attached');

      // Not linked: nothing to push
      await http()
        .get('/auth/me')
        .set('Authorization', `Bearer ${ctx.tokenFor(OTHER_USER)}`)
        .expect(200);
      await settle();
      expect(pushes).toHaveLength(1);
    });
  });

  it('never pushes while CeyPass is off or the member was not linked', async () => {
    delete process.env.CEYPASS_API_KEY;
    await launch();
    process.env.CEYPASS_API_KEY = `${KEY_ID}.${KEY_SECRET}`;
    answers.push({
      body: { status: 'email_required', login_token: 'lt', expires_in: 600 },
    });
    await launch();
    await settle();
    expect(pushes).toHaveLength(0);
  });

  it('sends everyone else to CeyPass: unknown, not allowed, or allowed less', async () => {
    answers.push(
      {
        body: { status: 'email_required', login_token: 'lt', expires_in: 600 },
      },
      { body: { status: 'consent_required', consent_token: 'ct' } },
    );
    expect((await launch()).ceypass).toEqual({ status: 'connect_required' });
    expect((await launch()).ceypass).toEqual({ status: 'connect_required' });

    process.env.CEYPASS_SCOPE = 'openid contact kyc.status';
    answers.push(signedIn(['openid', 'contact']));
    expect((await launch()).ceypass).toEqual({ status: 'connect_required' });
    // Scopes as one string (not a list) are never matched by substring
    answers.push({
      body: { ...signedIn().body, scopes: 'openid contact kyc.status' },
    });
    expect((await launch()).ceypass).toEqual({ status: 'connect_required' });
    expect(await linkOf(USER)).toBeNull();
  });

  it('knows a member who joined in the web login dialog, which asks for less', async () => {
    process.env.CEYPASS_SCOPE = 'openid contact kyc.status bank.read';
    const webMember = '0b6f0f5e-6c57-4a53-9d2f-3a5f1f0c7a11';
    await ctx.knex('user').insert({
      id: webMember,
      account_id: webMember,
      first_name: 'Web',
      ceypass_link_id: LINK,
    });
    // They only logged in (openid), then linked Telegram on CeyPass
    answers.push(signedIn(['openid']));
    const login = await launch(signedInitData('7700112233'));
    expect(login.ceypass).toEqual({ status: 'connected' });
    expect(login.user.telegram_id).toBe(webMember);
  });

  it("never links a CeyPass account that is another member's", async () => {
    await ctx
      .knex('user')
      .where('id', OTHER_USER)
      .update({ ceypass_link_id: LINK });
    answers.push(signedIn());
    expect((await launch()).ceypass).toEqual({
      status: 'conflict',
      code: 'ceypass_in_use',
      reason: 'other_telegram',
      telegram_username: null,
      can_switch: false,
    });
    expect(await linkOf(USER)).toBeNull();
  });

  it('CeyPass down or refusing us: the login still works', async () => {
    answers.push(new TypeError('fetch failed'), {
      status: 401,
      body: { error: 'invalid_signature', message: 'Bad signature' },
    });
    const down = await launch();
    expect(down.ceypass).toEqual({ status: 'unavailable' });
    expect(down.token).toBeTruthy();
    expect((await launch()).ceypass).toEqual({ status: 'unavailable' });
    expect(await linkOf(USER)).toBeNull();
  });

  it('a CeyPass account with a second factor connects on CeyPass’s pages, not "unavailable"', async () => {
    const refused = {
      status: 403,
      body: {
        error: {
          code: 'second_factor_required',
          message: 'This account signs in with a second factor.',
        },
      },
    };
    answers.push(refused, refused);
    const first = await launch();
    expect(first.ceypass).toEqual({ status: 'connect_required' });
    expect(first.token).toBeTruthy();
    expect((await launch()).ceypass).toEqual({ status: 'connect_required' });
    expect(await linkOf(USER)).toBeNull();
  });

  it('never saves a link from an answer it does not recognise', async () => {
    answers.push(
      { body: { status: 'something_new' } },
      { body: { ...signedIn().body, link_id: 'not a link id' } },
    );
    expect((await launch()).ceypass).toEqual({ status: 'unavailable' });
    expect((await launch()).ceypass).toEqual({ status: 'unavailable' });
    expect(await linkOf(USER)).toBeNull();
  });
});
