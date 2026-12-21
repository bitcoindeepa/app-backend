import * as request from 'supertest';
import {
  createTestApp,
  OTHER_USER,
  PACKAGE_MONTHLY,
  PACKAGE_WEEKLY,
  resetData,
  TestContext,
  USER,
} from './support/test-app';
import { ADMIN_ORIGIN, signInAdmin } from './support/admin-session';

interface Member {
  id: string;
  name: string;
  kycStatus: string;
  ceypass: string;
  activePlan: string | null;
  totalPaidLkr: number;
  satoshis: number;
  retiredAt?: string | null;
  retiredInto?: string | null;
}
interface Page {
  items: Member[];
  total: number;
  pageCount: number;
}

describe('Admin members list (e2e)', () => {
  let ctx: TestContext;
  let cookies: string[];
  const list = (query = '') =>
    request(ctx.app.getHttpServer())
      .get(`/admin/members${query}`)
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies);
  const http = () => request(ctx.app.getHttpServer());
  const ok = async (query = '') => (await list(query).expect(200)).body as Page;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.close());

  beforeEach(async () => {
    // resetData adds USER ("Test User", KYC approved) and OTHER_USER
    // ("Other User", not started), both with test@example.com
    await resetData(ctx);
    cookies = await signInAdmin(ctx);

    // 23 older members M01..M23 (M23 newest of them); odd ones KYC approved
    const base = Date.parse('2026-01-01T00:00:00Z');
    await ctx.knex('user').insert(
      Array.from({ length: 23 }, (_, i) => {
        const n = i + 1;
        return {
          id: String(200000000 + n),
          first_name: 'Member',
          last_name: `M${String(n).padStart(2, '0')}`,
          email: `m${n}@members.test`,
          address: 'x',
          city: 'Kandy',
          country: 'Sri Lanka',
          kyc_status: n % 2 ? 'APPROVED' : 'NOT_STARTED',
          created_at: new Date(base + n * 86_400_000),
        };
      }),
    );

    await ctx.knex('subscription').insert([
      { payhere_sub_id: 'S1', user_id: USER, package_id: PACKAGE_WEEKLY },
      {
        payhere_sub_id: 'S2',
        user_id: OTHER_USER,
        package_id: PACKAGE_MONTHLY,
        is_active: false,
      },
    ]);
    const tx = (
      id: string,
      sub: string,
      status: string,
      gross: number,
      sats: number,
      settled = status === 'SUCCESS',
    ) => ({
      payhere_pay_id: id,
      payhere_sub_id: sub,
      user_id: sub === 'S1' ? USER : OTHER_USER,
      status,
      gross_amount: gross,
      satoshis_purchased: sats,
      settled,
    });
    await ctx.knex('transaction').insert([
      tx('T1', 'S1', 'SUCCESS', 1000, 5000),
      tx('T2', 'S1', 'SUCCESS', 3000, 15000),
      tx('T3', 'S1', 'FAILED', 1000, 5000),
      tx('T4', 'S2', 'SUCCESS', 500, 2500),
      // paid, but the sats weren't sent: reported apart
      tx('T5', 'S1', 'SUCCESS', 700, 3500, false),
    ]);
  });

  it('needs an admin session', async () => {
    await request(ctx.app.getHttpServer()).get('/admin/members').expect(401);
  });

  it('pages through every member newest first, without overlap', async () => {
    const pages = await Promise.all(
      [1, 2, 3].map((p) => ok(`?pageSize=10&page=${p}`)),
    );
    expect(pages[0]).toMatchObject({ total: 25, pageCount: 3 });
    expect(pages[2].items).toHaveLength(5);
    const ids = pages.flatMap((p) => p.items.map((m) => m.id));
    expect(new Set(ids).size).toBe(25);
    // the two base members were created just now, M01 is the oldest
    expect(ids.slice(0, 2).sort()).toEqual([USER, OTHER_USER].sort());
    expect(ids[24]).toBe('200000001');
  });

  it('shows plan and successful-payment totals per member', async () => {
    const { items } = await ok('?pageSize=10');
    const user = items.find((m) => m.id === USER);
    const other = items.find((m) => m.id === OTHER_USER);
    expect(user).toMatchObject({
      name: 'Test User',
      kycStatus: 'APPROVED',
      activePlan: 'Shrimp Weekly',
      totalPaidLkr: 4000,
      satoshis: 20000,
      unsettledLkr: 700,
    });
    expect(other).toMatchObject({
      activePlan: null,
      totalPaidLkr: 500,
      satoshis: 2500,
      unsettledLkr: 0,
    });
  });

  it('filters by CeyPass status and subscription', async () => {
    // M01 connected, M02 stopped sharing, M03 held by CeyPass; the rest never connected
    const set = (n: number, link: string, state: string | null) =>
      ctx
        .knex('user')
        .where({ id: String(200000000 + n) })
        .update({ ceypass_link_id: link, ceypass_state: state });
    await set(1, 'link-1', null);
    await set(2, 'link-2', 'needs_reconnect');
    await set(3, 'link-3', 'on_hold');
    // Held, then disconnected: still on hold, not "not connected"
    await ctx
      .knex('user')
      .where({ id: String(200000004) })
      .update({ ceypass_link_id: null, ceypass_state: 'on_hold' });
    const ids = async (status: string) =>
      (await ok(`?ceypass=${status}`)).items.map((m) => m.id);
    expect(await ids('connected')).toEqual([String(200000001)]);
    expect(await ids('needs_reconnect')).toEqual([String(200000002)]);
    expect(await ids('on_hold')).toEqual([
      String(200000004),
      String(200000003),
    ]);
    expect((await ok('?ceypass=not_connected')).total).toBe(21); // USER, OTHER_USER + 19 Ms
    const all = await ok('?pageSize=50');
    const status = new Map(all.items.map((m) => [m.id, m.ceypass]));
    expect(status.get(String(200000002))).toBe('needs_reconnect');
    expect(status.get(USER)).toBe('not_connected');

    expect((await ok('?subscription=active')).items.map((m) => m.id)).toEqual([
      USER,
    ]);
    expect((await ok('?subscription=none')).total).toBe(24);
  });

  it('searches by id, name, email and phone', async () => {
    expect((await ok(`?q=${USER}`)).items.map((m) => m.id)).toEqual([USER]);
    expect((await ok('?q=other%20us')).total).toBe(1);
    expect((await ok('?q=members.test')).total).toBe(23);
    expect((await ok('?q=0771234567')).total).toBe(2);
    expect((await ok('?q=%25')).total).toBe(0);
  });

  it('shows and searches both usernames', async () => {
    await ctx
      .knex('user')
      .where('id', USER)
      .update({ tg_username: 'Test_TG', username: 'satoshi_fan' });
    const byTg = await ok('?q=test_tg');
    expect(byTg.items.map((m) => m.id)).toEqual([USER]);
    expect(byTg.items[0]).toMatchObject({
      tgUsername: 'Test_TG',
      username: 'satoshi_fan',
    });
    expect((await ok('?q=%40satoshi')).items.map((m) => m.id)).toEqual([USER]);
    expect((await ok('?q=%40nobody_here')).total).toBe(0);
  });

  it('lists retired members with retiredAt / retiredInto (null for everyone else)', async () => {
    const id = '7d1c2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
    const at = new Date('2026-12-10T08:00:00Z');
    await ctx.knex('user').insert({
      id,
      account_id: id,
      first_name: 'Retired',
      kyc_status: 'NOT_STARTED',
      retired_at: at,
      retired_into: USER,
    });
    const { items, total } = await ok('?pageSize=100');
    expect(total).toBe(26);
    expect(items.find((m) => m.id === id)).toMatchObject({
      retiredAt: at.toISOString(),
      retiredInto: USER,
    });
    expect(items.find((m) => m.id === USER)).toMatchObject({
      retiredAt: null,
      retiredInto: null,
    });
  });

  it("shows a member's wallets and the bank accounts kept here", async () => {
    const id = String(200000005);
    await ctx.knex('member_wallet').insert([
      {
        user_id: id,
        kind: 'telegram',
        telegram_id: '777000111',
        ceypass_telegram: 'unlinked',
      },
      {
        user_id: id,
        kind: 'telegram',
        telegram_id: '777000222',
        closed_at: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
    await ctx.knex('user_bank_account').insert({
      user_id: id,
      bank_code: 7010,
      bank_name: 'Bank of Ceylon',
      account_number: '1234567890',
      account_name: 'MEMBER M05',
      status: 'VERIFIED',
      is_active: true,
    });
    const { body } = await http()
      .get(`/admin/members/${id}/details`)
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies)
      .expect(200);
    const wallets = (body.wallets as Record<string, unknown>[]).filter(
      (w) => w.kind === 'telegram',
    );
    expect(
      wallets.map((w) => [w.telegramId, w.ceypassTelegram, !!w.closedAt]),
    ).toEqual([
      ['777000111', 'unlinked', false],
      ['777000222', null, true],
    ]);
    expect(body.bankSource).toBe('stored');
    expect(body.bankAccounts).toEqual([
      expect.objectContaining({
        accountNumber: '••••7890',
        status: 'VERIFIED',
        isDefault: null,
        payout: true,
        fromCeyPass: false,
      }),
    ]);
    // The full number never leaves
    expect(JSON.stringify(body)).not.toContain('1234567890');
    // Audited against the member: who looked at whose bank accounts (the
    // entry is written after the answer, so wait for it)
    let audit: { action: string; succeeded: boolean } | undefined;
    for (let tries = 0; !audit && tries < 20; tries++) {
      audit = await ctx
        .knex('audit_log')
        .where({ entity_type: 'user', entity_id: id })
        .first<{ action: string; succeeded: boolean } | undefined>();
      if (!audit) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(audit).toMatchObject({ action: 'READ', succeeded: true });
  });

  it('answers 404 for a member that does not exist', async () => {
    await http()
      .get('/admin/members/999999999/details')
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies)
      .expect(404);
  });

  it('rejects invalid parameters', async () => {
    await list('?ceypass=gone').expect(400);
    await list('?subscription=yes').expect(400);
    await list('?pageSize=7').expect(400);
  });
});
