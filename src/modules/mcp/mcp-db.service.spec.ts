import {
  auditArgs,
  mcpAuditRow,
  mcpPoolConnection,
  serialiseParams,
} from './mcp-db.service';

describe('MCP audit row', () => {
  const principal = {
    adminUserId: 'a1',
    email: 'a@x.io',
    name: 'A',
    clientId: 'c1',
  };

  it('keeps who, what and the outcome, never results', () => {
    expect(
      mcpAuditRow(
        principal,
        { ipAddress: '1.2.3.4', userAgent: 'Claude' },
        {
          tool: 'query',
          sql: 'select 1',
          params: [1, 'x'],
          args: { table: 'user', junk: 'dropped' },
          rowCount: 1,
          durationMs: 5,
          error: null,
        },
      ),
    ).toEqual({
      admin_user_id: 'a1',
      admin_email: 'a@x.io',
      client_id: 'c1',
      tool: 'query',
      sql: 'select 1',
      params: '[1,"x"]',
      arguments: '{"table":"user"}',
      row_count: 1,
      error: null,
      duration_ms: 5,
      ip_address: '1.2.3.4',
      user_agent: 'Claude',
    });
  });

  it('caps tool arguments and bind values', () => {
    const tables = Array.from({ length: 150 }, (_, i) => `t${i}`);
    expect(auditArgs({ tables, analyze: true })).toEqual({
      tables: tables.slice(0, 100),
      tables_truncated: true,
      analyze: true,
    });
    expect(auditArgs({})).toBeNull();
    expect(serialiseParams([])).toBeNull();
    expect(serialiseParams(['x'.repeat(3000)])).toMatch(/\.\.\.\[truncated\]$/);
  });
});

describe('mcpPoolConnection', () => {
  it("takes the app database's host and name from DATABASE_URL, not its user", () => {
    expect(
      mcpPoolConnection(
        { DATABASE_URL: 'postgresql://app:pw@db.internal:6543/bd' },
        true,
      ),
    ).toEqual({
      host: 'db.internal',
      port: 6543,
      database: 'bd',
      ssl: { rejectUnauthorized: false },
    });
    expect(
      mcpPoolConnection(
        { DATABASE_URL: 'postgresql://app:pw@localhost/bd?sslmode=disable' },
        true,
      ).ssl,
    ).toBe(false);
  });

  it('falls back to PG_* like knexfile.ts', () => {
    expect(
      mcpPoolConnection({ PG_HOST: 'h', PG_PORT: '5433', PG_DB: 'd' }, false),
    ).toEqual({
      host: 'h',
      port: 5433,
      database: 'd',
      ssl: false,
    });
  });
});
