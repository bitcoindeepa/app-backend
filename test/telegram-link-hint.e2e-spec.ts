import * as request from 'supertest';
import { createHash, randomUUID } from 'crypto';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { signedInitData } from './support/init-data';
import { hashToken } from '../src/modules/auth/session.service';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

const APP = 'https://app.example.test';
const CEYPASS = 'https://pass.example.test';
const KEY_ID = 'ak_live_0123456789abcdef';
/** The web member's CeyPass account */
const WEB_LINK = 'lnk_WebWebWebWebWebWe';
/** Another CeyPass account, the one the Telegram member uses */
const TG_LINK = 'lnk_TgTgTgTgTgTgTgTgT';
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

describe('Web "Link your Telegram wallet": wrong CeyPass account hint (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  /** CeyPass's next answers to POST /v1/auth/telegram */
  let signIns: Answer[];
  /** CeyPass's GET /v1/user answers, by link */
  let users: Record<string, Answer>;
  let userReads: string[];

  const webMember = async (link = WEB_LINK) => {
    const id = randomUUID();
    await ctx.knex('user').insert({
      id,
      account_id: id,
      ceypass_link_id: link,
      first_name: 'Web',
      kyc_status: 'NOT_STARTED',
      telegram_question: 'pending',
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
    return { id, auth: { Cookie: `sid=${token}`, Origin: APP } };
  };
  const ticketFor = async (auth: Record<string, string>) =>
    (
      await http()
        .post('/user/telegram-link-ticket')
        .set(auth)
        .send({})
        .expect(200)
    ).body.start_param as string | null;
  const launch = async (telegramId: string, startParam?: string) =>
    (
      await http()
        .post('/auth/telegram/miniapp')
        .send({
          initData: signedInitData(
            telegramId,
            startParam ? { start_param: startParam } : {},
          ),
        })
        .expect(200)
    ).body as { user: { telegram_id: string } };
  const telegramLinkOf = async (auth: Record<string, string>) =>
    (
      (await http().get('/user/me').set(auth).expect(200)).body as {
        telegram_link: { status: string; email_hint: string | null } | null;
      }
    ).telegram_link;
  const linkTelegramMember = (id: string, link: string | null) =>
    ctx.knex('user').where({ id }).update({ ceypass_link_id: link });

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
      'APP_URL',
    ]) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = `${KEY_ID}.sk_live_test-secret`;
    delete process.env.CEYPASS_SCOPE;
    process.env.APP_URL = APP;
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);

    signIns = [];
    users = {};
    userReads = [];
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      let answer: Answer | undefined;
      if (url === `${CEYPASS}/v1/auth/telegram`) {
        answer = signIns.shift();
      } else if (url.startsWith(`${CEYPASS}/v1/user?link_id=`)) {
        const link = decodeURIComponent(url.split('link_id=')[1]);
        // The web member's own name (/user/me) isn't the hint's read
        if (link !== WEB_LINK) userReads.push(link);
        answer = users[link];
      }
      if (!answer) throw new Error(`No CeyPass answer for ${url}`);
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

  it('gives a web member a one-time start param; never to a Mini App session or a member with Telegram', async () => {
    const web = await webMember();
    const param = await ticketFor(web.auth);
    expect(param).toMatch(/^wl_[A-Za-z0-9_-]+$/);
    expect(param!.length).toBeLessThanOrEqual(64);
    expect(await ticketFor(web.auth)).not.toBe(param);

    await linkTelegramMember(USER, TG_LINK);
    await http()
      .post('/user/telegram-link-ticket')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .send({})
      .expect(400);

    await ctx
      .knex('user')
      .where({ id: web.id })
      .update({ telegram_id: NEW_TG });
    expect(await ticketFor(web.auth)).toBeNull();
  });

  it('tells the web member their Telegram wallet uses another CeyPass account (masked email), only them', async () => {
    const web = await webMember();
    const bystander = await webMember('lnk_ByByByByByByByByB');
    await linkTelegramMember(USER, TG_LINK);
    users[TG_LINK] = {
      body: { link_id: TG_LINK, email: 'ruwan@gmail.com', name: 'Ruwan' },
    };
    expect(await telegramLinkOf(web.auth)).toBeNull();

    const res = await launch(USER, (await ticketFor(web.auth))!);
    // The Mini App signs in as the Telegram member, as before
    expect(res.user.telegram_id).toBe(USER);

    const hint = await telegramLinkOf(web.auth);
    expect(hint).toEqual({
      status: 'other_ceypass',
      email_hint: 'r•••@gmail.com',
    });
    expect(JSON.stringify(hint)).not.toContain('ruwan@');
    // Only that member's account is read (the launch's Telegram check reads
    // it too when CeyPass's sign-in can't answer), never the bystander's
    expect([...new Set(userReads)]).toEqual([TG_LINK]);
    // Never stored: the email isn't in Redis or the database
    const stored = await ctx.knex('user').where({ id: web.id }).first();
    expect(JSON.stringify(stored)).not.toContain('gmail');

    expect(await telegramLinkOf(bystander.auth)).toBeNull();
    expect(
      (
        await http()
          .get('/user/me')
          .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
          .expect(200)
      ).body.telegram_link,
    ).toBeNull();
  });

  it('still hints when CeyPass cannot say the email', async () => {
    const web = await webMember();
    await linkTelegramMember(USER, TG_LINK);
    users[TG_LINK] = new Error('down');
    await launch(USER, (await ticketFor(web.auth))!);
    expect(await telegramLinkOf(web.auth)).toEqual({
      status: 'other_ceypass',
      email_hint: null,
    });
  });

  it('says nothing when the launch joins the Telegram account to the web member', async () => {
    const web = await webMember();
    signIns.push({
      body: { status: 'signed_in', link_id: WEB_LINK, scopes: SCOPES },
    });
    ctx.p2pBot.request.mockResolvedValue({
      status: 200,
      body: {
        account_id: web.id,
        telegram_id: Number(NEW_TG),
        moved_sats: 0,
        retired_account_id: null,
      },
    });
    const res = await launch(NEW_TG, (await ticketFor(web.auth))!);
    expect(res.user.telegram_id).toBe(web.id);
    expect(await telegramLinkOf(web.auth)).toBeNull();
    expect(userReads).toHaveLength(0);
  });

  it('says nothing for a Telegram member without CeyPass (connect decides, unchanged)', async () => {
    const web = await webMember();
    signIns.push({ body: { status: 'connect_required' } });
    const res = await launch(OTHER_USER, (await ticketFor(web.auth))!);
    expect(res.user.telegram_id).toBe(OTHER_USER);
    expect(await telegramLinkOf(web.auth)).toBeNull();
  });

  it('uses a ticket once; an unknown or expired one does nothing', async () => {
    const web = await webMember();
    users[TG_LINK] = {
      body: { link_id: TG_LINK, email: 'ruwan@gmail.com', name: null },
    };
    const param = (await ticketFor(web.auth))!;
    // First launch: the Telegram member has no CeyPass yet, nothing to say
    signIns.push({ body: { status: 'connect_required' } });
    await launch(USER, param);
    expect(await telegramLinkOf(web.auth)).toBeNull();

    // Linked since; the same ticket again is used up
    await linkTelegramMember(USER, TG_LINK);
    await launch(USER, param);
    expect(await telegramLinkOf(web.auth)).toBeNull();

    await launch(USER, 'wl_notARealTicket');
    expect(await telegramLinkOf(web.auth)).toBeNull();
  });

  it('drops the hint once the other member is no longer on another CeyPass account', async () => {
    const web = await webMember();
    await linkTelegramMember(USER, TG_LINK);
    users[TG_LINK] = {
      body: { link_id: TG_LINK, email: 'ruwan@gmail.com', name: null },
    };
    await launch(USER, (await ticketFor(web.auth))!);
    expect((await telegramLinkOf(web.auth))?.status).toBe('other_ceypass');

    await linkTelegramMember(USER, null);
    expect(await telegramLinkOf(web.auth)).toBeNull();
  });

  it("says nothing when the Telegram member's CeyPass link is dead (needs reconnect)", async () => {
    const web = await webMember();
    await linkTelegramMember(USER, TG_LINK);
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_state: 'needs_reconnect' });
    users[TG_LINK] = {
      body: { link_id: TG_LINK, email: 'ruwan@gmail.com', name: null },
    };
    signIns.push({ body: { status: 'connect_required' } });
    await launch(USER, (await ticketFor(web.auth))!);
    expect(await telegramLinkOf(web.auth)).toBeNull();
    expect(userReads).toHaveLength(0);
  });

  it("drops the hint once the other member's link goes dead", async () => {
    const web = await webMember();
    await linkTelegramMember(USER, TG_LINK);
    users[TG_LINK] = {
      body: { link_id: TG_LINK, email: 'ruwan@gmail.com', name: null },
    };
    await launch(USER, (await ticketFor(web.auth))!);
    expect((await telegramLinkOf(web.auth))?.status).toBe('other_ceypass');

    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_state: 'needs_reconnect' });
    userReads.length = 0;
    expect(await telegramLinkOf(web.auth)).toBeNull();
    expect(userReads).toHaveLength(0);
  });
});
