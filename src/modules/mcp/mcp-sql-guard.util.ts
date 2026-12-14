/**
 * Parser-based guard for SQL run through the DB MCP endpoint (ported from
 * CeyPay-BE's mcp-sql-guard.util.ts).
 *
 * The statement is parsed with Postgres' own grammar (libpg-query) and the
 * checks run on the syntax tree, so quoting, comments, casing or whitespace
 * can't hide a table or function name the way they can from a regex filter.
 *
 * This is the application half of the access control. The database half is
 * the MCP Postgres login (mcp-grant.util.ts), which only holds SELECT, never
 * on credential columns or blocked tables, and is read-only.
 */
import { parse } from 'libpg-query';

/** What one MCP caller may read. Built per request by McpDbService. */
export interface McpDbAccess {
  /** Lower-case `public` table names the caller may read. */
  tables: ReadonlySet<string>;
  /** Every `public` base table, to tell "blocked" from "no such table" and catch shadowing CTEs. */
  knownTables: ReadonlySet<string>;
}

/**
 * Column names that hold credentials or credential-equivalents: admin
 * session tokens and passwords, OAuth client secrets, access/refresh tokens
 * and the refresh token's replayable token response, JWT signing keys, user
 * session token hashes, login state hashes, PKCE verifiers and WebAuthn
 * challenges - and any future `*_secret` / `*_token` / `*_hash` column.
 */
const SENSITIVE_COLUMN_RE =
  /(^|_)(token|secret|password|passcode|private_key|challenge|code_verifier)$|_hash$|^rotation_replay_response$/i;

/**
 * Tables nobody can read through MCP, whatever their columns are called.
 * admin_verification holds pending OAuth authorization codes and Better
 * Auth's verification values; admin_jwks the token signing keys;
 * push_subscription each device's Web Push endpoint and keys (anyone holding
 * them can push to that device).
 */
export const EXTRA_SENSITIVE_TABLES: readonly string[] = [
  'admin_verification',
  'admin_jwks',
  'push_subscription',
];

export function isSensitiveColumn(name: string): boolean {
  return SENSITIVE_COLUMN_RE.test(name);
}

/**
 * Functions that run SQL built from strings, read server files or large
 * objects, change session settings, or advance sequences. Matched against the
 * parsed function name, schema-qualified or not.
 */
const DENIED_FUNCTION_RE =
  /^(query_to_xml\w*|query_to_json\w*|cursor_to_xml\w*|table_to_xml\w*|schema_to_xml\w*|database_to_xml\w*|dblink\w*|ts_stat|ts_rewrite|lo_\w+|loread|lowrite|set_config|current_setting|nextval|setval|currval|lastval)$/;
/** `pg_*` functions are denied by default (file access, backend control, catalog dumps) except these. */
const ALLOWED_PG_FUNCTIONS = new Set([
  'pg_typeof',
  'pg_size_pretty',
  'pg_column_size',
]);
const ALLOWED_FUNCTION_SCHEMAS = new Set(['pg_catalog', 'public']);

/** Statement kinds that write, even when nested in a CTE of a SELECT. */
const WRITE_NODES = new Set([
  'InsertStmt',
  'UpdateStmt',
  'DeleteStmt',
  'MergeStmt',
]);

export interface SqlAnalysis {
  relations: Array<{ schema: string | null; name: string }>;
  functions: Array<{ schema: string | null; name: string }>;
  columns: string[];
  cteNames: string[];
}

type AstNode = Record<string, unknown>;

function stringValues(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list as AstNode[]) {
    const s = (item?.String as { sval?: string } | undefined)?.sval;
    if (typeof s === 'string') out.push(s);
  }
  return out;
}

function walk(node: unknown, analysis: SqlAnalysis): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, analysis);
    return;
  }
  if (!node || typeof node !== 'object') return;

  for (const [key, value] of Object.entries(node as AstNode)) {
    if (WRITE_NODES.has(key)) {
      throw new Error(
        'Only read-only SELECT statements are allowed (data-modifying CTE found)',
      );
    }
    if (key === 'intoClause') {
      throw new Error('SELECT ... INTO is not allowed');
    }
    if (key === 'lockingClause') {
      throw new Error('Row locking (FOR UPDATE / FOR SHARE) is not allowed');
    }

    if (key === 'RangeVar' && value && typeof value === 'object') {
      const rv = value as {
        schemaname?: string;
        relname?: string;
        catalogname?: string;
      };
      if (rv.catalogname) {
        throw new Error('Database-qualified table names are not allowed');
      }
      analysis.relations.push({
        schema: rv.schemaname ?? null,
        name: rv.relname ?? '',
      });
    } else if (key === 'FuncCall' && value && typeof value === 'object') {
      const parts = stringValues((value as AstNode).funcname);
      const name = parts[parts.length - 1] ?? '';
      analysis.functions.push({
        schema: parts.length > 1 ? parts[parts.length - 2] : null,
        name,
      });
    } else if (key === 'ColumnRef' && value && typeof value === 'object') {
      const parts = stringValues((value as AstNode).fields);
      if (parts.length > 0) analysis.columns.push(parts[parts.length - 1]);
    } else if (
      key === 'CommonTableExpr' &&
      value &&
      typeof value === 'object'
    ) {
      const name = (value as { ctename?: string }).ctename;
      if (name) analysis.cteNames.push(name);
    }

    walk(value, analysis);
  }
}

/**
 * Parses `sql` and returns what it touches. Throws unless it is exactly one
 * SELECT (including WITH ... SELECT, VALUES and TABLE) with no writes, no
 * SELECT INTO and no row locks.
 */
export async function analyseReadOnlySql(sql: string): Promise<SqlAnalysis> {
  if (!sql || !sql.trim()) {
    throw new Error('Empty query');
  }

  let parsed: { stmts?: Array<{ stmt?: AstNode }> };
  try {
    parsed = (await parse(sql)) as { stmts?: Array<{ stmt?: AstNode }> };
  } catch (err) {
    throw new Error(`SQL syntax error: ${(err as Error).message}`);
  }

  const stmts = parsed.stmts ?? [];
  if (stmts.length !== 1) {
    throw new Error('Only a single SQL statement is allowed');
  }
  const stmt = stmts[0].stmt ?? {};
  if (!('SelectStmt' in stmt)) {
    throw new Error('Only SELECT / WITH (read-only) statements are allowed');
  }

  const analysis: SqlAnalysis = {
    relations: [],
    functions: [],
    columns: [],
    cteNames: [],
  };
  walk(stmt, analysis);
  return analysis;
}

/**
 * Full check for one statement against one caller's access. Throws with a
 * message that is safe to show the caller.
 */
export async function assertSqlAllowed(
  sql: string,
  access: McpDbAccess,
): Promise<SqlAnalysis> {
  const analysis = await analyseReadOnlySql(sql);

  // A CTE named like a real relation would make references to that name look
  // like CTE references (which are skipped below) while the reference inside
  // the CTE's own body still resolves to the real relation.
  const cteNames = new Set<string>();
  for (const raw of analysis.cteNames) {
    const name = raw.toLowerCase();
    if (access.knownTables.has(name) || name.startsWith('pg_')) {
      throw new Error(
        `CTE name "${raw}" clashes with a table name - pick another name`,
      );
    }
    cteNames.add(name);
  }

  for (const fn of analysis.functions) {
    const name = fn.name.toLowerCase();
    if (fn.schema && !ALLOWED_FUNCTION_SCHEMAS.has(fn.schema.toLowerCase())) {
      throw new Error(`Functions from schema "${fn.schema}" are not allowed`);
    }
    if (
      DENIED_FUNCTION_RE.test(name) ||
      (name.startsWith('pg_') && !ALLOWED_PG_FUNCTIONS.has(name))
    ) {
      throw new Error(`Function "${fn.name}" is not allowed via MCP`);
    }
  }

  for (const column of analysis.columns) {
    if (isSensitiveColumn(column)) {
      throw new Error(
        `Column "${column}" holds credentials and cannot be queried via MCP`,
      );
    }
  }

  for (const rel of analysis.relations) {
    const name = rel.name.toLowerCase();
    if (rel.schema === null && cteNames.has(name)) {
      continue;
    }
    if (rel.schema !== null && rel.schema.toLowerCase() !== 'public') {
      throw new Error(
        `Only tables in the public schema can be queried (got "${rel.schema}.${rel.name}"). ` +
          'Use list_tables / describe_table / get_schema for schema details.',
      );
    }
    if (access.tables.has(name)) {
      continue;
    }
    if (access.knownTables.has(name)) {
      throw new Error(
        `Access denied: table "${rel.name}" holds credentials and is not readable via MCP`,
      );
    }
    throw new Error(
      `Unknown table "${rel.name}" - only tables in the public schema can be queried (see list_tables)`,
    );
  }

  return analysis;
}
