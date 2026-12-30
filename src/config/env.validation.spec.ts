import { generateKeyPairSync } from 'crypto';
import { validateEnv } from './env.validation';

const pem = (type: 'ed25519' | 'x25519') =>
  generateKeyPairSync(type as 'ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
const ED25519_PEM = pem('ed25519');

const base = { JWT_SECRET: 'secret' };
const prodSecrets = {
  TELEGRAM_BOT_TOKEN: 't',
  PAYHERE_MERCHANT_ID: 'm',
  PAYHERE_MERCHANT_SECRET: 's',
  PAYHERE_APP_ID: 'a',
  PAYHERE_APP_SECRET: 'as',
  DIDIT_WEBHOOK_SECRET: 'd',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  BASE_URL: 'https://api.example.com',
  ADMIN_APP_URL: 'https://admin.example.com',
  CEYPAY_API_URL: 'https://api.ceypay.io',
  CEYPAY_API_KEY_ID: 'ak_live_x',
  CEYPAY_API_SECRET: 'sk_live_x',
  CEYPAY_WEBHOOK_PUBLIC_KEY: 'pk',
  R2_ACCOUNT_ID: 'r2',
  R2_ACCESS_KEY_ID: 'r2k',
  R2_SECRET_ACCESS_KEY: 'r2s',
  R2_BUCKET: 'statements',
  BITCOINDEEPA_API_URL: 'https://bitcoindeepa.com',
  BITCOINDEEPA_WALLET_ID: 'wallet',
  BITCOINDEEPA_PRIVATE_KEY_PEM: ED25519_PEM,
  BITCOINDEEPA_CALLBACK_SECRET: 'callback-secret-0123456789',
  APP_URL: 'https://app.example.com',
  TELEGRAM_OIDC_CLIENT_ID: '8219648988',
  TRUST_PROXY: '1',
  DATABASE_URL: 'postgresql://u:p@db.internal:5432/bitcoindeepa',
  REDIS_URL: 'redis://default:pw@redis.railway.internal:6379',
  LOG_GROUP_ID: '-1001234567890',
  ADMIN_API_KEY: 'k'.repeat(32),
  PAYHERE_RETURN_URL: 'https://app.example.com/dashboard',
  PAYHERE_CANCEL_URL: 'https://app.example.com/plans',
  DIDIT_API_KEY: 'didit-key',
  DIDIT_WORKFLOW_ID: 'workflow-1',
};

describe('validateEnv', () => {
  it('accepts a minimal development config', () => {
    expect(() =>
      validateEnv({ ...base, NODE_ENV: 'development' }),
    ).not.toThrow();
  });

  it('treats an empty WEBAUTHN_RP_ID as unset and checks a set one', () => {
    for (const rpId of [undefined, '', 'bitcoindeepa.com', 'app.example.com']) {
      expect(() =>
        validateEnv({
          ...base,
          NODE_ENV: 'production',
          ...prodSecrets,
          WEBAUTHN_RP_ID: rpId,
        }),
      ).not.toThrow();
    }
    for (const rpId of [
      'https://bitcoindeepa.com',
      'bitcoindeepa.com/app',
      'a b',
    ]) {
      expect(() =>
        validateEnv({
          ...base,
          NODE_ENV: 'production',
          ...prodSecrets,
          WEBAUTHN_RP_ID: rpId,
        }),
      ).toThrow(/WEBAUTHN_RP_ID/);
    }
  });

  it('requires JWT_SECRET', () => {
    expect(() => validateEnv({})).toThrow(/JWT_SECRET/);
  });

  it('requires provider secrets in production', () => {
    expect(() => validateEnv({ ...base, NODE_ENV: 'production' })).toThrow(
      /DIDIT_WEBHOOK_SECRET/,
    );
    expect(() =>
      validateEnv({ ...base, NODE_ENV: 'production', ...prodSecrets }),
    ).not.toThrow();
    // settlement can't confirm payments with PayHere without the OAuth app
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        ...prodSecrets,
        PAYHERE_APP_SECRET: '',
      }),
    ).toThrow(/PAYHERE_APP_SECRET/);
  });

  it('requires the CeyPay API in production even with selling off (it prices buys)', () => {
    const prod = { ...base, NODE_ENV: 'production', ...prodSecrets };
    expect(() => validateEnv({ ...prod, CEYPAY_API_SECRET: '' })).toThrow(
      /CEYPAY_API_SECRET/,
    );
  });

  it('requires the CeyPay webhook key and R2 in production only once selling is enabled', () => {
    const prod = { ...base, NODE_ENV: 'production', ...prodSecrets };
    const on = { ...prod, SELL_ENABLED: 'true' };
    expect(() => validateEnv({ ...on, CEYPAY_WEBHOOK_PUBLIC_KEY: '' })).toThrow(
      /CEYPAY_WEBHOOK_PUBLIC_KEY/,
    );
    expect(() => validateEnv({ ...on, R2_BUCKET: '' })).toThrow(/R2_BUCKET/);
    // switched off: deploys without the sell-only configuration
    expect(() =>
      validateEnv({ ...prod, CEYPAY_WEBHOOK_PUBLIC_KEY: '', R2_BUCKET: '' }),
    ).not.toThrow();
  });

  it('requires the bot callback secret in production, not only when set', () => {
    const prod = { ...base, NODE_ENV: 'production', ...prodSecrets };
    const { BITCOINDEEPA_CALLBACK_SECRET: _unset, ...missing } = prod;
    expect(() => validateEnv(missing)).toThrow(/BITCOINDEEPA_CALLBACK_SECRET/);
    // Outside production it stays optional
    const { BITCOINDEEPA_CALLBACK_SECRET: _alsoUnset, ...dev } = {
      ...base,
      ...prodSecrets,
    };
    expect(() => validateEnv(dev)).not.toThrow();
  });

  it('requires the BitcoinDeepa bot settings in production (no HMAC fallback)', () => {
    const prod = { ...base, NODE_ENV: 'production', ...prodSecrets };
    expect(() => validateEnv(prod)).not.toThrow();
    for (const name of [
      'BITCOINDEEPA_API_URL',
      'BITCOINDEEPA_WALLET_ID',
      'BITCOINDEEPA_PRIVATE_KEY_PEM',
      // Without it every deposit callback is refused (#234)
      'BITCOINDEEPA_CALLBACK_SECRET',
    ]) {
      expect(() => validateEnv({ ...prod, [name]: '' })).toThrow(
        new RegExp(name),
      );
    }
  });

  it('requires the app URL and TRUST_PROXY in production', () => {
    for (const name of ['APP_URL', 'TRUST_PROXY']) {
      expect(() =>
        validateEnv({
          ...base,
          NODE_ENV: 'production',
          ...prodSecrets,
          [name]: '',
        }),
      ).toThrow(new RegExp(name));
    }
    expect(() =>
      validateEnv({ ...base, TELEGRAM_OIDC_CLIENT_ID: 'not-a-bot-id' }),
    ).toThrow(/TELEGRAM_OIDC_CLIENT_ID/);
    // The web Telegram login is gone: production no longer needs its client
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        ...prodSecrets,
        TELEGRAM_OIDC_CLIENT_ID: '',
      }),
    ).not.toThrow();
  });

  it('allows a cross-site (SameSite=None) user-app cookie outside production only', () => {
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'development',
        APP_COOKIE_SAME_SITE: 'none',
      }),
    ).not.toThrow();
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        ...prodSecrets,
        APP_COOKIE_SAME_SITE: 'none',
      }),
    ).toThrow(/APP_COOKIE_SAME_SITE/);
  });

  it("can't switch auth off in production", () => {
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        ...prodSecrets,
        ENABLE_AUTH: 'false',
      }),
    ).toThrow(/ENABLE_AUTH/);
    expect(() =>
      validateEnv({ ...base, NODE_ENV: 'development', ENABLE_AUTH: 'false' }),
    ).not.toThrow();
  });

  it('P2P_ENABLED is true or false', () => {
    const dev = { ...base, NODE_ENV: 'development' };
    expect(() => validateEnv({ ...dev, P2P_ENABLED: 'true' })).not.toThrow();
    expect(() => validateEnv({ ...dev, P2P_ENABLED: 'yes' })).toThrow(
      /P2P_ENABLED/,
    );
  });

  it('rejects a bot key that is not an Ed25519 PEM, in any environment', () => {
    const dev = { ...base, NODE_ENV: 'development' };
    expect(() =>
      validateEnv({ ...dev, BITCOINDEEPA_PRIVATE_KEY_PEM: 'nope' }),
    ).toThrow(/Ed25519/);
    expect(() =>
      validateEnv({ ...dev, BITCOINDEEPA_PRIVATE_KEY_PEM: pem('x25519') }),
    ).toThrow(/Ed25519/);
    // one line with literal \n, as some secret stores keep it
    expect(() =>
      validateEnv({
        ...dev,
        BITCOINDEEPA_PRIVATE_KEY_PEM: ED25519_PEM.replace(/\n/g, '\\n'),
      }),
    ).not.toThrow();
    expect(() => validateEnv(dev)).not.toThrow(); // optional outside production
  });

  it('a leftover BITCOINDEEPA_COLLECT_MOCK does not stop the app (it does nothing now)', () => {
    expect(() =>
      validateEnv({ ...base, BITCOINDEEPA_COLLECT_MOCK: 'true' }),
    ).not.toThrow();
  });

  it('requires a strong admin auth secret in production', () => {
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        ...prodSecrets,
        BETTER_AUTH_SECRET: 'too-short',
      }),
    ).toThrow(/BETTER_AUTH_SECRET/);
  });

  it('requires BASE_URL in production; BETTER_AUTH_URL is optional', () => {
    const prod = { ...base, NODE_ENV: 'production', ...prodSecrets };
    expect(() => validateEnv({ ...prod, BASE_URL: '' })).toThrow(/BASE_URL/);
    expect(() =>
      validateEnv({ ...prod, BETTER_AUTH_URL: 'not a url' }),
    ).toThrow(/BETTER_AUTH_URL/);
  });

  it('allows a SameSite=None admin cookie outside production only', () => {
    expect(() =>
      validateEnv({ ...base, ADMIN_COOKIE_SAME_SITE: 'none' }),
    ).not.toThrow();
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        ...prodSecrets,
        ADMIN_COOKIE_SAME_SITE: 'none',
      }),
    ).toThrow(/ADMIN_COOKIE_SAME_SITE/);
    expect(() =>
      validateEnv({ ...base, ADMIN_COOKIE_SAME_SITE: 'strict' }),
    ).toThrow(/ADMIN_COOKIE_SAME_SITE/);
  });

  it('converts numeric strings and rejects out-of-range values', () => {
    expect(validateEnv({ ...base, PORT: '3000' }).PORT).toBe(3000);
    expect(() =>
      validateEnv({ ...base, PAYHERE_FEE_BASIS_POINTS: '20000' }),
    ).toThrow(/PAYHERE_FEE_BASIS_POINTS/);
  });

  it('caps how old a fallback exchange rate may be', () => {
    const name = 'EXCHANGE_RATE_FALLBACK_MAX_AGE_SECONDS';
    expect(validateEnv({ ...base, [name]: '300' })[name]).toBe(300);
    expect(() => validateEnv({ ...base, [name]: '900' })).not.toThrow();
    expect(() => validateEnv({ ...base, [name]: '0' })).not.toThrow(); // off
    // a typo for 300 must not price payments at an 8-hour-old rate
    expect(() => validateEnv({ ...base, [name]: '30000' })).toThrow(
      /EXCHANGE_RATE_FALLBACK_MAX_AGE_SECONDS/,
    );
    expect(() => validateEnv({ ...base, [name]: '-1' })).toThrow(
      /EXCHANGE_RATE_FALLBACK_MAX_AGE_SECONDS/,
    );
  });

  it("accepts the knexfile's localhost environment", () => {
    expect(() => validateEnv({ ...base, NODE_ENV: 'localhost' })).not.toThrow();
  });

  it('rejects unknown enum values', () => {
    expect(() => validateEnv({ ...base, PAYHERE_ENV: 'prod' })).toThrow(
      /PAYHERE_ENV/,
    );
    expect(() => validateEnv({ ...base, ENABLE_AUTH: 'yes' })).toThrow(
      /ENABLE_AUTH/,
    );
  });

  describe('MCP', () => {
    const mcp = {
      MCP_DB_ENABLED: 'true',
      MCP_RESOURCE_URL: 'https://api.example.com/mcp',
      MCP_PG_PW: 'p'.repeat(32),
    };

    it('accepts a complete MCP config', () => {
      expect(() => validateEnv({ ...base, ...mcp })).not.toThrow();
    });

    it('needs nothing while MCP is off', () => {
      expect(() =>
        validateEnv({ ...base, MCP_DB_ENABLED: 'false' }),
      ).not.toThrow();
    });

    it.each([
      ['no resource URL', { MCP_RESOURCE_URL: undefined }, /MCP_RESOURCE_URL/],
      [
        'another path',
        { MCP_RESOURCE_URL: 'https://api.example.com/v1' },
        /MCP_RESOURCE_URL/,
      ],
      ['a short secret', { MCP_PG_PW: 'short' }, /MCP_PG_PW/],
      ['no secret', { MCP_PG_PW: undefined }, /MCP_PG_PW/],
    ])('refuses %s', (_label, overrides, message) => {
      expect(() => validateEnv({ ...base, ...mcp, ...overrides })).toThrow(
        message,
      );
    });
  });

  describe('variables the app cannot work without (#88)', () => {
    const prod = { ...base, NODE_ENV: 'production', ...prodSecrets };

    it.each([
      'PAYHERE_RETURN_URL',
      'PAYHERE_CANCEL_URL',
      'ADMIN_API_KEY',
      'LOG_GROUP_ID',
      'DIDIT_API_KEY',
      'DIDIT_WORKFLOW_ID',
    ])('requires %s in production (empty counts as missing)', (name) => {
      expect(() => validateEnv({ ...prod, [name]: undefined })).toThrow(
        new RegExp(name),
      );
      expect(() => validateEnv({ ...prod, [name]: '' })).toThrow(
        new RegExp(name),
      );
    });

    it('needs a database and Redis in production, by URL or by host', () => {
      expect(() => validateEnv({ ...prod, DATABASE_URL: undefined })).toThrow(
        /DATABASE_URL/,
      );
      expect(() =>
        validateEnv({ ...prod, DATABASE_URL: '', PG_HOST: 'db.internal' }),
      ).not.toThrow();
      expect(() => validateEnv({ ...prod, REDIS_URL: '' })).toThrow(
        /REDIS_URL/,
      );
      expect(() =>
        validateEnv({ ...prod, REDIS_URL: '', REDIS_HOST: 'redis.internal' }),
      ).not.toThrow();
    });

    it('checks formats wherever they are set', () => {
      const dev = { ...base, NODE_ENV: 'development' };
      for (const [name, bad] of [
        ['PAYHERE_RETURN_URL', 'not a url'],
        ['PAYHERE_NOTIFY_URL', '/transaction/payhere-webhook'],
        ['DATABASE_URL', 'mysql://db/x'],
        ['REDIS_URL', 'localhost:6379'],
        ['LOG_GROUP_ID', 'ops-group'],
        ['LOG_TOPIC_ID', '-12'],
        ['LOG_FORMAT', 'xml'],
        ['RUN_MIGRATIONS_ON_STARTUP', 'no'],
        ['ADMIN_API_KEY', 'short'],
        ['PG_PORT', 'abc'],
      ]) {
        expect(() => validateEnv({ ...dev, [name]: bad })).toThrow(
          new RegExp(name),
        );
      }
      expect(() =>
        validateEnv({ ...dev, DATABASE_URL: 'mysql://db/x' }),
      ).toThrow('DATABASE_URL must be a postgres:// or postgresql:// URL');
      expect(() =>
        validateEnv({
          ...dev,
          DATABASE_URL: 'postgres://localhost/x',
          REDIS_URL: 'rediss://:pw@cache.example.com:6380/1',
          LOG_TOPIC_ID: '42',
          RUN_MIGRATIONS_ON_STARTUP: 'FALSE',
          LOG_FORMAT: 'json',
        }),
      ).not.toThrow();
    });

    it('accepts the empty values .env.template ships outside production', () => {
      const empty = Object.fromEntries(
        [
          'PAYHERE_RETURN_URL',
          'PAYHERE_CANCEL_URL',
          'PAYHERE_NOTIFY_URL',
          'ADMIN_API_KEY',
          'LOG_GROUP_ID',
          'LOG_TOPIC_ID',
          'ALERT_TOPIC_ID',
          'DIDIT_API_KEY',
          'DIDIT_WORKFLOW_ID',
          'DIDIT_REDIRECT_URL',
          'COINMARKETCAP_API_KEY',
          'MOCK_TG_ID',
        ].map((name) => [name, '']),
      );
      expect(() =>
        validateEnv({ ...base, NODE_ENV: 'development', ...empty }),
      ).not.toThrow();
    });

    it('leaves PAYHERE_NOTIFY_URL optional (it defaults from BASE_URL)', () => {
      expect(() =>
        validateEnv({ ...prod, PAYHERE_NOTIFY_URL: undefined }),
      ).not.toThrow();
    });
  });
});
