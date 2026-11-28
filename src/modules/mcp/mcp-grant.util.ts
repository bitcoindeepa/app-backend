/**
 * The Postgres login the DB MCP endpoint connects as, and its grants.
 *
 * One LOGIN role (`bitcoindeepa_mcp`) holding SELECT on every table except
 * EXTRA_SENSITIVE_TABLES - and, for tables with credential columns, only on
 * the other columns. It is read-only by default, a member of no other role,
 * and nothing is a member of it, so even a statement that got past the SQL
 * guard (mcp-sql-guard.util.ts) could neither write nor read a credential.
 * (CeyPay-BE has one such login per admin role; BitcoinDeepa has a single
 * admin role, so one is enough.)
 *
 * Its password is derived from MCP_PG_PW with HMAC, so there is one secret to
 * configure and rotate; the app sets the password itself on every boot.
 *
 * Pure SQL generation; McpDbService runs it on boot, which is also how tables
 * and columns added by a migration are picked up.
 */
import { createHmac } from 'crypto';
import {
  EXTRA_SENSITIVE_TABLES,
  isSensitiveColumn,
} from './mcp-sql-guard.util';

export const MCP_PG_ROLE = 'bitcoindeepa_mcp';

/** Connections the role may hold across all app replicas (each pools up to 3). */
const ROLE_CONNECTION_LIMIT = 12;

/**
 * The login's password: HMAC-SHA256(MCP_PG_PW, role name), hex. Hex only, so
 * it is safe to inline as a SQL string literal.
 */
export function mcpPgPassword(secret: string, pgRole = MCP_PG_ROLE): string {
  if (!secret) {
    throw new Error('MCP_PG_PW is not set');
  }
  return createHmac('sha256', secret)
    .update(`bitcoindeepa-mcp-role:${pgRole}`)
    .digest('hex');
}

export const quoteIdent = (s: string): string => `"${s.replace(/"/g, '""')}"`;

/** Tables nobody can read, and per-table columns hidden from MCP. */
export function classifyColumns(
  columnsByTable: ReadonlyMap<string, readonly string[]>,
): {
  readable: Map<string, { visible: string[]; hidden: string[] }>;
  blocked: string[];
} {
  const extra = new Set(EXTRA_SENSITIVE_TABLES);
  const readable = new Map<string, { visible: string[]; hidden: string[] }>();
  const blocked: string[] = [];
  for (const [table, columns] of columnsByTable) {
    const hidden = columns.filter(isSensitiveColumn);
    const visible = columns.filter((c) => !isSensitiveColumn(c));
    if (extra.has(table) || visible.length === 0) {
      blocked.push(table);
      continue;
    }
    readable.set(table, { visible, hidden });
  }
  return { readable, blocked };
}

export interface McpGrantPlanInput {
  /** Database the role may connect to (current_database()). */
  database: string;
  /** MCP_PG_PW - the secret the password is derived from. */
  passwordSecret: string;
  /** Live `public` base tables -> their columns. */
  columnsByTable: ReadonlyMap<string, readonly string[]>;
  /** Whether the role exists already. */
  roleExists: boolean;
  /** Existing memberships where either side is the MCP role; all are removed. */
  existingMemberships?: ReadonlyArray<{ role: string; member: string }>;
}

/**
 * Statements that bring the role in line with the schema, to run in one
 * transaction. It starts from zero (REVOKE ALL, which also drops column
 * grants), so a column that became sensitive is really revoked.
 *
 * The result contains the password: never log it.
 */
export function buildMcpGrantStatements(input: McpGrantPlanInput): string[] {
  const role = quoteIdent(MCP_PG_ROLE);
  const database = quoteIdent(input.database);
  const password = mcpPgPassword(input.passwordSecret);
  const { readable } = classifyColumns(input.columnsByTable);
  const statements: string[] = [];

  for (const { role: granted, member } of input.existingMemberships ?? []) {
    if (granted !== MCP_PG_ROLE && member !== MCP_PG_ROLE) continue;
    statements.push(`REVOKE ${quoteIdent(granted)} FROM ${quoteIdent(member)}`);
  }

  statements.push(
    `${input.roleExists ? 'ALTER' : 'CREATE'} ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB ` +
      `NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${ROLE_CONNECTION_LIMIT} PASSWORD '${password}'`,
  );
  statements.push(`ALTER ROLE ${role} SET default_transaction_read_only = on`);
  statements.push(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
  statements.push(`GRANT USAGE ON SCHEMA public TO ${role}`);
  statements.push(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);

  for (const table of [...readable.keys()].sort()) {
    const cols = readable.get(table)!;
    const target = `public.${quoteIdent(table)}`;
    statements.push(
      cols.hidden.length === 0
        ? `GRANT SELECT ON ${target} TO ${role}`
        : `GRANT SELECT (${cols.visible.map(quoteIdent).join(', ')}) ON ${target} TO ${role}`,
    );
  }

  return statements;
}
