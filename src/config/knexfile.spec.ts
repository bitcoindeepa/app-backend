import config, {
  dbConnection,
  dbPool,
  DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  DEFAULT_POOL_MAX,
  DEFAULT_STATEMENT_TIMEOUT_MS,
} from '../../knexfile';

const URL_ = 'postgresql://u:p@postgres.railway.internal:5432/railway';

describe('knexfile (#89)', () => {
  describe('dbConnection', () => {
    it('keeps keep-alive and the app timeouts with a DATABASE_URL', () => {
      expect(
        dbConnection(
          { NODE_ENV: 'production', DATABASE_URL: URL_ },
          { forApp: true },
        ),
      ).toEqual({
        connectionString: URL_,
        keepAlive: true,
        statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
        idle_in_transaction_session_timeout:
          DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      });
    });

    it('gives migrations and the CLI no timeouts', () => {
      expect(
        dbConnection({ NODE_ENV: 'production', DATABASE_URL: URL_ }),
      ).toMatchObject({
        statement_timeout: 0,
        idle_in_transaction_session_timeout: 0,
        keepAlive: true,
      });
    });

    it('reads the timeouts from the environment (empty = default, 0 = off)', () => {
      const conn = (extra: Record<string, string>) =>
        dbConnection({ DATABASE_URL: URL_, ...extra }, { forApp: true });
      expect(
        conn({
          DB_STATEMENT_TIMEOUT_MS: '15000',
          DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '0',
        }),
      ).toMatchObject({
        statement_timeout: 15000,
        idle_in_transaction_session_timeout: 0,
      });
      expect(conn({ DB_STATEMENT_TIMEOUT_MS: '' })).toMatchObject({
        statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
      });
    });

    it('leaves TLS to the URL unless DB_SSL says otherwise', () => {
      expect(
        dbConnection({ NODE_ENV: 'production', DATABASE_URL: URL_ }),
      ).not.toHaveProperty('ssl');
      expect(
        dbConnection({ DATABASE_URL: URL_, DB_SSL: 'require' }).ssl,
      ).toEqual({ rejectUnauthorized: false });
      expect(
        dbConnection({ DATABASE_URL: URL_, DB_SSL: 'verify' }).ssl,
      ).toEqual({ rejectUnauthorized: true });
      expect(dbConnection({ DATABASE_URL: URL_, DB_SSL: 'disable' }).ssl).toBe(
        false,
      );
    });

    it('builds the same settings from the PG_* variables', () => {
      const pg = {
        PG_HOST: 'db',
        PG_PORT: '6543',
        PG_DB: 'd',
        PG_USER: 'u',
        PG_PW: 'p',
      };
      expect(
        dbConnection({ NODE_ENV: 'production', ...pg }, { forApp: true }),
      ).toMatchObject({
        host: 'db',
        port: 6543,
        database: 'd',
        ssl: { rejectUnauthorized: false },
        keepAlive: true,
        statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
      });
      expect(dbConnection({ NODE_ENV: 'development', ...pg }).ssl).toBe(false);
      expect(
        dbConnection({ NODE_ENV: 'production', DB_SSL: 'disable', ...pg }).ssl,
      ).toBe(false);
    });
  });

  describe('dbPool', () => {
    it(`defaults to ${DEFAULT_POOL_MAX} per process and reads DB_POOL_MAX`, () => {
      expect(dbPool({})).toMatchObject({ min: 2, max: DEFAULT_POOL_MAX });
      expect(dbPool({ DB_POOL_MAX: '5' })).toMatchObject({ min: 2, max: 5 });
      expect(dbPool({ DB_POOL_MAX: '1' })).toMatchObject({ min: 1, max: 1 });
      expect(dbPool({ DB_POOL_MAX: 'lots' }).max).toBe(DEFAULT_POOL_MAX);
      expect(dbPool({ DB_POOL_MAX: '0' }).max).toBe(DEFAULT_POOL_MAX);
    });
  });

  it('has one shape for every environment, test included', () => {
    expect(Object.keys(config).sort()).toEqual([
      'development',
      'localhost',
      'production',
      'test',
    ]);
    for (const env of Object.values(config)) {
      expect(env.migrations?.directory).toBe('./src/migrations');
    }
  });
});
