import { Client } from 'pg';
import { createTestApp, TestContext } from './support/test-app';
import { dbConnection } from '../knexfile';

// #89: with DATABASE_URL set (as in production and here), the connection
// settings used to be skipped. Ask Postgres what each connection really got.
describe('database connection settings (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx?.close());

  const show = async (setting: string): Promise<string> => {
    const result: { rows: Record<string, string>[] } = await ctx.knex.raw(
      `SHOW ${setting}`,
    );
    return result.rows[0][setting];
  };

  it("applies the timeouts to the app's own pool", async () => {
    expect(process.env.DATABASE_URL).toBeTruthy();
    expect(await show('statement_timeout')).toBe('1min');
    expect(await show('idle_in_transaction_session_timeout')).toBe('5min');
  });

  it('gives a migration connection no timeouts', async () => {
    const client = new Client(dbConnection(process.env));
    await client.connect();
    try {
      const { rows } = await client.query<{ statement_timeout: string }>(
        'SHOW statement_timeout',
      );
      expect(rows[0].statement_timeout).toBe('0');
    } finally {
      await client.end();
    }
  });
});
