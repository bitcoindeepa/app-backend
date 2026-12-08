import {
  iconUrlFor,
  auditArgs,
  mcpAuditEntry,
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

  const call = {
    tool: 'query',
    sql: 'select 1',
    params: [1, 'x'],
    args: { table: 'user', junk: 'dropped' },
    rowCount: 1,
    durationMs: 5,
    error: null,
  };

  it('keeps who, what and the outcome, never results', () => {
    expect(
      mcpAuditEntry(
        principal,
        { ipAddress: '1.2.3.4', userAgent: 'Claude' },
        call,
      ),
    ).toEqual({
      action: 'READ',
      entityType: 'mcp_request',
      source: 'MCP',
      adminUserId: 'a1',
      actorEmail: 'a@x.io',
      succeeded: true,
      snapshot: {
        tool: 'query',
        client_id: 'c1',
        sql: 'select 1',
        params: '[1,"x"]',
        arguments: { table: 'user' },
        row_count: 1,
        duration_ms: 5,
      },
      ipAddress: '1.2.3.4',
      userAgent: 'Claude',
    });
  });

  it('records a refused call as not succeeded, with the error', () => {
    const entry = mcpAuditEntry(
      principal,
      {},
      {
        ...call,
        rowCount: null,
        error: 'Column "token" holds credentials',
      },
    );
    expect(entry.succeeded).toBe(false);
    expect(entry.snapshot).toMatchObject({
      error: 'Column "token" holds credentials',
    });
    expect(entry.snapshot).not.toHaveProperty('row_count');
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

  it('follows DB_SSL when the URL has no sslmode', () => {
    const url = 'postgresql://app:pw@db.internal:6543/bd';
    expect(
      mcpPoolConnection({ DATABASE_URL: url, DB_SSL: 'verify' }, true).ssl,
    ).toEqual({ rejectUnauthorized: true });
    expect(
      mcpPoolConnection({ PG_HOST: 'h', DB_SSL: 'disable' }, true).ssl,
    ).toBe(false);
    expect(
      mcpPoolConnection(
        { DATABASE_URL: `${url}?sslmode=disable`, DB_SSL: 'verify' },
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

describe('iconUrlFor', () => {
  it.each([
    [
      'https://api.bitcoindeepa.com/mcp',
      'https://api.bitcoindeepa.com/icon.png',
    ],
    [
      'https://dev-api.bitcoindeepa.com/mcp',
      'https://dev-api.bitcoindeepa.com/icon.png',
    ],
    ['http://localhost:3000/mcp', undefined],
    ['not a url', undefined],
    [undefined, undefined],
  ])('%s -> %s', (resource, icon) => {
    expect(iconUrlFor(resource)).toBe(icon);
  });
});
