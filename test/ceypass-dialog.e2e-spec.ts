import * as request from 'supertest';
import {
  createTestApp,
  OTHER_USER,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { importEsm } from '../src/common/import-esm';
import { CeyPassOidcService } from '../src/modules/auth/ceypass-oidc.service';
import { AUTH_RATE_LIMITS } from '../src/modules/auth/auth-rate-limiter';
import { TelegramLoggerService } from '../src/modules/telegram-logger/telegram-logger.service';

type Jose = typeof import('jose');

const APP = 'https://app.example.test';
const CEYPASS = 'https://pass.example.test';
const ISSUER = `${CEYPASS}/api/auth`;
const LINK = 'lnk_AbCdEfGhIjKlMnOp';
const OTHER_LINK = 'lnk_ZzYyXxWwVvUuTtSs';
const ALL = ['openid', 'profile', 'contact', 'kyc.status'];

type Answer = { status?: number; body: unknown };
type Sent = { path: string; body: Record<string, unknown> };

const cookieFrom = (
  res: request.Response,
  name: string,
): string | undefined => {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return raw?.find((c) => c.startsWith(`${name}=`))?.split(';')[0];
};

/** CeyPass's login dialog and profile box (ceypass-dialog.controller.ts) */
describe('CeyPass login dialog and profile box (e2e)', () => {
  let ctx: TestContext;
  let jose: Jose;
  let signingKey: CryptoKey;
  let jwks: { keys: unknown[] };
  const env: Record<string, string | undefined> = {};
  const http = () => request(ctx.app.getHttpServer());

  /** Stands in for CeyPass: what each path answers, and what we sent it */
  const mockCeyPass = (answers: Record<string, Answer>, linkId = LINK) => {
    const sent: Sent[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const reply = ({ status = 200, body }: Answer) =>
        new Response(JSON.stringify(body), { status });
      if (url.href === `${ISSUER}/jwks`) return reply({ body: jwks });
      if (url.href === `${ISSUER}/oauth2/token`) {
        const token = await new jose.SignJWT({ link_id: linkId, name: 'Nimal' })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
          .setIssuer(ISSUER)
          .setAudience('bd-client')
          .setSubject('sub')
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(signingKey);
        return reply({ body: { id_token: token } });
      }
      const answer = answers[url.pathname];
      if (!answer) {
        return reply({ status: 404, body: { error: { code: 'unexpected' } } });
      }
      sent.push({
        path: url.pathname,
        body: init?.body
          ? (JSON.parse(init.body as string) as Record<string, unknown>)
          : {},
      });
      return reply(answer);
    });
    return sent;
  };

  const post = (step: string, body: object, cookie = '', origin = APP) =>
    http()
      .post(`/auth/ceypass/${step}`)
      .set('Cookie', cookie)
      .set('Origin', origin)
      .send(body);

  const started: Answer = {
    body: { status: 'code_sent', login_token: 'mal_1', expires_in: 600 },
  };
  const verified = (over: object = {}): Answer => ({
    body: {
      status: 'signed_in',
      link_id: LINK,
      scopes: ['openid'],
      created: true,
      consent_token: 'dac_1',
      ...over,
    },
  });

  /** Types the email, then the code */
  const typeCode = async (cookie = '') => {
    const email = await post('email', { email: 'a@b.lk' }, cookie).expect(200);
    const step = cookieFrom(email, 'ceypass_dialog')!;
    return post('code', { code: '123456' }, [step, cookie].join('; '));
  };

  /** A web session of a member with this CeyPass link */
  const webSession = async (userId: string, link: string | null = LINK) => {
    await ctx
      .knex('user')
      .where({ id: userId })
      .update({ ceypass_link_id: link });
    const token = ctx.tokenFor(userId);
    await ctx
      .knex('user_session')
      .where({ user_id: userId })
      .update({ kind: 'web' });
    return `sid=${token}`;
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
    jest
      .spyOn(ctx.app.get(TelegramLoggerService), 'notifyUser')
      .mockResolvedValue(true);
    for (const [key, value] of Object.entries({
      APP_URL: APP,
      CEYPASS_URL: CEYPASS,
      CEYPASS_CLIENT_ID: 'bd-client',
      CEYPASS_API_KEY: 'ak_live_0123456789abcdef.sk_live_test',
    })) {
      env[key] = process.env[key];
      process.env[key] = value;
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('a typed code signs a new member up, then Allow shares their details', async () => {
    const sent = mockCeyPass({
      '/v1/auth/email': started,
      '/v1/auth/email/verify': verified(),
      '/v1/auth/consent': verified(),
      '/v1/user': { body: { link_id: LINK, email: 'a@b.lk', name: 'Nimal' } },
    });
    const code = await typeCode();
    expect(code.status).toBe(200);
    expect(code.body).toEqual({
      allow: ['profile', 'contact', 'kyc.status'],
      new_member: true,
    });
    expect(sent.slice(0, 2)).toEqual([
      { path: '/v1/auth/email', body: { email: 'a@b.lk' } },
      {
        path: '/v1/auth/email/verify',
        body: { login_token: 'mal_1', code: '123456' },
      },
    ]);
    // CeyPass's tokens never reach the page in the clear
    expect(JSON.stringify([code.body, code.headers])).not.toContain('dac_1');

    // Logged in already, whatever they answer next
    const session = cookieFrom(code, 'sid')!;
    await http().get('/auth/me').set('Cookie', session).expect(200);

    const step = cookieFrom(code, 'ceypass_dialog')!;
    const allow = await post('allow', {}, `${session}; ${step}`).expect(200);
    expect(sent.find((s) => s.path === '/v1/auth/consent')!.body).toEqual({
      consent_token: 'dac_1',
      scopes: ['profile', 'contact', 'kyc.status'],
    });
    expect(cookieFrom(allow, 'ceypass_dialog')).toBe('ceypass_dialog=');
    const member = await ctx
      .knex('user')
      .where({ ceypass_link_id: LINK })
      .first();
    expect(member.first_name).toBe('Nimal');
  });

  it('a member who shares it all already is not asked, and their last session here ends', async () => {
    const before = await webSession(USER);
    mockCeyPass({
      '/v1/auth/email': started,
      '/v1/auth/email/verify': verified({ scopes: ALL }),
    });
    const code = await typeCode(before);
    expect(code.body).toEqual({ new_member: false });
    const me = await http()
      .get('/auth/me')
      .set('Cookie', cookieFrom(code, 'sid')!)
      .expect(200);
    expect(me.body.user.id).toBe(USER);
    await http().get('/auth/me').set('Cookie', before).expect(401);
  });

  it('does not ask when CeyPass does not trust us to show Allow', async () => {
    mockCeyPass({
      '/v1/auth/email': started,
      '/v1/auth/email/verify': verified({ consent_token: undefined }),
    });
    expect((await typeCode()).body).toEqual({ new_member: true });
  });

  it('a wrong code, a second factor and CeyPass failing come in the shape the dialog reads', async () => {
    const failing = async (status: number, error: object) => {
      mockCeyPass({
        '/v1/auth/email': started,
        '/v1/auth/email/verify': { status, body: { error } },
      });
      const res = await typeCode();
      expect(cookieFrom(res, 'sid')).toBeUndefined();
      return { status: res.status, body: res.body as unknown };
    };
    expect(
      await failing(400, { code: 'wrong_code', attempts_left: 4 }),
    ).toEqual({ status: 400, body: { error: 'wrong_code', attempts_left: 4 } });
    expect(await failing(403, { code: 'second_factor_required' })).toEqual({
      status: 403,
      body: { error: 'second_factor_required' },
    });
    // Our key being wrong must not sign the app out
    expect(await failing(401, { code: 'invalid_api_key' })).toEqual({
      status: 502,
      body: { error: 'ceypass_unavailable' },
    });
    // No code was sent from this browser
    const none = await post('code', { code: '123456' }).expect(404);
    expect(none.body).toEqual({ error: 'login_not_found' });
  });

  it('only the app may start a login, and too many tries wait', async () => {
    const sent = mockCeyPass({ '/v1/auth/email': started });
    await post('email', { email: 'a@b.lk' }, '', 'https://evil.test').expect(
      403,
    );
    await post('code', { code: '123456' }, '', 'https://evil.test').expect(403);
    await http()
      .post('/auth/ceypass/email')
      .send({ email: 'a@b.lk' })
      .expect(403);
    expect(sent).toEqual([]);
    // All in one of the limiter's minutes
    jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    for (let i = 0; i < AUTH_RATE_LIMITS.ceypassEmail; i++) {
      await post('email', { email: 'a@b.lk' }).expect(200);
    }
    const limited = await post('email', { email: 'a@b.lk' }).expect(429);
    expect(limited.body).toEqual({ error: 'rate_limited', retry_after: 60 });
    expect(sent).toHaveLength(AUTH_RATE_LIMITS.ceypassEmail);
  });

  it('Allow is for the member who just logged in, once signed in', async () => {
    const sent = mockCeyPass({
      '/v1/auth/email': started,
      '/v1/auth/email/verify': verified(),
      '/v1/auth/consent': verified(),
    });
    const code = await typeCode();
    const step = cookieFrom(code, 'ceypass_dialog')!;
    // Refused by a guard, still in the shape the dialog reads
    expect((await post('allow', {}, step).expect(401)).body).toMatchObject({
      error: 'consent_token_not_found',
    });
    expect((await post('code', {}).expect(400)).body).toMatchObject({
      error: 'invalid_request',
    });
    const other = await webSession(OTHER_USER, OTHER_LINK);
    await post('allow', {}, `${other}; ${step}`).expect(404);
    await post('allow', {}, other).expect(404);
    expect(sent.some((s) => s.path === '/v1/auth/consent')).toBe(false);
  });

  it('the profile box shows what the member shares, and nothing signed out', async () => {
    await http().get('/auth/ceypass/profile').expect(401);
    const session = await webSession(USER);
    const profile = () =>
      http().get('/auth/ceypass/profile').set('Cookie', session);
    mockCeyPass({
      '/v1/user': {
        body: {
          link_id: LINK,
          email: 'a@b.lk',
          name: 'Nimal',
          picture: `${CEYPASS}/avatar/x`,
        },
      },
      '/v1/kyc': { body: { link_id: LINK, status: 'VERIFIED' } },
    });
    const all = await profile().expect(200);
    expect(all.headers['cache-control']).toBe('no-store');
    expect(all.body).toEqual({
      name: 'Nimal',
      email: 'a@b.lk',
      picture: `${CEYPASS}/avatar/x`,
      id_verified: true,
      can_ask: false,
    });

    mockCeyPass({
      '/v1/user': { body: { link_id: LINK } },
      '/v1/kyc': {
        status: 403,
        body: { error: { code: 'insufficient_scope' } },
      },
    });
    expect((await profile().expect(200)).body).toEqual({
      name: null,
      email: null,
      picture: null,
      id_verified: false,
      can_ask: true,
    });

    // Another member gets their own link's answer, never this one's
    const fetched = jest.mocked(global.fetch);
    fetched.mockClear();
    const other = await webSession(OTHER_USER, OTHER_LINK);
    await http().get('/auth/ceypass/profile').set('Cookie', other).expect(200);
    for (const [url] of fetched.mock.calls) {
      expect((url as URL | string).toString()).toContain(OTHER_LINK);
    }
    await webSession(OTHER_USER, null);
    await http().get('/auth/ceypass/profile').set('Cookie', other).expect(409);
  });

  it('the box logs out, and only from the app', async () => {
    const session = await webSession(USER);
    await post('logout', {}, session, 'https://evil.test').expect(403);
    await post('logout', {}, session).expect(204);
    await http().get('/auth/me').set('Cookie', session).expect(401);
  });

  describe('on CeyPass (start?method=)', () => {
    const start = async (method: string, session = '') => {
      const res = await http()
        .get('/auth/ceypass/start')
        .query({ method })
        .set('Cookie', session)
        .expect(302);
      return {
        url: new URL(res.headers.location),
        attempt: cookieFrom(res, 'ceypass_attempt'),
      };
    };
    const back = async (
      trip: Awaited<ReturnType<typeof start>>,
      session = '',
      query: Record<string, string> = { code: 'c' },
    ) =>
      http()
        .get('/auth/ceypass/callback')
        .query({ state: trip.url.searchParams.get('state'), ...query })
        .set('Cookie', [trip.attempt, session].filter(Boolean).join('; '))
        .expect(302);

    it('a login asks for the same details and comes back to the sign-in page', async () => {
      mockCeyPass({});
      const trip = await start('ceypass');
      expect(trip.url.searchParams.get('scope')).toBe(ALL.join(' '));
      const done = await back(trip);
      expect(done.headers.location).toBe(
        `${APP}/?ceypass=signed_in&new_member=1`,
      );
      expect(cookieFrom(done, 'sid')).toBeDefined();

      const denied = await back(await start('ceypass'), '', {
        error: 'access_denied',
      });
      expect(denied.headers.location).toBe(`${APP}/?ceypass=denied`);
      expect(cookieFrom(denied, 'sid')).toBeUndefined();
    });

    it('a trip that took too long, or too many of them, failed', async () => {
      mockCeyPass({});
      const session = await webSession(USER);
      const expired = async (method: string) => {
        const trip = await start(method, session);
        // The browser dropped the cookie after 10 minutes
        return (await back({ ...trip, attempt: undefined })).headers.location;
      };
      expect(await expired('ceypass')).toBe(`${APP}/?ceypass=failed`);
      expect(await expired('details')).toBe(
        `${APP}/dashboard/profile?ceypass=failed`,
      );

      const trip = await start('ceypass');
      jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      for (let i = 0; i < AUTH_RATE_LIMITS.callback; i++) {
        await http().get('/auth/ceypass/callback').expect(302);
      }
      const limited = await back(trip);
      expect(limited.headers.location).toBe(`${APP}/?ceypass=failed`);
      expect(cookieFrom(limited, 'sid')).toBeUndefined();
    });

    it('"Show my details" keeps the session, and only for their own CeyPass', async () => {
      const page = `${APP}/dashboard/profile`;
      mockCeyPass({});
      const session = await webSession(USER);
      const done = await back(await start('details', session), session);
      expect(done.headers.location).toBe(`${page}?ceypass=signed_in`);
      expect(cookieFrom(done, 'sid')).toBeUndefined();

      // Somebody else is signed in on CeyPass
      mockCeyPass({}, OTHER_LINK);
      const wrong = await back(await start('details', session), session);
      expect(wrong.headers.location).toBe(`${page}?ceypass=failed`);
      expect(cookieFrom(wrong, 'sid')).toBeUndefined();
      expect(
        await ctx.knex('user').where({ ceypass_link_id: OTHER_LINK }),
      ).toEqual([]);

      // Logged out meanwhile, or never logged in
      mockCeyPass({});
      const gone = await back(await start('details', session));
      expect(gone.headers.location).toBe(`${page}?ceypass=failed`);
      const signedOut = await start('details');
      expect(signedOut.url.href).toBe(`${APP}/?ceypass=failed`);
    });
  });
});
