import * as request from 'supertest';
import {
  createTestApp,
  OTHER_USER,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';
import { RedisService } from '../src/modules/redis/redis.service';

const CEYPASS = 'https://pass.example.test';
const KEY = 'ak_live_0123456789abcdef.sk_live_test-secret';
const LINK = 'lnk_AbCdEfGhIjKlMnOp';

/**
 * Contact details come from CeyPass (name, email, ID address) plus the phone
 * we keep; a checkout asks for what's missing.
 */
describe('Contact details from CeyPass (e2e)', () => {
  let ctx: TestContext;
  const http = () => request(ctx.app.getHttpServer());
  const env: Record<string, string | undefined> = {};
  const auth = () => ({ Authorization: `Bearer ${ctx.tokenFor(USER)}` });
  /** CeyPass's answer per path (query left out); the same every time */
  let answers: Record<string, { status?: number; body: unknown }>;
  let calls: string[];
  /** A link CeyPass fails for (500) */
  let failLink: string | null;

  const ceyPassUser = (over: Record<string, unknown> = {}) => ({
    body: {
      link_id: LINK,
      email: 'nimal@example.com',
      name: 'Nimal Kumara Perera',
      ...over,
    },
  });
  const ceyPassKyc = (over: Record<string, unknown> = {}) => ({
    body: {
      link_id: LINK,
      status: 'VERIFIED',
      verified_at: '2026-12-01T00:00:00.000Z',
      profile: {
        full_name: 'NIMAL KUMARA PERERA',
        date_of_birth: '1990-01-15',
        nationality: 'Sri Lanka',
        nationality_code: 'LKA',
      },
      address: '12 Galle Road, Colombo 03',
      ...over,
    },
  });
  const buy = () =>
    http().post('/buy/payhere-link').set(auth()).send({ amount_lkr: 1000 });

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());
  beforeEach(async () => {
    await resetData(ctx);
    for (const key of ['CEYPASS_URL', 'CEYPASS_CLIENT_ID', 'CEYPASS_API_KEY']) {
      env[key] = process.env[key];
    }
    process.env.CEYPASS_URL = CEYPASS;
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.CEYPASS_API_KEY = KEY;
    // Linked, with only the phone of our old profile copy
    await ctx.knex('user').where('id', USER).update({
      ceypass_link_id: LINK,
      email: 'old@example.com',
      address: null,
      city: null,
    });

    answers = { '/v1/user': ceyPassUser(), '/v1/kyc': ceyPassKyc() };
    calls = [];
    failLink = null;
    const realFetch = global.fetch;
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(CEYPASS)) return realFetch(input, init);
      const path = url.slice(CEYPASS.length).split('?')[0];
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (failLink && url.includes(failLink)) {
        return new Response('{}', { status: 500 });
      }
      const answer = answers[path];
      if (!answer) throw new Error(`No CeyPass answer for ${path}`);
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

  it('fills the checkout from CeyPass and our phone, never our old copies', async () => {
    const res = await buy().expect(201);
    const link = new URL(res.body.link as string).searchParams;
    expect(link.get('first_name')).toBe('Nimal');
    expect(link.get('last_name')).toBe('Kumara Perera');
    expect(link.get('email')).toBe('nimal@example.com');
    expect(link.get('phone')).toBe('0771234567');
    expect(link.get('address')).toBe('12 Galle Road, Colombo 03');
    expect(link.get('city')).toBe('Colombo 03');
    expect(link.get('country')).toBe('Sri Lanka');
    expect(calls).toEqual(
      expect.arrayContaining(['GET /v1/user', 'GET /v1/kyc']),
    );
  });

  it('asks for the phone and address, then uses what they typed', async () => {
    await ctx.knex('user').where('id', USER).update({ phone: null });
    answers['/v1/kyc'] = ceyPassKyc({ address: null });

    const refused = await buy().expect(409);
    expect(refused.body.code).toBe('checkout_details_required');
    expect(refused.body.missing).toEqual(['phone', 'address']);
    // Nothing was ordered
    expect(await ctx.knex('buy_order').count('* as n').first()).toEqual({
      n: '0',
    });

    const saved = await http()
      .put('/user/checkout-details')
      .set(auth())
      .send({
        phone: '+94771234567',
        address: '5 Temple Road',
        city: 'Kandy',
      })
      .expect(200);
    expect(saved.body).toEqual({ missing: [] });

    const link = new URL((await buy().expect(201)).body.link as string)
      .searchParams;
    expect(link.get('phone')).toBe('+94771234567');
    expect(link.get('address')).toBe('5 Temple Road');
    expect(link.get('city')).toBe('Kandy');

    // Once CeyPass has the address on their ID, that one is used
    answers['/v1/kyc'] = ceyPassKyc();
    const later = new URL((await buy().expect(201)).body.link as string)
      .searchParams;
    expect(later.get('address')).toBe('12 Galle Road, Colombo 03');
  });

  it('asks a plan checkout too, and wants a verified email from CeyPass', async () => {
    answers['/v1/user'] = ceyPassUser({ email: null });
    const res = await http()
      .post('/subscription/payhere-link')
      .set(auth())
      .send({ package_id: PACKAGE_WEEKLY })
      .expect(409);
    expect(res.body.code).toBe('checkout_details_required');
    expect(res.body.missing).toEqual(['email']);
  });

  it('refuses a half address and a bad phone', async () => {
    await http()
      .put('/user/checkout-details')
      .set(auth())
      .send({ address: '5 Temple Road' })
      .expect(400);
    await http()
      .put('/user/checkout-details')
      .set(auth())
      .send({ phone: '0771234567' })
      .expect(400);
  });

  it('no longer saves the old profile form', async () => {
    const res = await http()
      .post('/user')
      .set(auth())
      .send({
        first_name: 'X',
        last_name: 'Y',
        email: 'x@example.com',
        phone: '+94770000000',
        address: 'Somewhere 1',
        city: 'Galle',
        country: 'Sri Lanka',
      })
      .expect(410);
    expect(res.body.code).toBe('profile_managed_by_ceypass');
    const row = await ctx.knex('user').where('id', USER).first();
    expect(row.email).toBe('old@example.com');
    expect(row.phone).toBe('0771234567');
  });

  it('shows admins the contact details from CeyPass, with our phone', async () => {
    const cookies = await signInAdmin(ctx);
    const res = await http()
      .get('/admin/members')
      .query({ q: USER })
      .set('Cookie', cookies)
      .set('Origin', ADMIN_ORIGIN)
      .expect(200);
    const member = (res.body.items as Record<string, unknown>[]).find(
      (item) => item.id === USER,
    );
    expect(member).toMatchObject({
      email: 'nimal@example.com',
      phone: '0771234567',
      city: 'Colombo 03',
      country: 'Sri Lanka',
    });
  });

  it('still lists members when CeyPass fails for one of them', async () => {
    const OTHER_LINK = 'lnk_ZyXwVuTsRqPoNmLk';
    await ctx
      .knex('user')
      .where('id', OTHER_USER)
      .update({ ceypass_link_id: OTHER_LINK });
    failLink = OTHER_LINK;
    const cookies = await signInAdmin(ctx);
    const res = await http()
      .get('/admin/members')
      .set('Cookie', cookies)
      .set('Origin', ADMIN_ORIGIN)
      .expect(200);
    const byId = new Map(
      (res.body.items as Record<string, unknown>[]).map((item) => [
        item.id,
        item,
      ]),
    );
    expect(byId.get(USER)).toMatchObject({
      email: 'nimal@example.com',
      kycStatus: 'APPROVED',
      liveUnavailable: false,
    });
    expect(byId.get(OTHER_USER)).toMatchObject({
      email: null,
      city: null,
      country: null,
      kycStatus: null,
      phone: '0771234567',
      liveUnavailable: true,
    });
  });

  it('shows the name they go by on CeyPass, a rename too', async () => {
    await ctx.knex('user').where('id', USER).update({
      first_name: 'Old',
      last_name: 'Copy',
    });
    const me = () => http().get('/user/me').set(auth()).expect(200);

    expect((await me()).body).toMatchObject({
      first_name: 'Nimal',
      last_name: 'Kumara Perera',
    });
    // Renamed on CeyPass: shows once the minute's cache is gone
    answers['/v1/user'] = ceyPassUser({ name: 'Kamal' });
    await ctx.app.get(RedisService).delByPattern('dca:ceypass-profile:*');
    expect((await me()).body).toMatchObject({
      first_name: 'Kamal',
      last_name: '',
    });
    // Our copy is never written
    expect(
      await ctx.knex('user').where('id', USER).first('first_name'),
    ).toEqual({ first_name: 'Old' });
  });

  it('keeps our copy of the name while CeyPass cannot be read', async () => {
    await ctx.knex('user').where('id', USER).update({ first_name: 'Old' });
    failLink = LINK;
    const res = await http().get('/user/me').set(auth()).expect(200);
    expect(res.body.first_name).toBe('Old');
  });

  it('keeps our copy of the name once the link died', async () => {
    await ctx.knex('user').where('id', USER).update({
      first_name: 'Old',
      ceypass_state: 'needs_reconnect',
    });
    const res = await http().get('/user/me').set(auth()).expect(200);
    expect(res.body.first_name).toBe('Old');
    expect(calls).not.toContain('GET /v1/user');
  });

  it('shows their verified email on CeyPass, a change too, never our old copy', async () => {
    const email = async () => {
      const res = await http().get('/user/me').set(auth()).expect(200);
      return (res.body as { email: string | null }).email;
    };
    const uncache = () =>
      ctx.app.get(RedisService).delByPattern('dca:ceypass-profile:*');

    expect(await email()).toBe('nimal@example.com');
    answers['/v1/user'] = ceyPassUser({ email: 'new@example.com' });
    await uncache();
    expect(await email()).toBe('new@example.com');
    // Not verified on CeyPass yet
    answers['/v1/user'] = ceyPassUser({ email: null });
    await uncache();
    expect(await email()).toBeNull();
    // CeyPass can't be read
    await uncache();
    failLink = LINK;
    expect(await email()).toBeNull();
    // The link died
    await ctx
      .knex('user')
      .where('id', USER)
      .update({ ceypass_state: 'needs_reconnect' });
    expect(await email()).toBeNull();
  });

  it('shows our own email while CeyPass is off', async () => {
    delete process.env.CEYPASS_API_KEY;
    const res = await http().get('/user/me').set(auth()).expect(200);
    expect(res.body.email).toBe('old@example.com');
  });
});
