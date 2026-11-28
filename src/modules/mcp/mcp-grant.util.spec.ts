import {
  buildMcpGrantStatements,
  classifyColumns,
  MCP_PG_ROLE,
  mcpPgPassword,
} from './mcp-grant.util';

const columns = new Map<string, string[]>([
  ['sell_order', ['id', 'status']],
  ['admin_session', ['id', 'token', 'user_id']],
  ['admin_verification', ['id', 'identifier', 'value']],
  ['only_secrets', ['token']],
]);

describe('MCP grant plan', () => {
  it('blocks credential-only and listed tables and hides credential columns', () => {
    const { readable, blocked } = classifyColumns(columns);
    expect([...readable.keys()].sort()).toEqual([
      'admin_session',
      'sell_order',
    ]);
    expect(blocked.sort()).toEqual(['admin_verification', 'only_secrets']);
    expect(readable.get('admin_session')).toEqual({
      visible: ['id', 'user_id'],
      hidden: ['token'],
    });
  });

  it('derives a stable, SQL-safe password from the secret', () => {
    const pw = mcpPgPassword('s3cret');
    expect(pw).toMatch(/^[0-9a-f]{64}$/);
    expect(mcpPgPassword('s3cret')).toBe(pw);
    expect(mcpPgPassword('other')).not.toBe(pw);
    expect(() => mcpPgPassword('')).toThrow();
  });

  it('builds a read-only login with SELECT on readable columns only', () => {
    const sql = buildMcpGrantStatements({
      database: 'bd',
      passwordSecret: 's3cret',
      columnsByTable: columns,
      roleExists: false,
      existingMemberships: [
        { role: MCP_PG_ROLE, member: 'someone' },
        { role: 'postgres', member: MCP_PG_ROLE },
        { role: 'unrelated', member: 'other' },
      ],
    });
    expect(sql).toEqual([
      `REVOKE "${MCP_PG_ROLE}" FROM "someone"`,
      `REVOKE "postgres" FROM "${MCP_PG_ROLE}"`,
      expect.stringMatching(
        new RegExp(
          `^CREATE ROLE "${MCP_PG_ROLE}" LOGIN NOINHERIT NOSUPERUSER .* PASSWORD '[0-9a-f]{64}'$`,
        ),
      ),
      `ALTER ROLE "${MCP_PG_ROLE}" SET default_transaction_read_only = on`,
      `GRANT CONNECT ON DATABASE "bd" TO "${MCP_PG_ROLE}"`,
      `GRANT USAGE ON SCHEMA public TO "${MCP_PG_ROLE}"`,
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${MCP_PG_ROLE}"`,
      `GRANT SELECT ("id", "user_id") ON public."admin_session" TO "${MCP_PG_ROLE}"`,
      `GRANT SELECT ON public."sell_order" TO "${MCP_PG_ROLE}"`,
    ]);
  });

  it('updates an existing role in place', () => {
    const sql = buildMcpGrantStatements({
      database: 'bd',
      passwordSecret: 's3cret',
      columnsByTable: columns,
      roleExists: true,
    });
    expect(sql[0]).toMatch(/^ALTER ROLE "bitcoindeepa_mcp" LOGIN/);
  });
});
