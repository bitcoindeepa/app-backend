import {
  assertSqlAllowed,
  isSensitiveColumn,
  McpDbAccess,
} from './mcp-sql-guard.util';

const KNOWN = [
  'user',
  'transaction',
  'sell_order',
  'admin_session',
  'admin_verification',
];
const access: McpDbAccess = {
  // admin_verification is blocked: known but not readable
  tables: new Set(KNOWN.filter((t) => t !== 'admin_verification')),
  knownTables: new Set(KNOWN),
};

describe('MCP SQL guard', () => {
  it.each([
    'select * from sell_order',
    'SELECT u.id, t.status FROM public."user" u JOIN "transaction" t ON t.user_id = u.id;',
    'select count(*) from sell_order where status = $1',
    'with done as (select * from sell_order where status = $1) select count(*) from done',
    "select date_trunc('day', created_at) d, count(*) from sell_order group by 1 order by 1",
    "select 'drop table sell_order; select token from admin_session' as note from sell_order",
    'select 1 -- delete from sell_order',
    'table sell_order',
    'values (1), (2)',
    'select pg_size_pretty(pg_column_size(id)) from sell_order',
  ])('allows %s', async (sql) => {
    await expect(assertSqlAllowed(sql, access)).resolves.toBeDefined();
  });

  it.each([
    ['plain', 'select * from admin_verification'],
    ['schema-qualified', 'select * from public.admin_verification'],
    ['quoted', 'select * from "admin_verification"'],
    ['in a subquery', 'select (select count(*) from admin_verification)'],
    [
      'in a CTE',
      'with v as (select * from admin_verification) select * from v',
    ],
    ['TABLE shorthand', 'table admin_verification'],
  ])('denies a blocked table (%s)', async (_label, sql) => {
    await expect(assertSqlAllowed(sql, access)).rejects.toThrow(
      /Access denied/,
    );
  });

  it('denies a CTE that shadows a real table name', async () => {
    await expect(
      assertSqlAllowed(
        'with sell_order as (select 1) select * from sell_order',
        access,
      ),
    ).rejects.toThrow(/clashes/);
    await expect(
      assertSqlAllowed(
        'with pg_class as (select 1) select * from pg_class',
        access,
      ),
    ).rejects.toThrow(/clashes/);
  });

  it.each([
    'select * from pg_catalog.pg_class',
    'select * from pg_authid',
    'select * from information_schema.columns',
    'select * from no_such_table',
  ])('denies catalog / unknown relations: %s', async (sql) => {
    await expect(assertSqlAllowed(sql, access)).rejects.toThrow();
  });

  it.each([
    "select set_config('role', 'postgres', true)",
    `select "set_config"('role', 'postgres', true)`,
    "select pg_catalog.set_config('role', 'x', false) from sell_order",
    "select query_to_xml('select * from admin_session', true, true, '')",
    "select pg_read_file('/etc/passwd')",
    'select pg_sleep(100)',
    "select current_setting('server_version')",
    'select lo_get(1)',
    "select dblink('x', 'select 1')",
    "select nextval('some_seq')",
    'select other_schema.fn(1)',
  ])('denies dangerous function %s', async (sql) => {
    await expect(assertSqlAllowed(sql, access)).rejects.toThrow(/not allowed/);
  });

  it.each([
    'select token from admin_session',
    'select s."token" from admin_session s',
    'select token_hash from sell_order',
    'select webauthn_challenge from sell_order',
    'select code_verifier from sell_order',
    'select rotation_replay_response from sell_order',
    'select client_secret from sell_order',
    'select password from sell_order',
  ])('denies credential column %s', async (sql) => {
    await expect(assertSqlAllowed(sql, access)).rejects.toThrow(/credentials/);
  });

  it.each([
    'insert into sell_order (id) values (1)',
    "update sell_order set status = 'x'",
    'delete from sell_order',
    'with d as (delete from sell_order returning *) select * from d',
    'select * into scratch from sell_order',
    'select * from sell_order for update',
    'select 1; select 2',
    'drop table sell_order',
    'set role postgres',
    'explain select 1',
    'copy sell_order to stdout',
    '',
    'selec nonsense',
  ])('denies non-read-only or malformed input: %s', async (sql) => {
    await expect(assertSqlAllowed(sql, access)).rejects.toThrow();
  });

  it('treats only credential-like names as sensitive', () => {
    for (const name of [
      'token',
      'access_token',
      'id_token',
      'state_hash',
      'private_key',
      'challenge',
      'password',
    ]) {
      expect(isSensitiveColumn(name)).toBe(true);
    }
    for (const name of [
      'id',
      'tokens_used',
      'public_key',
      'payhere_order_id',
      'hash_rate',
      'kyc_status',
    ]) {
      expect(isSensitiveColumn(name)).toBe(false);
    }
  });
});
