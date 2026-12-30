import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool, type PoolConfig } from 'pg';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { dbSsl } from '../../../knexfile';
import { KnexService } from '../knex/knex.service';
import { errorMessage } from '../../common/error-message';
import { AuditEntity, type AuditEntry } from '../audit/audit.constants';
import { AuditService } from '../audit/audit.service';
import {
  buildMcpGrantStatements,
  classifyColumns,
  MCP_PG_ROLE,
  mcpPgPassword,
} from './mcp-grant.util';
import type { McpDbAccess } from './mcp-sql-guard.util';
import { createDbMcpServer, McpToolCallRecord } from './mcp-db-tools.util';
import { BRAND_ICON_PATH } from '../brand/brand-icon';
import type { McpPrincipal } from './mcp-auth.guard';

/** Longest SQL text kept per audited call. */
const MAX_LOGGED_SQL_CHARS = 10000;
/** Longest bind-parameter JSON kept per audited call. */
const MAX_LOGGED_PARAMS_CHARS = 2000;
/** Most table names kept from one get_schema call, and longest name kept. */
const MAX_LOGGED_TABLES = 100;
const MAX_LOGGED_NAME_CHARS = 128;

const SCHEMA_CACHE_TTL_MS = 60 * 1000;
const GRANT_SYNC_LOCK = 'bitcoindeepa_mcp_grant_sync';

export interface McpClientInfo {
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Owns the Postgres pool for the MCP endpoint - deliberately separate from
 * KnexService's pool, which every write path in the app shares. It connects
 * AS the MCP login (`bitcoindeepa_mcp`, see mcp-grant.util.ts), which only
 * holds SELECT on non-credential columns, so the database enforces what MCP
 * may read even if a statement gets past the SQL guard.
 *
 * The login's password is derived from MCP_PG_PW; this service creates the
 * role and re-syncs its grants on every boot (behind an advisory lock, since
 * replicas boot together), which picks up tables and columns added by a
 * migration. Every tool call is written to the audit trail (audit_log, source
 * MCP) under the admin who made it.
 */
@Injectable()
export class McpDbService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(McpDbService.name);
  private pool: Pool | null = null;
  /** Null when MCP_PG_PW is missing - the endpoint then refuses every request. */
  private readonly passwordSecret: string | null;
  private readonly maxRows: number;
  private readonly envLabel: string;
  /** The app icon on this API's host (MCP_RESOURCE_URL's origin). */
  private readonly iconUrl: string | undefined;
  private schemaCache: { at: number; value: Map<string, string[]> } | null =
    null;
  /** Set once the grants are in place; queries before that would only fail. */
  private grantsReady = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly knexService: KnexService,
    private readonly auditService: AuditService,
  ) {
    this.maxRows = Number(
      this.configService.get<string>('MCP_DB_MAX_ROWS') || 500,
    );
    this.envLabel = this.configService.get<string>('NODE_ENV') || 'production';
    this.iconUrl = iconUrlFor(
      this.configService.get<string>('MCP_RESOURCE_URL'),
    );
    // There is no fallback to the app's own DB user: the SQL guard is defence
    // in depth, the login's grants are the control.
    this.passwordSecret = this.configService.get<string>('MCP_PG_PW') || null;
    if (!this.passwordSecret) {
      this.logger.error(
        'MCP_DB_ENABLED is true but MCP_PG_PW is not set - the MCP endpoint is disabled.',
      );
    }
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.syncGrants();
    } catch (error) {
      // Fail closed: without its grants the MCP login can't read anything
      this.logger.error(
        `MCP grant sync failed on boot - MCP queries will be refused until the next boot: ${errorMessage(error)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  /** Live `public` base tables -> column names (cached for a minute). */
  async columnsByTable(fresh = false): Promise<Map<string, string[]>> {
    if (
      !fresh &&
      this.schemaCache &&
      Date.now() - this.schemaCache.at < SCHEMA_CACHE_TTL_MS
    ) {
      return this.schemaCache.value;
    }
    const result = await this.knexService.knex.raw<{
      rows: Array<{ table_name: string; column_name: string }>;
    }>(
      `select c.table_name, c.column_name
         from information_schema.columns c
         join information_schema.tables t
           on t.table_schema = c.table_schema and t.table_name = c.table_name
        where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
        order by c.table_name, c.ordinal_position`,
    );
    const value = new Map<string, string[]>();
    for (const row of result.rows) {
      if (!value.has(row.table_name)) value.set(row.table_name, []);
      value.get(row.table_name)!.push(row.column_name);
    }
    this.schemaCache = { at: Date.now(), value };
    return value;
  }

  /** What MCP may read right now: every table except the blocked ones. */
  async resolveAccess(): Promise<McpDbAccess> {
    const columns = await this.columnsByTable();
    const { readable } = classifyColumns(columns);
    return {
      tables: new Set(readable.keys()),
      knownTables: new Set(columns.keys()),
    };
  }

  /**
   * Creates / updates the MCP login and rebuilds its grants from the live
   * schema, in one transaction.
   * @returns number of statements applied, or null when MCP_PG_PW isn't set
   */
  async syncGrants(): Promise<number | null> {
    const passwordSecret = this.passwordSecret;
    if (!passwordSecret) return null;
    const columnsByTable = await this.columnsByTable(true);

    const applied = await this.knexService.knex.transaction(async (trx) => {
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [
        GRANT_SYNC_LOCK,
      ]);
      const existing = await trx.raw<{ rows: unknown[] }>(
        'select 1 from pg_roles where rolname = ?',
        [MCP_PG_ROLE],
      );
      const memberships = await trx.raw<{
        rows: Array<{ role: string; member: string }>;
      }>(
        `select r.rolname as role, m.rolname as member
           from pg_auth_members am
           join pg_roles r on r.oid = am.roleid
           join pg_roles m on m.oid = am.member
          where r.rolname = ? or m.rolname = ?`,
        [MCP_PG_ROLE, MCP_PG_ROLE],
      );
      const database = await trx.raw<{ rows: Array<{ name: string }> }>(
        'select current_database() as name',
      );

      const statements = buildMcpGrantStatements({
        database: database.rows[0].name,
        passwordSecret,
        columnsByTable,
        roleExists: existing.rows.length > 0,
        existingMemberships: memberships.rows,
      });
      for (const statement of statements) {
        try {
          await trx.raw(statement);
        } catch (error) {
          // Never let the statement text (it can hold the password) reach the logs
          throw new Error(
            `${statement.split(' ').slice(0, 3).join(' ')} ... failed: ${(error as { code?: string }).code ?? 'error'}`,
          );
        }
      }
      return statements.length;
    });

    this.grantsReady = true;
    this.logger.log(`MCP grants synced (${applied} statements)`);
    return applied;
  }

  /** One MCP server for one request, on behalf of `principal`. */
  async createServer(
    principal: McpPrincipal,
    client: McpClientInfo = {},
  ): Promise<Server> {
    if (!this.passwordSecret) {
      throw new ServiceUnavailableException(
        'MCP endpoint is disabled: MCP_PG_PW not configured',
      );
    }
    if (!this.grantsReady) {
      throw new ServiceUnavailableException(
        'MCP endpoint is not ready: its database grants are not in place',
      );
    }
    return createDbMcpServer({
      pool: this.getPool(),
      maxRows: this.maxRows,
      envLabel: this.envLabel,
      access: await this.resolveAccess(),
      onToolCall: (record) => this.recordToolCall(principal, client, record),
      iconUrl: this.iconUrl,
    });
  }

  /** The pool that connects as the MCP login. Created on first use. */
  private getPool(): Pool {
    if (this.pool) return this.pool;
    this.pool = new Pool({
      ...mcpPoolConnection(
        process.env,
        this.configService.get<string>('NODE_ENV') === 'production',
      ),
      user: MCP_PG_ROLE,
      password: mcpPgPassword(this.passwordSecret!),
      application_name: `bitcoindeepa-mcp:${this.envLabel}`,
      statement_timeout: Number(
        this.configService.get<string>('MCP_DB_STATEMENT_TIMEOUT_MS') || 15000,
      ),
      // Belt and braces: every session read-only, whatever the role's default
      options: '-c default_transaction_read_only=on',
      max: 3,
      idleTimeoutMillis: 30000,
    });
    this.pool.on('error', (err) => {
      this.logger.error(`Idle MCP DB client error: ${err.message}`);
    });
    return this.pool;
  }

  /**
   * Audit trail: who ran what, including refused calls. Query results are
   * never stored. Fire-and-forget - a failed insert never fails the tool call.
   */
  private recordToolCall(
    principal: McpPrincipal,
    client: McpClientInfo,
    record: McpToolCallRecord,
  ): void {
    this.auditService.log(mcpAuditEntry(principal, client, record));
  }
}

/**
 * Host, port, database and TLS of the app's own database (DATABASE_URL, or
 * the PG_* variables like knexfile.ts), without its user and password.
 * TLS: a DATABASE_URL's sslmode, else DB_SSL (knexfile's dbSsl), else
 * 'require' in production.
 */
export function mcpPoolConnection(
  env: Record<string, string | undefined>,
  production: boolean,
): PoolConfig {
  const ssl =
    dbSsl(env) ?? (production ? { rejectUnauthorized: false } : false);
  if (env.DATABASE_URL) {
    const url = new URL(env.DATABASE_URL);
    const sslmode = url.searchParams.get('sslmode');
    return {
      host: decodeURIComponent(url.hostname),
      port: Number(url.port || 5432),
      database: decodeURIComponent(url.pathname.replace(/^\//, '')),
      ssl:
        sslmode === 'disable'
          ? false
          : sslmode
            ? { rejectUnauthorized: false }
            : ssl,
    };
  }
  return {
    host: env.PG_HOST,
    port: Number(env.PG_PORT || 5432),
    database: env.PG_DB,
    ssl,
  };
}

/**
 * The audit entry for one call: action READ, entity mcp_request, source MCP.
 * Refused or failed calls are entries too (succeeded false, with the error).
 */
export function mcpAuditEntry(
  principal: McpPrincipal,
  client: McpClientInfo,
  record: McpToolCallRecord,
): AuditEntry {
  const args = auditArgs(record.args);
  const params = serialiseParams(record.params);
  return {
    action: 'READ',
    entityType: AuditEntity.MCP_REQUEST,
    source: 'MCP',
    adminUserId: principal.adminUserId,
    actorEmail: principal.email,
    succeeded: !record.error,
    snapshot: {
      tool: record.tool.slice(0, 50),
      client_id: principal.clientId,
      ...(record.sql ? { sql: record.sql.slice(0, MAX_LOGGED_SQL_CHARS) } : {}),
      ...(params ? { params } : {}),
      ...(args ? { arguments: args } : {}),
      ...(record.rowCount !== null ? { row_count: record.rowCount } : {}),
      ...(record.error ? { error: record.error.slice(0, 2000) } : {}),
      duration_ms: record.durationMs,
    },
    ipAddress: client.ipAddress ?? null,
    userAgent: client.userAgent ?? null,
  };
}

/**
 * The non-SQL tool arguments worth keeping: which table(s) were described,
 * the schema asked for, and whether EXPLAIN executed the query. Anything else
 * a client sends is dropped, and every value is capped.
 */
export function auditArgs(
  args: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!args) return null;
  const name = (value: unknown) =>
    typeof value === 'string' ? value.slice(0, MAX_LOGGED_NAME_CHARS) : null;
  const kept: Record<string, unknown> = {};

  const table = name(args.table);
  if (table) kept.table = table;
  if (Array.isArray(args.tables)) {
    const tables = args.tables
      .map(name)
      .filter((t): t is string => !!t)
      .slice(0, MAX_LOGGED_TABLES);
    if (tables.length > 0) kept.tables = tables;
    if (args.tables.length > MAX_LOGGED_TABLES) kept.tables_truncated = true;
  }
  const schema = name(args.schema);
  if (schema) kept.schema = schema;
  if (typeof args.analyze === 'boolean') kept.analyze = args.analyze;

  return Object.keys(kept).length > 0 ? kept : null;
}

/** JSON of the bind values, cut to MAX_LOGGED_PARAMS_CHARS; null when the call had none. */
export function serialiseParams(params: unknown[] | null): string | null {
  if (!params || params.length === 0) return null;
  let json: string;
  try {
    json = JSON.stringify(params);
  } catch {
    json = '[unserialisable]';
  }
  return json.length > MAX_LOGGED_PARAMS_CHARS
    ? `${json.slice(0, MAX_LOGGED_PARAMS_CHARS)}...[truncated]`
    : json;
}

/** `https://api.example.com/mcp` -> `https://api.example.com/icon.png`; none for a bad or non-https URL. */
export function iconUrlFor(
  resourceUrl: string | undefined,
): string | undefined {
  if (!resourceUrl) return undefined;
  try {
    const url = new URL(resourceUrl);
    if (url.protocol !== 'https:') return undefined;
    return new URL(BRAND_ICON_PATH, url.origin).toString();
  } catch {
    return undefined;
  }
}
