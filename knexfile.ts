import * as dotenv from 'dotenv';
import type { Knex } from 'knex';

dotenv.config();

type Env = Record<string, string | undefined>;

/** Plain connection fields, usable by knex and by a pg Client or Pool alike */
export type DbConnection = Omit<Knex.PgConnectionConfig, 'types'>;

/** A whole number from the environment; empty, invalid or negative = the default */
const intEnv = (env: Env, name: string, fallback: number): number => {
  const value = Number(env[name]);
  return env[name] && Number.isInteger(value) && value >= 0 ? value : fallback;
};

/** Defaults: 60 s per statement, 5 min idle inside a transaction (0 = off) */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 60_000;
export const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS = 5 * 60_000;
/** Per process; plus Better Auth's 5 and one for startup migrations (#89) */
export const DEFAULT_POOL_MAX = 15;

/**
 * TLS from DB_SSL: 'disable', 'require' (encrypted, certificate not
 * checked: Railway's proxy has no publicly trusted one) or 'verify'.
 * Unset: a DATABASE_URL decides by its own sslmode (none = no TLS, as
 * before); the PG_* form keeps its old default (production: 'require').
 * A DATABASE_URL's sslmode wins over DB_SSL (pg merges the URL last).
 */
export function dbSsl(
  env: Env,
): false | { rejectUnauthorized: boolean } | undefined {
  switch (env.DB_SSL) {
    case 'disable':
      return false;
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify':
      return { rejectUnauthorized: true };
    default:
      return undefined;
  }
}

/**
 * The one place a Postgres connection is described, for DATABASE_URL and
 * the PG_* variables alike. Before (#89), a DATABASE_URL was passed as a bare
 * string, so keepAlive, statement_timeout and ssl only applied to PG_*.
 *
 * - forApp: the running app's pools (Knex, Better Auth) get the statement
 *   and idle-in-transaction timeouts. Migrations, seeds and the knex CLI
 *   don't: a slow migration (an index on a big table) must not be cut off,
 *   or the app refuses to start.
 */
export function dbConnection(
  env: Env = process.env,
  { forApp = false }: { forApp?: boolean } = {},
): DbConnection {
  const timeouts = forApp
    ? {
        statement_timeout: intEnv(
          env,
          'DB_STATEMENT_TIMEOUT_MS',
          DEFAULT_STATEMENT_TIMEOUT_MS,
        ),
        idle_in_transaction_session_timeout: intEnv(
          env,
          'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
          DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
        ),
      }
    : { statement_timeout: 0, idle_in_transaction_session_timeout: 0 };
  const common = { keepAlive: true, ...timeouts };
  const ssl = dbSsl(env);

  // Local Postgres from docker-compose (port 3009), whatever .env says
  if (env.NODE_ENV === 'localhost') {
    return {
      host: '127.0.0.1',
      port: 3009,
      database: 'bitcoindeepa-dca',
      user: 'bitcoindeepa-dca',
      password: 'bitcoindeepa-dca',
      ssl: ssl ?? false,
      ...common,
    };
  }
  if (env.DATABASE_URL) {
    return {
      connectionString: env.DATABASE_URL,
      ...(ssl !== undefined ? { ssl } : {}),
      ...common,
    };
  }
  return {
    host: env.PG_HOST,
    port: Number(env.PG_PORT || 5432),
    database: env.PG_DB,
    user: env.PG_USER,
    password: env.PG_PW,
    ssl:
      ssl ??
      (env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false),
    ...common,
  };
}

/**
 * Knex pool for the running app. DB_POOL_MAX caps connections per process
 * (env validation refuses 0; here 0 is the default too, never a pool of 1).
 */
export function dbPool(env: Env = process.env): Knex.PoolConfig {
  const max = intEnv(env, 'DB_POOL_MAX', DEFAULT_POOL_MAX) || DEFAULT_POOL_MAX;
  return {
    min: Math.min(2, max),
    max,
    idleTimeoutMillis: 30_000,
    acquireTimeoutMillis: 30_000,
    createTimeoutMillis: 30_000,
    reapIntervalMillis: 1_000,
    createRetryIntervalMillis: 100,
  };
}

/**
 * Per-environment config for migrations, seeds and the knex CLI (no
 * timeouts). KnexService builds the app's own pool with dbConnection(forApp).
 * One shape for every environment; NODE_ENV only changes what
 * dbConnection/dbPool read.
 */
const envConfig = (nodeEnv: string): Knex.Config => ({
  client: 'pg',
  connection: dbConnection({ ...process.env, NODE_ENV: nodeEnv }),
  pool: dbPool(),
  migrations: {
    directory: './src/migrations',
    tableName: 'knex_migrations',
  },
  seeds: {
    directory: './src/seeds',
  },
});

const config: { [key: string]: Knex.Config } = {
  development: envConfig('development'),
  production: envConfig('production'),
  test: envConfig('test'),
  localhost: envConfig('localhost'),
};

export default config;
