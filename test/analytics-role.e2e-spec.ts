import { ANALYTICS_READONLY_TABLES } from '../src/migrations/20261213000000_restrict_analytics_readonly';
import { createTestApp, TestContext } from './support/test-app';

// The analytics role reads an allow-list only (#90). e2e-env sets
// ANALYTICS_READONLY_PASSWORD, so the migrations create the role here.
describe('analytics_readonly grants (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());

  const readable = async (relation: string): Promise<boolean> => {
    const { rows } = await ctx.knex.raw<{ rows: { ok: boolean }[] }>(
      `SELECT has_table_privilege('analytics_readonly', ?, 'SELECT') AS ok`,
      [relation],
    );
    return rows[0].ok;
  };

  it('reads exactly the allow-list', async () => {
    const { rows } = await ctx.knex.raw<{ rows: { table_name: string }[] }>(`
      SELECT DISTINCT table_name FROM information_schema.role_table_grants
      WHERE grantee = 'analytics_readonly' ORDER BY table_name
    `);
    expect(rows.map((r) => r.table_name)).toEqual(
      [...ANALYTICS_READONLY_TABLES].sort(),
    );
  });

  it.each([
    'user',
    'user_session',
    'telegram_login_attempt',
    'user_passkey',
    'passkey_login_attempt',
    'user_bank_account',
    'audit_log',
    'log',
    'admin_user',
  ])('cannot read %s', async (table) => {
    expect(await readable(table)).toBe(false);
  });

  it('does not get new tables by default', async () => {
    await ctx.knex.raw('CREATE TABLE analytics_grant_probe (id int)');
    try {
      expect(await readable('analytics_grant_probe')).toBe(false);
    } finally {
      await ctx.knex.raw('DROP TABLE analytics_grant_probe');
    }
  });

  it('user_public has no KYC session id or rejection reason', async () => {
    const { rows } = await ctx.knex.raw<{ rows: { column_name: string }[] }>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_public'
    `);
    const columns = rows.map((r) => r.column_name);
    expect(columns).not.toContain('kyc_session_id');
    expect(columns).not.toContain('kyc_rejection_reason');
    expect(columns).toContain('kyc_status');
  });
});
