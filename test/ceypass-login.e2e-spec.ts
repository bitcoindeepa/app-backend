import * as request from 'supertest';
import { rekeyMember } from '../src/modules/user/rekey-members';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { signedInitData } from './support/init-data';
import { importEsm } from '../src/common/import-esm';
import { CeyPassOidcService } from '../src/modules/auth/ceypass-oidc.service';
import { isAccountId } from '../src/modules/user/member-id';
import { LOGIN_INIT_TIMEOUT_MS } from '../src/modules/p2p/p2p.service';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';
import {
  CeyPassApiError,
  CeyPassApiService,
} from '../src/modules/ceypass/ceypass-api.service';
import { CeyPassImportService } from '../src/modules/ceypass/ceypass-import.service';
import { SessionService } from '../src/modules/auth/session.service';

type Jose = typeof import('jose');

const APP = 'https://app.example.test';
const CEYPASS = 'https://pass.example.test';
const ISSUER = `${CEYPASS}/api/auth`;
const CLIENT_ID = 'bd-client';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';

/** "name=value" of a Set-Cookie header, or undefined */
function cookieFrom(res: request.Response, name: string): string | undefined {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return raw?.find((c) => c.startsWith(`${name}=`))?.split(';')[0];
}

/** Opens a Mini App connect's link in the webview that asked for it */
const openLink = (http: () => request.Agent, connect: request.Response) => {
  const link = new URL((connect.body as { url: string }).url);
  return http()
    .get(link.pathname + link.search)
    .set('Cookie', cookieFrom(connect, 'ceypass_connect')!);
};

/** Opens a connect link in the phone's browser and presses Continue there */
const openInBrowser = async (http: () => request.Agent, link: URL) => {
  const page = await http()
    .get(link.pathname + link.search)
    .expect(200);
  const next = /href="([^"]+)"/.exec(page.text)![1].replace(/&amp;/g, '&');
  return http()
    .get(link.pathname + next)
    .set('Cookie', cookieFrom(page, 'ceypass_connect')!)
    .expect(302);
};

describe('Sign in with CeyPass (e2e)', () => {
  let ctx: TestContext;
  let notifyUser: jest.SpyInstance;
  let jose: Jose;
  let signingKey: CryptoKey;
  let jwks: { keys: unknown[] };
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};

  /** A CeyPass ID token, signed like CeyPass's (EdDSA, its JWKS) */
  const idToken = (claims: Record<string, unknown> = {}, key = signingKey) =>
    new jose.SignJWT({ link_id: LINK, email: 'a@b.lk', ...claims })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject('pairwise-sub')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);

  /** CeyPass's token endpoint and JWKS */
  const mockCeyPass = (token: string | Promise<string>) =>
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url === `${ISSUER}/jwks`) return json(jwks);
      if (url === `${ISSUER}/oauth2/token`) {
        return json({ id_token: await token, token_type: 'Bearer' });
      }
      return json({ error: 'unexpected' }, 404);
    });

  /** Connect from settings: POST with the session cookie and the app's Origin */
  const startConnect = (cookie: string, returnTo = '/dashboard') =>
    http()
      .post('/auth/ceypass/connect')
      .set('Cookie', cookie)
      .set('Origin', APP)
      .send({ return_to: returnTo });

  /** start (as this browser), then CeyPass sends it back with a code */
  const signIn = async (
    opts: { cookie?: string; connect?: boolean; returnTo?: string } = {},
  ) => {
    let url: URL;
    let attempt: string | undefined;
    if (opts.connect) {
      const start = await startConnect(opts.cookie ?? '', opts.returnTo).expect(
        200,
      );
      url = new URL(start.body.url);
      attempt = cookieFrom(start, 'ceypass_attempt');
    } else {
      const start = await http()
        .get('/auth/ceypass/start')
        .query({ return_to: opts.returnTo ?? '/dashboard' })
        .set('Cookie', opts.cookie ?? '')
        .expect(302);
      url = new URL(start.headers.location);
      attempt = cookieFrom(start, 'ceypass_attempt');
    }
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({ code: 'the-code', state: url.searchParams.get('state') })
      .set('Cookie', [attempt, opts.cookie].filter(Boolean).join('; '))
      .expect(302);
    return { url, back, session: cookieFrom(back, 'sid') };
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    jose = await importEsm<Jose>('jose');
    const pair = await jose.generateKeyPair('EdDSA', { extractable: true });
    signingKey = pair.privateKey;
    jwks = {
      keys: [
        { ...(await jose.exportJWK(pair.publicKey)), kid: 'k1', alg: 'EdDSA' },
      ],
    };
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    await resetData(ctx);
    ctx.app.get(CeyPassOidcService).resetKeys();
    // afterEach restores every spy, so arm this one again for each test.
    notifyUser = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);
    ctx.p2pBot.isConfigured.mockReturnValue(true);
    ctx.p2pBot.request.mockReset();
    ctx.p2pBot.request.mockResolvedValue({
      status: 201,
      body: { created: true },
    });
    for (const key of [
      'APP_URL',
      'CEYPASS_URL',
      'CEYPASS_CLIENT_ID',
      'CEYPASS_API_KEY',
      'CEYPASS_DIDIT_APP_ID',
    ]) {
      env[key] = process.env[key];
    }
    process.env.APP_URL = APP;
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = CLIENT_ID;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('start sends the browser to CeyPass with PKCE S256 and its own attempt cookie', async () => {
    const start = await http()
      .get('/auth/ceypass/start')
      .query({ return_to: '/dashboard' })
      .expect(302);
    const url = new URL(start.headers.location);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/oauth2/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      redirect_uri: 'https://example.test/auth/ceypass/callback',
      response_type: 'code',
      scope:
        'openid profile contact kyc.status kyc.profile kyc.address kyc.document bank.read bank.payout telegram',
      code_challenge_method: 'S256',
    });
    expect(cookieFrom(start, 'ceypass_attempt')).toBeDefined();
    expect(cookieFrom(start, 'tg_attempt')).toBeUndefined();
  });

  it('a first sign-in creates a member without Telegram and a session, but no wallet until they ask', async () => {
    const fetchSpy = mockCeyPass(idToken({ name: 'Nimal Silva' }));
    const { back, session } = await signIn();
    // The app counts the sign-up from this
    expect(back.headers.location).toBe(`${APP}/dashboard?new_member=1`);
    expect(session).toBeDefined();

    // The code went to CeyPass with the attempt's PKCE verifier, no secret
    const [, init] = fetchSpy.mock.calls.find(
      ([u]) => u === `${ISSUER}/oauth2/token`,
    )!;
    const form = init!.body as URLSearchParams;
    expect(form.get('code')).toBe('the-code');
    expect(form.get('client_id')).toBe(CLIENT_ID);
    expect(form.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(form.get('client_secret')).toBeNull();

    const member = await ctx
      .knex('user')
      .where({ ceypass_link_id: LINK })
      .first();
    expect(isAccountId(member.id)).toBe(true);
    expect(member.id[14]).toBe('4'); // never a v5 (Telegram) account ID
    expect(member).toMatchObject({
      account_id: member.id,
      telegram_id: null,
      first_name: 'Nimal Silva',
    });
    // No wallet made silently: the app shows "Set up your wallet"
    expect(ctx.p2pBot.request).not.toHaveBeenCalledWith(
      'POST',
      '/api/v1/wallet',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(
      await ctx.knex('member_wallet').where({ user_id: member.id }),
    ).toEqual([]);
    const profile = await http()
      .get('/user/me')
      .set('Cookie', session!)
      .expect(200);
    expect(profile.body).toMatchObject({ wallet_status: 'none', wallet: null });

    const me = await http().get('/auth/me').set('Cookie', session!).expect(200);
    expect(me.body.user).toMatchObject({
      id: member.id,
      telegram_id: member.id,
      account_id: member.id,
    });

    // Signing in again finds the same member, who isn't new any more
    mockCeyPass(idToken());
    const again = await signIn();
    expect(again.back.headers.location).toBe(`${APP}/dashboard`);

    // Nor when the app sends back the address it was on, marker included
    const marked = '/dashboard?tab=wallet&new_member=1';
    mockCeyPass(idToken());
    const relogin = await signIn({ returnTo: marked });
    expect(relogin.back.headers.location).toBe(`${APP}/dashboard?tab=wallet`);
    mockCeyPass(idToken());
    const connect = await signIn({
      cookie: relogin.session,
      connect: true,
      returnTo: marked,
    });
    expect(connect.back.headers.location).toBe(
      `${APP}/dashboard?tab=wallet&ceypass=connected`,
    );
    expect(
      await ctx.knex('user').where({ ceypass_link_id: LINK }),
    ).toHaveLength(1);
  });

  it('takes the CeyPass name for a member still on the default one, never over a name they have', async () => {
    mockCeyPass(idToken());
    await signIn();
    const where = { ceypass_link_id: LINK };
    expect((await ctx.knex('user').where(where).first()).first_name).toBe(
      'Bitcoin Deepa member',
    );

    // Allowed `profile` later: the default name is replaced
    mockCeyPass(idToken({ name: '  Test User ' }));
    await signIn();
    expect((await ctx.knex('user').where(where).first()).first_name).toBe(
      'Test User',
    );

    // A name they already have stays
    mockCeyPass(idToken({ name: 'Someone Else' }));
    await signIn();
    expect((await ctx.knex('user').where(where).first()).first_name).toBe(
      'Test User',
    );
  });

  it('connecting never renames a Telegram member', async () => {
    const before = (await ctx.knex('user').where({ id: USER }).first())
      .first_name;
    const token = ctx.tokenFor(USER);
    await ctx.knex('user_session').update({ kind: 'web' });
    mockCeyPass(idToken({ name: 'Test User' }));
    await signIn({ cookie: `sid=${token}`, connect: true });
    const after = await ctx.knex('user').where({ id: USER }).first();
    expect(after.ceypass_link_id).toBe(LINK);
    expect(after.first_name).toBe(before);
  });

  it('signs in a Telegram member who connected CeyPass, with no app wallet', async () => {
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: LINK });
    mockCeyPass(idToken());
    const { back, session } = await signIn();
    expect(back.headers.location).toBe(`${APP}/dashboard`); // not a new member
    const row = await ctx
      .knex('user_session')
      .where({ user_id: USER, kind: 'web' })
      .first();
    expect(row).toBeDefined();
    expect(session).toBeDefined();
    expect(ctx.p2pBot.request).not.toHaveBeenCalled();
  });

  it('tells the member about a web sign-in from a new browser, not the first one or a known one', async () => {
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: LINK });
    const newBrowserDms = (): [string, string][] =>
      (notifyUser.mock.calls as [string, string][]).filter(([, text]) =>
        text.startsWith('New sign-in to Bitcoin Deepa on the web'),
      );
    /** Signs in from a browser holding these cookies; what it holds after */
    const signInAs = async (cookies = '', userAgent = 'jest') => {
      mockCeyPass(idToken());
      const start = await http()
        .get('/auth/ceypass/start')
        .query({ return_to: '/dashboard' })
        .set('Cookie', cookies)
        .expect(302);
      const url = new URL(start.headers.location);
      const back = await http()
        .get('/auth/ceypass/callback')
        .query({ code: 'the-code', state: url.searchParams.get('state') })
        .set('User-Agent', userAgent)
        .set(
          'Cookie',
          [cookieFrom(start, 'ceypass_attempt'), cookies]
            .filter(Boolean)
            .join('; '),
        )
        .expect(302);
      return {
        browser: cookieFrom(back, 'bd_browser')!,
        sid: cookieFrom(back, 'sid')!,
      };
    };

    // Their first web sign-in: no message
    const laptop = await signInAs();
    expect(laptop.browser).toMatch(/^bd_browser=[A-Za-z0-9_-]{22}$/);
    // Again from it: known, the same tag kept
    expect((await signInAs(laptop.browser)).browser).toBe(laptop.browser);
    expect(newBrowserDms()).toHaveLength(0);

    // Another browser: told, with what it is
    const MAC_CHROME =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const phone = await signInAs('', MAC_CHROME);
    expect(newBrowserDms()).toEqual([
      [
        USER,
        "New sign-in to Bitcoin Deepa on the web (Chrome on Mac). If this wasn't you, contact support in this chat right away.",
      ],
    ]);

    // A browser from before this shipped: no tag yet, but still holding a
    // session cookie of theirs, is known (and gets its tag)
    const before = await signInAs(phone.sid);
    expect(before.browser).toBe(phone.browser);
    expect(newBrowserDms()).toHaveLength(1);

    // A made-up tag counts as a new browser
    await signInAs('bd_browser=AAAAAAAAAAAAAAAAAAAAAA');
    expect(newBrowserDms()).toHaveLength(2);
  });

  it('connects CeyPass to the signed-in member instead of signing in', async () => {
    // Signed out, or without the app's Origin (any page could POST otherwise)
    await http().post('/auth/ceypass/connect').send({}).expect(401);
    const token = ctx.tokenFor(USER);
    await ctx.knex('user_session').update({ kind: 'web' });
    await http()
      .post('/auth/ceypass/connect')
      .set('Cookie', `sid=${token}`)
      .send({})
      .expect(403);

    mockCeyPass(idToken());
    const { back, session } = await signIn({
      cookie: `sid=${token}`,
      connect: true,
    });
    expect(back.headers.location).toBe(`${APP}/dashboard?ceypass=connected`);
    expect(session).toBeUndefined(); // the same session goes on
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBe(LINK);
    // The member hears about it
    expect(notifyUser).toHaveBeenCalledWith(
      USER,
      expect.stringContaining('CeyPass</a> was connected'),
    );

    // That CeyPass account can't be connected to anyone else
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: null });
    await ctx
      .knex('user')
      .insert({ id: '100000555', first_name: 'X', ceypass_link_id: LINK });
    mockCeyPass(idToken());
    const taken = await signIn({ cookie: `sid=${token}`, connect: true });
    // Back to the page that started it, not the sign-in screen
    expect(taken.back.headers.location).toBe(
      `${APP}/dashboard?ceypass_error=ceypass_in_use`,
    );

    // Cancelled on CeyPass: the same page
    const start = await startConnect(
      `sid=${token}`,
      '/dashboard/profile',
    ).expect(200);
    const cancelled = await http()
      .get('/auth/ceypass/callback')
      .query({ error: 'access_denied' })
      .set('Cookie', cookieFrom(start, 'ceypass_attempt') ?? '')
      .expect(302);
    expect(cancelled.headers.location).toBe(
      `${APP}/dashboard/profile?ceypass_error=cancelled`,
    );
  });

  describe('import push (BD → CeyPass, at connect)', () => {
    let push: jest.SpyInstance;
    let importKyc: jest.SpyInstance;
    const waitFor = async (spy: jest.SpyInstance) => {
      for (let i = 0; i < 50 && spy.mock.calls.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    beforeEach(() => {
      process.env.CEYPASS_API_KEY = 'ak_live_0123456789abcdef.sk_live_x';
      process.env.CEYPASS_DIDIT_APP_ID = '6f1c9b1e-6a62-4a55-9d1e-3f1d2a6b7c80';
      push = jest.spyOn(ctx.app.get(CeyPassImportService), 'push');
      importKyc = jest
        .spyOn(ctx.app.get(CeyPassApiService), 'importKyc')
        .mockResolvedValue('attached');
    });

    it('pushes for a member created by Sign in with CeyPass; a failure never blocks it', async () => {
      importKyc.mockRejectedValue(
        new CeyPassApiError(0, 'timeout', 'CeyPass did not answer in time'),
      );
      mockCeyPass(idToken({ name: 'Nimal Silva' }));
      const { back, session } = await signIn();
      expect(back.headers.location).toBe(`${APP}/dashboard?new_member=1`);
      expect(session).toBeDefined();
      const member = await ctx
        .knex('user')
        .where({ ceypass_link_id: LINK })
        .first();
      expect(push).toHaveBeenCalledWith(member.id);
      // A new member has no Didit KYC: nothing to send
      expect(importKyc).not.toHaveBeenCalled();

      // Signing in again links nothing new: not pushed again
      mockCeyPass(idToken());
      await signIn();
      expect(push).toHaveBeenCalledTimes(1);
    });

    it("pushes after a connect: the member's Didit KYC as a share token", async () => {
      const token = ctx.tokenFor(USER);
      await ctx.knex('user_session').update({ kind: 'web' });
      mockCeyPass(idToken());
      const { back } = await signIn({ cookie: `sid=${token}`, connect: true });
      expect(back.headers.location).toBe(`${APP}/dashboard?ceypass=connected`);
      expect(push).toHaveBeenCalledWith(USER);
      await waitFor(importKyc);
      expect(importKyc).toHaveBeenCalledWith(LINK, 'didit.share.token');
    });

    it('never pushes while the CeyPass API is off', async () => {
      delete process.env.CEYPASS_API_KEY;
      const token = ctx.tokenFor(USER);
      await ctx.knex('user_session').update({ kind: 'web' });
      mockCeyPass(idToken());
      await signIn({ cookie: `sid=${token}`, connect: true });
      await new Promise((r) => setTimeout(r, 200));
      expect(ctx.didit.createShareToken).not.toHaveBeenCalled();
      expect(importKyc).not.toHaveBeenCalled();
    });
  });

  it('a member who must connect again after a revoke can only use the CeyPass account they had', async () => {
    const OLD_LINK = 'lnk_OldOldOldOldOldOl';
    process.env.CEYPASS_API_KEY =
      'ak_live_0123456789abcdef.sk_live_test-secret';
    const token = ctx.tokenFor(USER);
    await ctx.knex('user_session').update({ kind: 'web' });
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: OLD_LINK, ceypass_state: 'needs_reconnect' });
    let reason = 'revoked';
    const tokenFetch = mockCeyPass(idToken());
    const fallback = tokenFetch.getMockImplementation()!;
    tokenFetch.mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(`${CEYPASS}/v1/user/status`)) {
        expect(url).toContain(OLD_LINK);
        return new Response(
          JSON.stringify({ link_id: OLD_LINK, active: false, reason }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return fallback(input, init);
    });

    // Another CeyPass account (LINK): refused, nothing changes
    const refused = await signIn({ cookie: `sid=${token}`, connect: true });
    expect(refused.back.headers.location).toBe(
      `${APP}/dashboard?ceypass_error=ceypass_reconnect_same_account`,
    );
    expect(
      await ctx
        .knex('user')
        .where({ id: USER })
        .first('ceypass_link_id', 'ceypass_state'),
    ).toEqual({ ceypass_link_id: OLD_LINK, ceypass_state: 'needs_reconnect' });
    expect(
      await ctx.knex('user').where({ ceypass_link_id: LINK }).first(),
    ).toBeUndefined();

    // Once the old account is deleted, any account works
    reason = 'deleted';
    const allowed = await signIn({ cookie: `sid=${token}`, connect: true });
    expect(allowed.back.headers.location).toBe(
      `${APP}/dashboard?ceypass=connected`,
    );
    expect(
      await ctx
        .knex('user')
        .where({ id: USER })
        .first('ceypass_link_id', 'ceypass_state'),
    ).toEqual({ ceypass_link_id: LINK, ceypass_state: null });
  });

  it('connects from the Mini App through a one-time link opened in its webview', async () => {
    const auth = { Authorization: `Bearer ${ctx.tokenFor(USER)}` };
    const connect = await http()
      .post('/auth/ceypass/connect')
      .set(auth)
      .send({ return_to: '/dashboard/profile', init_data: signedInitData() })
      .expect(200);
    // No attempt yet: a link to our own page instead, for this webview only
    expect(cookieFrom(connect, 'ceypass_attempt')).toBeUndefined();
    const link = new URL(connect.body.url);
    expect(`${link.origin}${link.pathname}`).toBe(
      'https://example.test/auth/ceypass/miniapp-start',
    );

    const start = await openLink(http, connect).expect(302);
    const url = new URL(start.headers.location);
    expect(url.origin).toBe(CEYPASS);
    const attempt = cookieFrom(start, 'ceypass_attempt');
    expect(attempt).toBeDefined();

    // The link works once
    const again = await openLink(http, connect).expect(302);
    expect(again.headers.location).toBe(
      `${APP}/?ceypass_error=attempt_expired`,
    );

    // Back from CeyPass with no session cookie: the Mini App session counts
    mockCeyPass(idToken());
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({ code: 'the-code', state: url.searchParams.get('state') })
      .set('Cookie', attempt!)
      .expect(302);
    expect(back.headers.location).toBe(
      `${APP}/dashboard/profile?ceypass=connected`,
    );
    expect(cookieFrom(back, 'sid')).toBeUndefined();
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBe(LINK);
    expect(notifyUser).toHaveBeenCalledWith(
      USER,
      expect.stringContaining('CeyPass</a> was connected'),
    );
  });

  it("a Mini App's connect link in another browser asks first: sent to somebody else, it connects nothing by itself", async () => {
    const connect = () =>
      http()
        .post('/auth/ceypass/connect')
        .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
        .send({ return_to: '/', init_data: signedInitData() })
        .expect(200);
    const other = await connect();
    for (const cookie of ['', cookieFrom(other, 'ceypass_connect')!]) {
      const link = new URL((await connect()).body.url as string);
      const opened = await http()
        .get(link.pathname + link.search)
        .set('Cookie', cookie)
        .expect(200);
      expect(opened.text).toContain('this is my Telegram');
      expect(cookieFrom(opened, 'ceypass_attempt')).toBeUndefined();
    }
  });

  it('maps CeyPass OAuth errors: access_denied is cancelled, anything else ceypass_unavailable with an alert', async () => {
    const alert = jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'logAlert')
      .mockResolvedValue(undefined as never);
    const denied = await http()
      .get('/auth/ceypass/callback')
      .query({ error: 'access_denied' })
      .expect(302);
    expect(denied.headers.location).toBe(`${APP}/?login_error=cancelled`);
    expect(alert).not.toHaveBeenCalled();

    const refused = await http()
      .get('/auth/ceypass/callback')
      .query({ error: 'invalid_scope', error_description: 'kyc.address' })
      .expect(302);
    expect(refused.headers.location).toBe(
      `${APP}/?login_error=ceypass_unavailable`,
    );
    expect(alert).toHaveBeenCalledWith(
      'CeyPass',
      expect.any(String),
      expect.objectContaining({
        fields: expect.arrayContaining([
          ['Error', 'invalid_scope', 'code'],
          ['Description', 'kyc.address'],
        ]) as unknown,
      }),
    );

    // A connect goes back to its page with the same code
    const token = ctx.tokenFor(USER);
    await ctx.knex('user_session').update({ kind: 'web' });
    const start = await startConnect(`sid=${token}`, '/dashboard/profile');
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({ error: 'server_error' })
      .set('Cookie', cookieFrom(start, 'ceypass_attempt') ?? '')
      .expect(302);
    expect(back.headers.location).toBe(
      `${APP}/dashboard/profile?ceypass_error=ceypass_unavailable`,
    );
  });

  describe('connect switchover (the link is a web member without Telegram)', () => {
    const webMember = async (kyc = 'NOT_STARTED') => {
      const id = '7f0c3b52-1a2b-4c3d-8e4f-0123456789ab';
      await ctx.knex('user').insert({
        id,
        account_id: id,
        ceypass_link_id: LINK,
        first_name: 'Web',
        kyc_status: kyc,
        telegram_question: 'pending',
      });
      return id;
    };
    /** The Mini App connect of `memberId`, back from CeyPass */
    const miniAppConnect = async (memberId: string, telegramId: string) => {
      const auth = { Authorization: `Bearer ${ctx.tokenFor(memberId)}` };
      const connect = await http()
        .post('/auth/ceypass/connect')
        .set(auth)
        .send({
          return_to: '/dashboard/profile',
          init_data: signedInitData(telegramId),
        })
        .expect(200);
      const start = await openLink(http, connect).expect(302);
      const url = new URL(start.headers.location);
      mockCeyPass(idToken());
      return http()
        .get('/auth/ceypass/callback')
        .query({ code: 'the-code', state: url.searchParams.get('state') })
        .set('Cookie', cookieFrom(start, 'ceypass_attempt')!)
        .expect(302);
    };

    it('Telegram member with data, web member empty: connected, the web member retired', async () => {
      const web = await webMember();
      const back = await miniAppConnect(USER, USER); // USER: KYC approved
      expect(back.headers.location).toBe(
        `${APP}/dashboard/profile?ceypass=connected`,
      );
      expect(
        (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
      ).toBe(LINK);
      expect(await ctx.knex('user').where({ id: web }).first()).toMatchObject({
        ceypass_link_id: null,
        retired_into: USER,
      });
    });

    it('Telegram member empty, web member with data: Telegram moves over; the Mini App signs in again as them', async () => {
      const web = await webMember('APPROVED');
      const back = await miniAppConnect(OTHER_USER, OTHER_USER);
      expect(back.headers.location).toBe(
        `${APP}/dashboard/profile?ceypass=connected`,
      );
      expect(cookieFrom(back, 'sid')).toBeUndefined();
      expect(await ctx.knex('user').where({ id: web }).first()).toMatchObject({
        telegram_id: OTHER_USER,
        telegram_question: null,
      });
      expect(
        await ctx.knex('user').where({ id: OTHER_USER }).first(),
      ).toMatchObject({ telegram_id: null, retired_into: web });
      // The old Mini App session ended (the app re-exchanges its initData)
      await http()
        .get('/auth/me')
        .set('Authorization', `Bearer ${ctx.tokenFor(OTHER_USER)}`)
        .expect(401);
      const relogin = await http()
        .post('/auth/telegram/miniapp')
        .send({ initData: signedInitData(OTHER_USER) })
        .expect(200);
      expect(relogin.body.user.telegram_id).toBe(web);
      // Its Telegram wallet is one of theirs now, kept apart (no join)
      expect(ctx.p2pBot.request).toHaveBeenCalledWith(
        'POST',
        '/api/v1/init',
        { kind: 'initData', value: expect.any(String) as unknown },
        {},
        LOGIN_INIT_TIMEOUT_MS,
      );
      expect(ctx.p2pBot.request).not.toHaveBeenCalledWith(
        'POST',
        '/api/v1/wallet/telegram',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(
        await ctx
          .knex('member_wallet')
          .where({ user_id: web, kind: 'telegram' })
          .whereNull('closed_at'),
      ).toMatchObject([{ telegram_id: OTHER_USER }]);
    });

    it('from the web: carries on signed in as the web member', async () => {
      const web = await webMember('APPROVED');
      const token = ctx.tokenFor(OTHER_USER);
      await ctx.knex('user_session').update({ kind: 'web' });
      mockCeyPass(idToken());
      const { back, session } = await signIn({
        cookie: `sid=${token}`,
        connect: true,
      });
      expect(back.headers.location).toBe(`${APP}/dashboard?ceypass=connected`);
      expect(session).toBeDefined();
      const me = await http()
        .get('/auth/me')
        .set('Cookie', session!)
        .expect(200);
      expect(me.body.user.id).toBe(web);
      await http().get('/auth/me').set('Cookie', `sid=${token}`).expect(401);
    });

    it("from a second Telegram account: renews the member's own CeyPass, never puts another one on them", async () => {
      await ctx.knex('member_wallet').insert({
        user_id: USER,
        kind: 'telegram',
        telegram_id: '100000777',
      });
      const dead = (link: string) =>
        ctx.knex('user').where({ id: USER }).update({
          ceypass_link_id: link,
          ceypass_state: 'needs_reconnect',
        });
      const now = () => ctx.knex('user').where({ id: USER }).first();

      // Theirs is gone; the one who holds that Telegram account has another
      await dead('lnk_DeletedAccount01');
      const other = await miniAppConnect(USER, '100000777');
      expect(other.headers.location).toBe(
        `${APP}/dashboard/profile?ceypass_error=ceypass_reconnect_same_account`,
      );
      expect(await now()).toMatchObject({
        ceypass_link_id: 'lnk_DeletedAccount01',
        ceypass_state: 'needs_reconnect',
      });

      // Their own CeyPass again
      await dead(LINK);
      const same = await miniAppConnect(USER, '100000777');
      expect(same.headers.location).toBe(
        `${APP}/dashboard/profile?ceypass=connected`,
      );
      expect(await now()).toMatchObject({
        ceypass_link_id: LINK,
        ceypass_state: null,
      });
    });

    it('both hold data: ceypass_in_use as before', async () => {
      const web = await webMember('APPROVED');
      const back = await miniAppConnect(USER, USER);
      expect(back.headers.location).toBe(
        `${APP}/dashboard/profile?ceypass_error=ceypass_in_use`,
      );
      expect(
        (await ctx.knex('user').where({ id: web }).first()).retired_at,
      ).toBeNull();
    });
  });

  it('a Mini App connect opened in the phone’s browser ends on the go-back-to-Telegram page', async () => {
    let token = ctx.tokenFor(USER);
    const auth = () => ({ Authorization: `Bearer ${token}` });
    const connectLink = async () =>
      new URL(
        (
          await http()
            .post('/auth/ceypass/connect')
            .set(auth())
            .send({
              return_to: '/dashboard/profile',
              init_data: signedInitData(),
              in_browser: true,
            })
            .expect(200)
        ).body.url,
      );
    const DONE = `${APP}/ceypass-connected`;

    const link = await connectLink();
    expect(link.searchParams.get('browser')).toBe('1');
    const start = await openInBrowser(http, link);
    const url = new URL(start.headers.location);
    const attempt = cookieFrom(start, 'ceypass_attempt')!;
    // The link works once, and an old one still ends on that page
    const again = await http()
      .get(link.pathname + link.search)
      .expect(302);
    expect(again.headers.location).toBe(
      `${DONE}?ceypass_error=attempt_expired`,
    );

    // That browser has no session cookie: the Mini App session counts
    mockCeyPass(idToken());
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({ code: 'the-code', state: url.searchParams.get('state') })
      .set('Cookie', attempt)
      .expect(302);
    expect(back.headers.location).toBe(`${DONE}?ceypass=connected`);
    expect(cookieFrom(back, 'sid')).toBeUndefined();
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBe(LINK);

    // Cancelled at CeyPass, or the Mini App logged out meanwhile: that page too
    await resetData(ctx);
    token = ctx.tokenFor(USER);
    const cancelled = await connectLink();
    const cancelStart = await openInBrowser(http, cancelled);
    const cancelBack = await http()
      .get('/auth/ceypass/callback')
      .query({
        error: 'access_denied',
        state: new URL(cancelStart.headers.location).searchParams.get('state'),
      })
      .set('Cookie', cookieFrom(cancelStart, 'ceypass_attempt')!)
      .expect(302);
    expect(cancelBack.headers.location).toBe(`${DONE}?ceypass_error=cancelled`);

    const late = await connectLink();
    const lateStart = await openInBrowser(http, late);
    await http().post('/auth/logout').set(auth()).expect(204);
    mockCeyPass(idToken());
    const lateBack = await http()
      .get('/auth/ceypass/callback')
      .query({
        code: 'the-code',
        state: new URL(lateStart.headers.location).searchParams.get('state'),
      })
      .set('Cookie', cookieFrom(lateStart, 'ceypass_attempt')!)
      .expect(302);
    expect(lateBack.headers.location).toBe(`${DONE}?ceypass_error=signed_out`);
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBeNull();

    // Anything else going wrong after CeyPass answered (the database down):
    // that page too, not the sign-in screen
    await resetData(ctx);
    token = ctx.tokenFor(USER);
    const broken = await connectLink();
    const brokenStart = await openInBrowser(http, broken);
    jest
      .spyOn(ctx.app.get(SessionService), 'isLive')
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    mockCeyPass(idToken());
    const brokenBack = await http()
      .get('/auth/ceypass/callback')
      .query({
        code: 'the-code',
        state: new URL(brokenStart.headers.location).searchParams.get('state'),
      })
      .set('Cookie', cookieFrom(brokenStart, 'ceypass_attempt')!)
      .expect(302);
    expect(brokenBack.headers.location).toBe(
      `${DONE}?ceypass_error=exchange_failed`,
    );
  });

  it('a Mini App connect that began on the web ("Link your Telegram wallet") ends on the go-back-to-the-web page', async () => {
    const token = ctx.tokenFor(USER);
    const DONE = `${APP}/ceypass-connected?from=web`;
    const connectLink = async () =>
      new URL(
        (
          await http()
            .post('/auth/ceypass/connect')
            .set('Authorization', `Bearer ${token}`)
            .send({
              init_data: signedInitData(USER, { start_param: 'wl_ticket' }),
              in_browser: true,
            })
            .expect(200)
        ).body.url,
      );

    const link = await connectLink();
    const start = await openInBrowser(http, link);
    const again = await http()
      .get(link.pathname + link.search)
      .expect(302);
    expect(again.headers.location).toBe(
      `${DONE}&ceypass_error=attempt_expired`,
    );
    mockCeyPass(idToken());
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({
        code: 'the-code',
        state: new URL(start.headers.location).searchParams.get('state'),
      })
      .set('Cookie', cookieFrom(start, 'ceypass_attempt')!)
      .expect(302);
    expect(back.headers.location).toBe(`${DONE}&ceypass=connected`);

    // Logged out meanwhile: that page too, not the sign-in screen
    const late = await openInBrowser(http, await connectLink());
    await http()
      .post('/auth/logout')
      .set('Authorization', `Bearer ${token}`)
      .expect(204);
    const lateBack = await http()
      .get('/auth/ceypass/callback')
      .query({
        code: 'the-code',
        state: new URL(late.headers.location).searchParams.get('state'),
      })
      .set('Cookie', cookieFrom(late, 'ceypass_attempt')!)
      .expect(302);
    expect(lateBack.headers.location).toBe(`${DONE}&ceypass_error=signed_out`);
  });

  it('a connect from the "Telegram removed" gate that leaves Telegram off their CeyPass says so', async () => {
    process.env.CEYPASS_API_KEY =
      'ak_live_0123456789abcdef.sk_live_test-secret';
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: LINK });
    await ctx.knex('member_wallet').insert({
      user_id: USER,
      kind: 'telegram',
      telegram_id: USER,
      ceypass_telegram: 'unlinked',
    });
    const token = ctx.tokenFor(USER);
    const DONE = `${APP}/ceypass-connected`;
    /** CeyPass, whose list of their Telegram accounts is `listed` */
    const ceypassListing = (listed: string[]) =>
      jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        if (url === `${ISSUER}/jwks`) return json(jwks);
        if (url === `${ISSUER}/oauth2/token`) {
          return json({ id_token: await idToken(), token_type: 'Bearer' });
        }
        if (url.startsWith(`${CEYPASS}/v1/auth/telegram/ticket`)) {
          return json(
            { error: { code: 'identity_in_use', message: 'x' } },
            409,
          );
        }
        if (url.startsWith(`${CEYPASS}/v1/user?`)) {
          return json({
            link_id: LINK,
            email: null,
            name: null,
            telegram: listed.map((id) => ({ id, username: null })),
          });
        }
        return json({ error: 'unexpected' }, 404);
      });
    const connect = async () => {
      const link = new URL(
        (
          await http()
            .post('/auth/ceypass/connect')
            .set('Authorization', `Bearer ${token}`)
            .send({ init_data: signedInitData(), in_browser: true })
            .expect(200)
        ).body.url,
      );
      const start = await openInBrowser(http, link);
      return http()
        .get('/auth/ceypass/callback')
        .query({
          code: 'the-code',
          state: new URL(start.headers.location).searchParams.get('state'),
        })
        .set('Cookie', cookieFrom(start, 'ceypass_attempt')!)
        .expect(302);
    };
    const stateOf = async (): Promise<string | null> =>
      (
        (await ctx
          .knex('member_wallet')
          .where({ telegram_id: USER })
          .first()) as { ceypass_telegram: string | null }
      ).ceypass_telegram;

    // "Link Telegram" unticked: connected, but the gate stays: say so
    const unticked = ceypassListing([]);
    expect((await connect()).headers.location).toBe(
      `${DONE}?ceypass_error=telegram_not_linked`,
    );
    expect(await stateOf()).toBe('unlinked');

    // Ticked: back in at once (no wait for user.updated)
    unticked.mockRestore();
    ceypassListing([USER]);
    expect((await connect()).headers.location).toBe(
      `${DONE}?ceypass=connected`,
    );
    expect(await stateOf()).toBe('linked');
    // Connected to that CeyPass account all along: no "CeyPass was connected"
    expect(notifyUser).not.toHaveBeenCalledWith(
      USER,
      expect.stringContaining('CeyPass</a> was connected'),
    );
  });

  it("a connect link opened in the phone's browser asks whose Telegram account it is, every time", async () => {
    const connect = async (in_browser: boolean) =>
      new URL(
        (
          await http()
            .post('/auth/ceypass/connect')
            .set({ Authorization: `Bearer ${ctx.tokenFor(USER)}` })
            .send({ init_data: signedInitData(), in_browser })
            .expect(200)
        ).body.url,
      );
    const link = await connect(true);
    const path = link.pathname + link.search;
    const open = (cookie = '', more = '') =>
      http()
        .get(path + more)
        .set('Cookie', cookie);
    const page = await open().expect(200);
    expect(page.text).toContain('Telegram');
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(cookieFrom(page, 'ceypass_attempt')).toBeUndefined();

    // Going there again with the cookie, a made-up answer, or somebody
    // else's answer isn't pressing Continue
    const cookie = cookieFrom(page, 'ceypass_connect')!;
    const ok = /ok=([0-9a-f]{64})/.exec(page.text)![1];
    await open(cookie).expect(200);
    await open(cookie, '&ok=1').expect(200);
    await open('', `&ok=${ok}`).expect(200);
    await open('ceypass_connect=other', `&ok=${ok}`).expect(200);
    // and it hasn't used the link up
    const start = await open(cookie, `&ok=${ok}`).expect(302);
    expect(start.headers.location).toContain('/oauth2/authorize');

    // That answer is for that link only
    const webview = await connect(false);
    const other = await http()
      .get(`${webview.pathname}${webview.search}&ok=${ok}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(cookieFrom(other, 'ceypass_attempt')).toBeUndefined();
  });

  it('a webview that dropped the cookie (iOS) is asked whose Telegram it is, and ends where it started', async () => {
    const connect = await http()
      .post('/auth/ceypass/connect')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .send({ return_to: '/dashboard/profile', init_data: signedInitData() })
      .expect(200);
    const start = await openInBrowser(
      http,
      new URL((connect.body as { url: string }).url),
    );
    expect(start.headers.location).toContain('/oauth2/authorize');
    mockCeyPass(idToken());
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({
        code: 'the-code',
        state: new URL(start.headers.location).searchParams.get('state'),
      })
      .set('Cookie', cookieFrom(start, 'ceypass_attempt')!)
      .expect(302);
    expect(back.headers.location).toBe(
      `${APP}/dashboard/profile?ceypass=connected`,
    );
  });

  it("refuses a Mini App connect without this member's fresh initData", async () => {
    const auth = { Authorization: `Bearer ${ctx.tokenFor(USER)}` };
    const connect = (init_data?: string) =>
      http()
        .post('/auth/ceypass/connect')
        .set(auth)
        .send({ return_to: '/dashboard/profile', init_data })
        .expect(403);
    // The Bearer token alone, another member's launch, or a forged one
    for (const init of [
      undefined,
      signedInitData('100000002'),
      signedInitData().replace(/hash=[0-9a-f]+/, 'hash=00'),
    ]) {
      expect((await connect(init)).body.code).toBe('miniapp_reopen_required');
    }
  });

  it("a re-keyed member's Mini App connect checks initData against their telegram_id", async () => {
    await rekeyMember(ctx.knex, USER, { execute: true });
    const res = await http()
      .post('/auth/ceypass/connect')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .send({ return_to: '/dashboard/profile', init_data: signedInitData() })
      .expect(200);
    expect(res.body.url).toContain('/auth/ceypass/miniapp-start?ticket=');
  });

  describe('Telegram link ticket at a Mini App connect', () => {
    const TICKET_URL = `${CEYPASS}/v1/auth/telegram/ticket`;

    /** CeyPass's ticket endpoint answering `answer`; the bodies it was sent */
    const mockTicket = (answer: () => Response | Promise<Response>) => {
      const sent: Record<string, unknown>[] = [];
      jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === TICKET_URL) {
          sent.push(
            JSON.parse(init?.body as string) as Record<string, unknown>,
          );
          return answer();
        }
        return new Response('{}', { status: 404 });
      });
      return sent;
    };
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    /** Connect from the Mini App, then open its link: CeyPass's authorize URL */
    const miniAppAuthorizeUrl = async (
      initData: string,
      extra: Record<string, unknown> = {},
    ) => {
      const connect = await http()
        .post('/auth/ceypass/connect')
        .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
        .send({
          return_to: '/dashboard/profile',
          init_data: initData,
          ...extra,
        })
        .expect(200);
      const start = await openLink(http, connect).expect(302);
      return new URL(start.headers.location);
    };

    beforeEach(() => {
      process.env.CEYPASS_API_KEY = 'ak_test_key.sk_test_secret';
    });

    it('sends this launch and the PKCE challenge, then asks CeyPass for consent', async () => {
      const sent = mockTicket(() => json({ expires_in: 600 }));
      const initData = signedInitData();
      const url = await miniAppAuthorizeUrl(initData);
      expect(sent).toEqual([
        {
          init_data: initData,
          code_challenge: url.searchParams.get('code_challenge'),
        },
      ]);
      expect(url.searchParams.get('prompt')).toBe('consent');
    });

    it('goes on as before when CeyPass says no or does not answer', async () => {
      const answers: (() => Response | Promise<Response>)[] = [
        () =>
          json({ error: { code: 'identity_in_use', message: 'In use' } }, 409),
        () => json({ error: { code: 'internal', message: 'Oops' } }, 500),
        () => {
          throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        },
      ];
      for (const answer of answers) {
        await resetData(ctx);
        const sent = mockTicket(answer);
        const url = await miniAppAuthorizeUrl(signedInitData());
        expect(sent).toHaveLength(1);
        expect(url.searchParams.get('code_challenge')).toBeTruthy();
        expect(url.searchParams.has('prompt')).toBe(false);
        jest.restoreAllMocks();
      }
    });

    it('"Use a different CeyPass account": CeyPass asks who signs in (prompt=login)', async () => {
      // With a Telegram link ticket: sign in again, then the consent screen
      mockTicket(() => json({ expires_in: 600 }));
      let url = await miniAppAuthorizeUrl(signedInitData(), {
        switch_account: true,
      });
      expect(url.searchParams.get('prompt')).toBe('login consent');
      jest.restoreAllMocks();
      // Without one
      await resetData(ctx);
      mockTicket(() =>
        json({ error: { code: 'identity_in_use', message: 'In use' } }, 409),
      );
      url = await miniAppAuthorizeUrl(signedInitData(), {
        switch_account: true,
      });
      expect(url.searchParams.get('prompt')).toBe('login');
      // From the web too
      await resetData(ctx);
      const token = ctx.tokenFor(USER);
      await ctx.knex('user_session').update({ kind: 'web' });
      const web = await http()
        .post('/auth/ceypass/connect')
        .set('Cookie', `sid=${token}`)
        .set('Origin', APP)
        .send({ switch_account: true })
        .expect(200);
      expect(new URL(web.body.url).searchParams.get('prompt')).toBe('login');
      // Not a boolean: refused
      await http()
        .post('/auth/ceypass/connect')
        .set('Cookie', `sid=${token}`)
        .set('Origin', APP)
        .send({ switch_account: 'yes' })
        .expect(400);
    });

    it('is never asked for without the CeyPass API, nor by a web connect', async () => {
      const sent = mockTicket(() => json({ expires_in: 600 }));
      // A web connect
      const token = ctx.tokenFor(USER);
      await ctx.knex('user_session').update({ kind: 'web' });
      const web = await startConnect(`sid=${token}`).expect(200);
      expect(new URL(web.body.url).searchParams.has('prompt')).toBe(false);
      // A Mini App connect without CEYPASS_API_KEY
      await resetData(ctx);
      delete process.env.CEYPASS_API_KEY;
      const url = await miniAppAuthorizeUrl(signedInitData());
      expect(url.searchParams.has('prompt')).toBe(false);
      expect(sent).toHaveLength(0);
    });
  });

  it('stops a Mini App connect once its session ended, and refuses a legacy JWT', async () => {
    const token = ctx.tokenFor(USER);
    const connectLink = () =>
      http()
        .post('/auth/ceypass/connect')
        .set('Authorization', `Bearer ${token}`)
        .send({ return_to: '/dashboard/profile', init_data: signedInitData() })
        .expect(200);

    // Logged out between the connect and CeyPass's answer
    const link = await connectLink();
    const start = await openLink(http, link).expect(302);
    const url = new URL(start.headers.location);
    const attempt = cookieFrom(start, 'ceypass_attempt')!;
    await http()
      .post('/auth/logout')
      .set('Authorization', `Bearer ${token}`)
      .expect(204);
    mockCeyPass(idToken());
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({ code: 'the-code', state: url.searchParams.get('state') })
      .set('Cookie', attempt)
      .expect(302);
    expect(back.headers.location).toBe(`${APP}/?login_error=signed_out`);
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBeNull();

    // A link from a session that has ended goes nowhere
    await resetData(ctx);
    const fresh = ctx.tokenFor(USER);
    const late = await http()
      .post('/auth/ceypass/connect')
      .set('Authorization', `Bearer ${fresh}`)
      .send({ init_data: signedInitData() })
      .expect(200);
    await http()
      .post('/auth/logout')
      .set('Authorization', `Bearer ${fresh}`)
      .expect(204);
    const refused = await openLink(http, late).expect(302);
    expect(refused.headers.location).toBe(`${APP}/?login_error=signed_out`);
    await http()
      .get('/auth/ceypass/miniapp-start')
      .query({ ticket: 'made-up' })
      .expect(302)
      .expect('Location', `${APP}/?ceypass_error=attempt_expired`);

    const legacy = await http()
      .post('/auth/ceypass/connect')
      .set('Authorization', `Bearer ${ctx.legacyTokenFor(USER)}`)
      .send({})
      .expect(403);
    expect(legacy.body.code).toBe('web_session_required');
  });

  it('refuses a connect from a session that is locked, or no longer this browser', async () => {
    const token = ctx.tokenFor(USER);
    await ctx.knex('user_session').update({ kind: 'web' });
    // With a passkey, a session that hasn't unlocked with it can't connect
    await ctx.knex('user_passkey').insert({
      user_id: USER,
      credential_id: 'cred-1',
      public_key: Buffer.from('x'),
      name: 'Phone',
    });
    const locked = await startConnect(`sid=${token}`).expect(403);
    expect(locked.body.code).toBe('passkey_required');

    // Unlocked when it started, then the browser logged out before coming back
    await ctx.knex('user_session').update({ unlocked_at: new Date() });
    const start = await startConnect(`sid=${token}`).expect(200);
    const url = new URL(start.body.url);
    const attempt = cookieFrom(start, 'ceypass_attempt') ?? '';
    await http()
      .post('/auth/logout')
      .set('Cookie', `sid=${token}`)
      .set('Origin', APP)
      .expect(204);
    mockCeyPass(idToken());
    const back = await http()
      .get('/auth/ceypass/callback')
      .query({ code: 'the-code', state: url.searchParams.get('state') })
      .set('Cookie', `${attempt}; sid=${token}`)
      .expect(302);
    expect(back.headers.location).toBe(`${APP}/?login_error=signed_out`);
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBeNull();
  });

  it('never lets a member disconnect CeyPass themselves', async () => {
    const token = ctx.tokenFor(USER);
    await ctx.knex('user_session').update({ kind: 'web' });
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: LINK });
    const res = await http()
      .delete('/auth/ceypass')
      .set('Cookie', `sid=${token}`)
      .set('Origin', APP)
      .expect(409);
    expect(res.body.code).toBe('ceypass_required');
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBe(LINK);
  });

  it('lets support disconnect CeyPass and end every session', async () => {
    const admin = { 'x-admin-key': process.env.ADMIN_API_KEY! };
    await http()
      .post(`/auth/ceypass/admin-disconnect/${USER}`)
      .set(admin)
      .expect(404);
    await ctx
      .knex('user')
      .where({ id: USER })
      .update({ ceypass_link_id: LINK });
    await http().post(`/auth/ceypass/admin-disconnect/${USER}`).expect(403);
    const res = await http()
      .post(`/auth/ceypass/admin-disconnect/${USER}`)
      .set(admin)
      .expect(200);
    expect(res.body.sessionsEnded).toBeGreaterThanOrEqual(1);
    expect(
      (await ctx.knex('user').where({ id: USER }).first()).ceypass_link_id,
    ).toBeNull();
    await http()
      .get('/auth/me')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .expect(401);
  });

  it('says a Telegram member has Telegram, even before their row has telegram_id', async () => {
    await ctx.knex('user').where({ id: USER }).update({ telegram_id: null });
    const res = await http()
      .get('/user/me')
      .set('Authorization', `Bearer ${ctx.tokenFor(USER)}`)
      .expect(200);
    expect(String(res.body.telegram_id)).toBe(USER);

    mockCeyPass(idToken());
    const { session } = await signIn();
    const me = await http()
      .get('/user/me')
      .set('Cookie', session ?? '')
      .expect(200);
    expect(me.body.telegram_id).toBeNull();
  });

  it('refuses a token from another key, another audience, or without link_id', async () => {
    const other = await jose.generateKeyPair('EdDSA');
    for (const [token, code] of [
      [idToken({}, other.privateKey), 'invalid_id_token'],
      [
        new jose.SignJWT({ link_id: LINK })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
          .setIssuer(ISSUER)
          .setAudience('someone-else')
          .setExpirationTime('5m')
          .sign(signingKey),
        'invalid_id_token',
      ],
      [idToken({ link_id: undefined }), 'missing_link_id'],
      [idToken({ link_id: 'not-a-link' }), 'missing_link_id'],
    ] as const) {
      ctx.app.get(CeyPassOidcService).resetKeys();
      mockCeyPass(token);
      const { back, session } = await signIn();
      expect(back.headers.location).toBe(`${APP}/?login_error=${code}`);
      expect(session).toBeUndefined();
      jest.restoreAllMocks();
    }
    expect(await ctx.knex('user').whereNotNull('ceypass_link_id')).toHaveLength(
      0,
    );
  });

  it('keeps the attempt only in a sealed cookie, checked on the way back', async () => {
    mockCeyPass(idToken());
    const start = await http().get('/auth/ceypass/start').expect(302);
    const attempt = cookieFrom(start, 'ceypass_attempt')!;
    const state = new URL(start.headers.location).searchParams.get('state')!;
    // Sealed: neither the state nor the PKCE verifier can be read from it
    expect(attempt).not.toContain(state);

    const back = (query: Record<string, string>, cookie: string) =>
      http().get('/auth/ceypass/callback').query(query).set('Cookie', cookie);

    const bad = await back({ code: 'c', state: 'wrong' }, attempt).expect(302);
    expect(bad.headers.location).toBe(`${APP}/?login_error=bad_state`);
    // The callback always clears the cookie
    expect(cookieFrom(bad, 'ceypass_attempt')).toBe('ceypass_attempt=');

    // An altered cookie, or none, is no attempt
    const [name, value] = attempt.split('=');
    const flipped = `${value.slice(0, -2)}${value.endsWith('AA') ? 'BB' : 'AA'}`;
    for (const cookie of [`${name}=${flipped}`, '']) {
      const res = await back({ code: 'c', state }, cookie).expect(302);
      expect(res.headers.location).toBe(`${APP}/?login_error=attempt_expired`);
    }

    // Nor is one past its 10 minutes
    const now = Date.now();
    const later = jest
      .spyOn(Date, 'now')
      .mockReturnValue(now + 10 * 60 * 1000 + 1);
    const late = await back({ code: 'c', state }, attempt).expect(302);
    later.mockRestore();
    expect(late.headers.location).toBe(`${APP}/?login_error=attempt_expired`);
    expect(await ctx.knex('user').whereNotNull('ceypass_link_id')).toHaveLength(
      0,
    );
  });

  it('tells the app whether it is on', async () => {
    expect((await http().get('/auth/ceypass').expect(200)).body).toEqual({
      enabled: true,
      kyc: !!process.env.CEYPASS_API_KEY,
      bank_accounts: !!process.env.CEYPASS_API_KEY,
      required: !!process.env.CEYPASS_API_KEY,
      manage_url: `${CEYPASS}/profile`,
    });
    // Without an API key: sign-in only, and no Mini App gate
    delete process.env.CEYPASS_API_KEY;
    const on = await http().get('/auth/ceypass').expect(200);
    expect(on.body).toEqual({
      enabled: true,
      kyc: false,
      bank_accounts: false,
      required: false,
      manage_url: `${CEYPASS}/profile`,
    });
    delete process.env.CEYPASS_CLIENT_ID;
    const off = await http().get('/auth/ceypass').expect(200);
    expect(off.body).toEqual({
      enabled: false,
      kyc: false,
      bank_accounts: false,
      required: false,
      manage_url: null,
    });
  });

  it('is off without a client ID', async () => {
    delete process.env.CEYPASS_CLIENT_ID;
    const res = await http().get('/auth/ceypass/start').expect(302);
    expect(res.headers.location).toBe(`${APP}/?login_error=not_configured`);
  });
});
