/**
 * The DB MCP server's tools: read-only Postgres introspection and queries
 * (ported from CeyPay-BE's ceypay-db-readonly.util.ts).
 *
 * Every tool call runs for one McpDbAccess: the SQL is checked with the
 * parser-based guard (mcp-sql-guard.util.ts), then executed in a READ ONLY
 * transaction that is always rolled back, on a pool that connects as the MCP
 * Postgres login (mcp-grant.util.ts) - so the database enforces the same
 * access independently of the guard.
 */
import type { Pool, PoolClient } from 'pg';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { BRAND_ICON_SIZE } from '../brand/brand-icon';
import {
  assertSqlAllowed,
  isSensitiveColumn,
  McpDbAccess,
} from './mcp-sql-guard.util';

export interface DescribedTable {
  table: string;
  columns: Array<Record<string, unknown>>;
  primaryKey: string[];
  foreignKeys: Array<Record<string, unknown>>;
  indexes: Array<Record<string, unknown>>;
  /** CHECK constraints — knex `enu()` columns land here, so this is where status values live. */
  checkConstraints: Array<Record<string, unknown>>;
  /** Native Postgres enum types used by this table's columns, name → labels. */
  enums: Record<string, string[]>;
}

/** Last-resort output scrub: masks any result field (also nested JSON keys) named like a secret. */
export function redactSensitiveFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return (value as unknown[]).map((v) =>
      redactSensitiveFields(v),
    ) as unknown as T;
  }
  if (
    value &&
    typeof value === 'object' &&
    !(value instanceof Date) &&
    !Buffer.isBuffer(value)
  ) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] =
        isSensitiveColumn(k) && v !== null
          ? '[REDACTED]'
          : redactSensitiveFields(v);
    }
    return out as T;
  }
  return value;
}

/** Runs `fn` on a dedicated client inside a READ ONLY transaction that is always rolled back. */
async function withReadOnlyTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** Rows as they come back from pg (numeric/bigint stay strings). */
interface RawQueryResult {
  rows: Array<Record<string, unknown>>;
  fields?: Array<{ name: string }>;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;\s*$/, '');
}

/** Only the `public` schema is exposed: access is defined per public table. */
function assertPublicSchema(schema: string | undefined): void {
  if (schema && schema.toLowerCase() !== 'public') {
    throw new Error(
      `Only the "public" schema is available via MCP (got "${schema}")`,
    );
  }
}

function assertTableAllowed(access: McpDbAccess, table: string): string {
  const name = table.toLowerCase();
  if (access.tables.has(name)) return name;
  if (access.knownTables.has(name)) {
    throw new Error(
      `Access denied: table "${table}" holds credentials and is not readable via MCP`,
    );
  }
  throw new Error(`Table not found: public.${table}`);
}

export async function runReadOnlyQuery(
  pool: Pool,
  access: McpDbAccess,
  sql: string,
  params: unknown[] = [],
  maxRows: number,
) {
  await assertSqlAllowed(sql, access);
  // Push the cap into Postgres so a broad SELECT never streams the whole
  // table into Node memory. Newlines guard against a trailing `--` comment.
  const capped = `select * from (\n${stripTrailingSemicolon(sql)}\n) as _mcp_q limit ${maxRows + 1}`;
  const started = Date.now();
  const result = await withReadOnlyTx<RawQueryResult>(pool, (client) =>
    client.query(capped, params as never[]),
  );
  const truncated = result.rows.length > maxRows;
  return {
    rowCount: truncated ? maxRows : result.rows.length,
    fields: result.fields?.map((f) => f.name) ?? [],
    rows: redactSensitiveFields(
      truncated ? result.rows.slice(0, maxRows) : result.rows,
    ),
    truncated,
    maxRows,
    durationMs: Date.now() - started,
  };
}

/** EXPLAIN a read-only query. `analyze` executes it (still inside a read-only, rolled-back tx). */
export async function explainQuery(
  pool: Pool,
  access: McpDbAccess,
  sql: string,
  params: unknown[] = [],
  analyze = false,
): Promise<string> {
  await assertSqlAllowed(sql, access);
  const opts = analyze ? 'ANALYZE, BUFFERS, FORMAT TEXT' : 'FORMAT TEXT';
  const result = await withReadOnlyTx<RawQueryResult>(pool, (client) =>
    client.query(
      `EXPLAIN (${opts})\n${stripTrailingSemicolon(sql)}`,
      params as never[],
    ),
  );
  return result.rows.map((r) => r['QUERY PLAN']).join('\n');
}

/** The caller's tables with planner row estimates and on-disk size, for sizing queries before running them. */
export async function listTablesWithStats(pool: Pool, access: McpDbAccess) {
  const result = await withReadOnlyTx<RawQueryResult>(pool, (client) =>
    client.query(
      `select c.relname as table_name,
              greatest(c.reltuples, 0)::bigint as estimated_rows,
              pg_size_pretty(pg_total_relation_size(c.oid)) as total_size
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p')
          and c.relname = any($1::text[])
        order by c.relname`,
      [[...access.tables]] as never[],
    ),
  );
  return result.rows;
}

/**
 * Column list comes from information_schema, which only shows columns the active
 * role may read — so credential columns are absent for restricted roles. Keys and
 * constraints are read from pg_catalog: information_schema.table_constraints hides
 * them from roles that hold nothing but SELECT, which is every MCP role.
 */
async function describeTableOn(
  client: PoolClient,
  table: string,
): Promise<DescribedTable> {
  const q = (text: string, values: unknown[]) =>
    client.query(text, values as never[]) as unknown as Promise<RawQueryResult>;

  const columns = await q(
    `select column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length
       from information_schema.columns
      where table_schema = 'public' and table_name = $1
      order by ordinal_position`,
    [table],
  );
  if (columns.rows.length === 0) {
    throw new Error(`Table not found: public.${table}`);
  }

  const primaryKey = await q(
    `select a.attname as column_name
       from pg_constraint con
       join pg_class t on t.oid = con.conrelid
       join pg_namespace n on n.oid = t.relnamespace
       join unnest(con.conkey) with ordinality as k(attnum, ord) on true
       join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
      where n.nspname = 'public' and t.relname = $1 and con.contype = 'p'
      order by k.ord`,
    [table],
  );

  const foreignKeys = await q(
    `select a.attname as column_name,
            ft.relname as foreign_table_name,
            fa.attname as foreign_column_name
       from pg_constraint con
       join pg_class t on t.oid = con.conrelid
       join pg_namespace n on n.oid = t.relnamespace
       join pg_class ft on ft.oid = con.confrelid
       join unnest(con.conkey, con.confkey) with ordinality as k(attnum, fattnum, ord) on true
       join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
       join pg_attribute fa on fa.attrelid = ft.oid and fa.attnum = k.fattnum
      where n.nspname = 'public' and t.relname = $1 and con.contype = 'f'
      order by con.conname, k.ord`,
    [table],
  );

  const indexes = await q(
    `select indexname, indexdef
       from pg_indexes
      where schemaname = 'public' and tablename = $1`,
    [table],
  );

  const checkConstraints = await q(
    `select con.conname as name, pg_get_constraintdef(con.oid) as definition
       from pg_constraint con
       join pg_class t on t.oid = con.conrelid
       join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public' and t.relname = $1 and con.contype = 'c'`,
    [table],
  );

  const enumTypes = columns.rows
    .filter((c) => c.data_type === 'USER-DEFINED')
    .map((c) => c.udt_name as string);
  const enums: Record<string, string[]> = {};
  if (enumTypes.length > 0) {
    const enumRows = await q(
      `select t.typname, array_agg(e.enumlabel order by e.enumsortorder) as labels
         from pg_type t
         join pg_enum e on e.enumtypid = t.oid
        where t.typname = any($1::text[])
        group by t.typname`,
      [enumTypes],
    );
    for (const r of enumRows.rows)
      enums[r.typname as string] = r.labels as string[];
  }

  return {
    table: `public.${table}`,
    columns: columns.rows,
    primaryKey: primaryKey.rows.map((r) => r.column_name as string),
    foreignKeys: foreignKeys.rows,
    indexes: indexes.rows,
    checkConstraints: checkConstraints.rows,
    enums,
  };
}

export async function describeTable(
  pool: Pool,
  access: McpDbAccess,
  table: string,
): Promise<DescribedTable> {
  const name = assertTableAllowed(access, table);
  return withReadOnlyTx(pool, (client) => describeTableOn(client, name));
}

export async function getSchema(
  pool: Pool,
  access: McpDbAccess,
  tableFilter?: string[],
) {
  const tables =
    tableFilter && tableFilter.length > 0
      ? tableFilter
      : [...access.tables].sort();
  const results: Array<DescribedTable | { table: string; error: string }> = [];
  await withReadOnlyTx(pool, async (client) => {
    for (const table of tables) {
      try {
        // A failed statement aborts the transaction, so each table gets a savepoint.
        await client.query('SAVEPOINT mcp_describe');
        results.push(
          await describeTableOn(client, assertTableAllowed(access, table)),
        );
        await client.query('RELEASE SAVEPOINT mcp_describe');
      } catch (err) {
        await client
          .query('ROLLBACK TO SAVEPOINT mcp_describe')
          .catch(() => undefined);
        results.push({
          table: `public.${table}`,
          error: (err as Error).message,
        });
      }
    }
  });
  return { schema: 'public', tableCount: results.length, tables: results };
}

/** One finished tool call, for the audit trail (McpDbService writes these to audit_log). */
export interface McpToolCallRecord {
  tool: string;
  sql: string | null;
  /** Values passed for $1, $2, ... (query / explain only). */
  params: unknown[] | null;
  /**
   * The tool's other arguments - e.g. { table } for describe_table, { tables } for
   * get_schema, { analyze } for explain - so the audit trail shows what was looked at.
   * Null when there were none.
   */
  args: Record<string, unknown> | null;
  rowCount: number | null;
  durationMs: number;
  error: string | null;
}

export interface McpServerOptions {
  /** Connects as the MCP Postgres login. */
  pool: Pool;
  maxRows: number;
  envLabel: string;
  /** What may be read. Resolved once per server instance (one per HTTP request). */
  access: McpDbAccess;
  /** Called after every tool call, successful or not. Must not throw. */
  onToolCall?: (record: McpToolCallRecord) => void;
  /** https URL of the app icon, shown by MCP clients (serverInfo.icons). */
  iconUrl?: string;
}

/** Builds an MCP Server wired to the five read-only tools, ready to `connect()` to any transport. */
export function createDbMcpServer({
  pool,
  maxRows,
  envLabel,
  access,
  onToolCall,
  iconUrl,
}: McpServerOptions): Server {
  const server = new Server(
    {
      name: 'bitcoindeepa-db-mcp',
      title: 'Bitcoin Deepa',
      version: '1.0.0',
      websiteUrl: 'https://bitcoindeepa.com',
      ...(iconUrl && {
        icons: [
          { src: iconUrl, mimeType: 'image/png', sizes: [BRAND_ICON_SIZE] },
        ],
      }),
    },
    {
      capabilities: { tools: {} },
      instructions:
        `Read-only access to the BitcoinDeepa Postgres database (env: ${envLabel}). list_tables shows the readable tables. ` +
        'Members are `"user"` (id = Telegram id; quote it, user is a reserved word); payments `"transaction"` (also reserved; ' +
        'kind RECURRING/ONE_TIME, user_id, satoshis_purchased, settled), subscriptions `subscription`, sales `sell_order`, ' +
        "payout banks `user_bank_account`, checkouts `buy_order`, rates `exchange_rate_log`; admin_* tables are the admin dashboard's. " +
        'Money columns are decimal LKR, sats are whole numbers. ' +
        "Before querying a table, call describe_table: its checkConstraints/enums list the valid status/type values — don't guess them. " +
        'Credential columns (*_hash, *_secret, *_token, token, password...) are not queryable, and only the public schema is exposed ' +
        '(no pg_catalog / information_schema queries — use describe_table / get_schema). ' +
        'Use list_tables (row estimates + size) and explain before scanning large tables; prefer aggregates (count/sum/group by) over pulling raw rows. ' +
        `numeric/bigint values come back as strings to preserve precision; results are capped at ${maxRows} rows (check \`truncated\`).`,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: 'list_tables',
        description: `List the tables you can read in the BitcoinDeepa database (env: ${envLabel}) with estimated row counts and total size.`,
        inputSchema: {
          type: 'object',
          properties: {
            schema: {
              type: 'string',
              description: 'Postgres schema name',
              default: 'public',
            },
          },
        },
      },
      {
        name: 'describe_table',
        description:
          'Get live column definitions, primary key, foreign keys, indexes, CHECK constraints and enum values (valid statuses/types) for one table.',
        inputSchema: {
          type: 'object',
          properties: {
            table: { type: 'string', description: 'Table name' },
            schema: {
              type: 'string',
              description: 'Postgres schema name',
              default: 'public',
            },
          },
          required: ['table'],
        },
      },
      {
        name: 'get_schema',
        description:
          'Get the latest database schema (columns/keys/indexes) of every table you can read, or a filtered subset by table name. Always reflects live DB state, not migration history.',
        inputSchema: {
          type: 'object',
          properties: {
            schema: {
              type: 'string',
              description: 'Postgres schema name',
              default: 'public',
            },
            tables: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Optional: limit to these table names. Omit for every table.',
            },
          },
        },
      },
      {
        name: 'query',
        description:
          `Run a read-only SQL query (SELECT/WITH only) against the BitcoinDeepa database (env: ${envLabel}). ` +
          `Rejects anything else (no INSERT/UPDATE/DELETE/DDL). Results are capped at ${maxRows} rows.`,
        inputSchema: {
          type: 'object',
          properties: {
            sql: {
              type: 'string',
              description: 'A single SELECT or WITH statement',
            },
            params: {
              type: 'array',
              items: {},
              description:
                'Optional positional parameters for $1, $2, ... placeholders',
            },
          },
          required: ['sql'],
        },
      },
      {
        name: 'explain',
        description:
          'Show the Postgres query plan for a read-only SELECT/WITH query. Set analyze=true to actually execute it ' +
          '(inside a rolled-back read-only transaction) and get real timings/buffers.',
        inputSchema: {
          type: 'object',
          properties: {
            sql: {
              type: 'string',
              description: 'A single SELECT or WITH statement',
            },
            params: {
              type: 'array',
              items: {},
              description:
                'Optional positional parameters for $1, $2, ... placeholders',
            },
            analyze: { type: 'boolean', default: false },
          },
          required: ['sql'],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const a = args ?? {};
    const started = Date.now();
    const sql = typeof a.sql === 'string' ? a.sql : null;
    const params =
      sql !== null && Array.isArray(a.params) ? (a.params as unknown[]) : null;
    const otherArgs = Object.fromEntries(
      Object.entries(a).filter(([key]) => key !== 'sql' && key !== 'params'),
    );
    const toolArgs = Object.keys(otherArgs).length > 0 ? otherArgs : null;
    const record = (rowCount: number | null, error: string | null) => {
      try {
        onToolCall?.({
          tool: name,
          sql,
          params,
          args: toolArgs,
          rowCount,
          durationMs: Date.now() - started,
          error,
        });
      } catch {
        // auditing must never break a tool call
      }
    };

    try {
      let payload: unknown;
      let rowCount: number | null = null;
      switch (name) {
        case 'list_tables': {
          assertPublicSchema(a.schema as string | undefined);
          const rows = await listTablesWithStats(pool, access);
          rowCount = rows.length;
          payload = rows;
          break;
        }
        case 'explain': {
          if (!sql) throw new Error('`sql` is required');
          const plan = await explainQuery(
            pool,
            access,
            sql,
            (a.params as unknown[]) || [],
            a.analyze === true,
          );
          record(null, null);
          return { content: [{ type: 'text', text: plan }] };
        }
        case 'describe_table':
          if (!a.table) throw new Error('`table` is required');
          assertPublicSchema(a.schema as string | undefined);
          payload = await describeTable(pool, access, a.table as string);
          break;
        case 'get_schema':
          assertPublicSchema(a.schema as string | undefined);
          payload = await getSchema(
            pool,
            access,
            a.tables as string[] | undefined,
          );
          break;
        case 'query': {
          if (!sql) throw new Error('`sql` is required');
          const result = await runReadOnlyQuery(
            pool,
            access,
            sql,
            (a.params as unknown[]) || [],
            maxRows,
          );
          rowCount = result.rowCount;
          payload = result;
          break;
        }
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
      record(rowCount, null);
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    } catch (err) {
      const message = (err as Error).message;
      record(null, message);
      return {
        isError: true,
        content: [{ type: 'text', text: `Error: ${message}` }],
      };
    }
  });

  return server;
}
