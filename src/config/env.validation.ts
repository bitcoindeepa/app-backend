import { plainToInstance } from 'class-transformer';
import { createPrivateKey } from 'crypto';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  MinLength,
  IsUrl,
  Matches,
  Validate,
  ValidateIf,
  type ValidationArguments,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
  validateSync,
} from 'class-validator';

/** An Ed25519 private key PEM (multi-line, or one line with literal "\n") */
@ValidatorConstraint({ name: 'isEd25519PrivateKeyPem' })
class IsEd25519PrivateKeyPem implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string' || !value) return false;
    try {
      return (
        createPrivateKey(value.replace(/\\n/g, '\n')).asymmetricKeyType ===
        'ed25519'
      );
    } catch {
      return false;
    }
  }
  defaultMessage(args: ValidationArguments): string {
    return `${args.property} must be an Ed25519 private key PEM`;
  }
}

/** A URL with one of these schemes, parsed the way the app parses it (`new URL`) */
@ValidatorConstraint({ name: 'isConnectionUrl' })
class IsConnectionUrl implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    if (typeof value !== 'string' || !value) return false;
    try {
      const url = new URL(value);
      return (
        (args.constraints as string[]).includes(url.protocol) && !!url.hostname
      );
    } catch {
      return false;
    }
  }
  defaultMessage(args: ValidationArguments): string {
    const schemes = (args.constraints as string[]).map((s) => `${s}//`);
    return `${args.property} must be a ${schemes.join(' or ')} URL`;
  }
}

/** Set (an empty value, as in .env.template, counts as unset) */
const whenSet =
  (name: keyof EnvironmentVariables) => (env: EnvironmentVariables) =>
    !!env[name];

/** Set, or required because it's production */
const presentOrProduction =
  (name: keyof EnvironmentVariables) => (env: EnvironmentVariables) =>
    isProduction(env) || !!env[name];

const isProduction = (env: EnvironmentVariables) =>
  env.NODE_ENV === 'production';

const mcpEnabled = (env: EnvironmentVariables) => env.MCP_DB_ENABLED === 'true';

/** Selling also needs CeyPay's webhook key and R2: required in production once it is switched on */
const sellRequired = (env: EnvironmentVariables) =>
  isProduction(env) && env.SELL_ENABLED === 'true';

/** A cross-site (SameSite=None) admin cookie is for dev/staging only */
@ValidatorConstraint({ name: 'notNoneInProduction' })
class NotNoneInProduction implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    return !(
      value === 'none' && isProduction(args.object as EnvironmentVariables)
    );
  }
  defaultMessage(): string {
    return "must be 'lax' in production (dashboard and API on one domain)";
  }
}

/** Auth can't be switched off in production */
@ValidatorConstraint({ name: 'notFalseInProduction' })
class NotFalseInProduction implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    return !(
      value === 'false' && isProduction(args.object as EnvironmentVariables)
    );
  }
  defaultMessage(): string {
    return "can't be 'false' in production";
  }
}

/**
 * Validated at startup by ConfigModule.forRoot - the app refuses to boot on
 * a missing/invalid value instead of failing later at runtime.
 */
class EnvironmentVariables {
  @IsOptional()
  // 'localhost' is a knexfile environment (local Postgres on port 3009)
  @IsIn(['development', 'production', 'test', 'localhost'])
  NODE_ENV?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT?: number;

  // Database (knexfile.ts): DATABASE_URL, or the PG_* set. Migrations run
  // before this validation (main.ts), so a missing database still fails
  // there first; this catches it with RUN_MIGRATIONS_ON_STARTUP=false.
  @ValidateIf(
    (env: EnvironmentVariables) =>
      !!env.DATABASE_URL || (isProduction(env) && !env.PG_HOST),
  )
  @Validate(IsConnectionUrl, ['postgres:', 'postgresql:'])
  DATABASE_URL?: string;

  @ValidateIf(whenSet('PG_HOST'))
  @IsString()
  PG_HOST?: string;

  // Converted to a number before this runs: '' becomes 0 (unset), 'abc' NaN
  @ValidateIf(
    (env: EnvironmentVariables) =>
      env.PG_PORT !== undefined && env.PG_PORT !== 0,
  )
  @IsInt()
  @Min(1)
  @Max(65535)
  PG_PORT?: number;

  // Anything but 'false' runs pending migrations on start (run-migrations.ts)
  @ValidateIf(whenSet('RUN_MIGRATIONS_ON_STARTUP'))
  @Matches(/^\s*(true|false)\s*$/i)
  RUN_MIGRATIONS_ON_STARTUP?: string;

  // Redis: REDIS_URL, or REDIS_HOST (+ REDIS_PORT...). Required in
  // production: without it caching, the once-across-instances cron claims and
  // the login rate limits all turn off (fail open).
  @ValidateIf(
    (env: EnvironmentVariables) =>
      !!env.REDIS_URL || (isProduction(env) && !env.REDIS_HOST),
  )
  @Validate(IsConnectionUrl, ['redis:', 'rediss:'])
  REDIS_URL?: string;

  @ValidateIf(whenSet('REDIS_HOST'))
  @IsString()
  REDIS_HOST?: string;

  // Telegram ops log. Required in production: without the group every alert
  // that needs a human is only in the app log.
  @ValidateIf(presentOrProduction('LOG_GROUP_ID'))
  @Matches(/^-?\d+$/, { message: 'LOG_GROUP_ID must be a Telegram chat id' })
  LOG_GROUP_ID?: string;

  @ValidateIf(whenSet('LOG_TOPIC_ID'))
  @Matches(/^\d+$/, { message: 'LOG_TOPIC_ID must be a topic id' })
  LOG_TOPIC_ID?: string;

  @ValidateIf(whenSet('ALERT_TOPIC_ID'))
  @Matches(/^\d+$/, { message: 'ALERT_TOPIC_ID must be a topic id' })
  ALERT_TOPIC_ID?: string;

  @ValidateIf(whenSet('LOG_FORMAT'))
  @IsIn(['json', 'pretty'])
  LOG_FORMAT?: string;

  // Origin(s) that get CORS without credentials (default *)
  @ValidateIf(whenSet('CORS_ORIGIN'))
  @IsString()
  CORS_ORIGIN?: string;

  // Database connection (knexfile.ts dbConnection/dbPool). Empty = default.
  // Connections per process (default 15); Better Auth adds 5, startup
  // migrations 1. Keep replicas × (max + 6) under Postgres' max_connections.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  DB_POOL_MAX?: number;

  // Per-statement limit for the app's queries, ms (default 60000, 0 = none).
  // Migrations and the knex CLI never get it.
  @IsOptional()
  @IsInt()
  @Min(0)
  DB_STATEMENT_TIMEOUT_MS?: number;

  // Ends a session left idle inside a transaction, ms (default 300000,
  // 0 = none): a leaked transaction can't hold its locks for ever
  @IsOptional()
  @IsInt()
  @Min(0)
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS?: number;

  // TLS: disable | require (no certificate check) | verify. Unset: a
  // DATABASE_URL's own sslmode decides (none = no TLS)
  @ValidateIf((env: EnvironmentVariables) => !!env.DB_SSL)
  @IsIn(['disable', 'require', 'verify'])
  DB_SSL?: string;

  // Auth
  @IsString()
  @IsNotEmpty()
  JWT_SECRET!: string;

  // Turning auth off (mock user) is for local development only
  @IsOptional()
  @IsIn(['true', 'false'])
  @Validate(NotFalseInProduction)
  ENABLE_AUTH?: string;

  // The mock user's id with ENABLE_AUTH=false. Never read in production
  // (ENABLE_AUTH=false is refused there), so it needs no production rule.
  @ValidateIf(whenSet('MOCK_TG_ID'))
  @IsString()
  MOCK_TG_ID?: string;

  // x-admin-key for the internal endpoints (release-hold, reset-retry-count,
  // payhere-cancel, passkey admin-reset). Unset closes them, so required in
  // production: nobody should find out during an incident.
  @ValidateIf(presentOrProduction('ADMIN_API_KEY'))
  @IsString()
  @MinLength(16)
  ADMIN_API_KEY?: string;

  // Legacy 7-day JWT logins (POST /auth/telegram, /auth/telegram-oidc).
  // 'false' once the session-based app is live: they answer 410 and mint
  // nothing, while JWTs already issued keep working until they expire.
  @IsOptional()
  @IsIn(['true', 'false'])
  LEGACY_JWT_ISSUE?: string;

  // Public origin of the user app (Mini App + web), e.g. https://app.example.com.
  // It gets credentialed CORS, cookie-authenticated writes must come from it
  // (Origin), and the web login returns to it. Required in production.
  @ValidateIf(isProduction)
  @IsUrl({ require_tld: false, require_protocol: true })
  APP_URL?: string;

  // Domain passkeys are bound to (WebAuthn RP ID). Defaults to APP_URL's
  // host; set it to the parent domain (bitcoindeepa.com) so every subdomain
  // shares them. Changing it later orphans every registered passkey.
  // Empty (as in .env.template) = unset: skip the pattern
  @ValidateIf((env: EnvironmentVariables) => !!env.WEBAUTHN_RP_ID)
  @Matches(/^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*$/i)
  WEBAUTHN_RP_ID?: string;

  // User-app session cookie across sites, for dev/staging only (a vercel.app
  // app with a railway.app API): 'none' = SameSite=None; Secure. Production
  // shares one site (app./api.bitcoindeepa.com) and stays 'lax'.
  @IsOptional()
  @IsIn(['lax', 'none'])
  @Validate(NotNoneInProduction)
  APP_COOKIE_SAME_SITE?: string;

  // Bot ID, only for the legacy POST /auth/telegram-oidc (7-day JWT) until
  // LEGACY_JWT_ISSUE=false. The web Telegram login (redirect flow) was
  // removed, so TELEGRAM_OIDC_CLIENT_SECRET / _REDIRECT_URI / _SCOPE are no
  // longer read.
  @ValidateIf(whenSet('TELEGRAM_OIDC_CLIENT_ID'))
  @IsString()
  @Matches(/^\d+$/)
  TELEGRAM_OIDC_CLIENT_ID?: string;

  // Sign in with CeyPass (the shared Ceylon Cash account). Off until
  // CEYPASS_CLIENT_ID is set: the app's client ID from CeyPass (a public
  // client, PKCE, no secret). Its redirect URI defaults to
  // BASE_URL + /auth/ceypass/callback and must be the one registered there.
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  CEYPASS_URL?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  CEYPASS_CLIENT_ID?: string;

  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  CEYPASS_REDIRECT_URI?: string;

  // Defaults to 'openid contact' (contact adds the email); must keep openid
  @IsOptional()
  @IsString()
  @Matches(/(^| )openid( |$)/)
  CEYPASS_SCOPE?: string;

  // 'true' = the browser sign-in also asks for wallet.transfer (payments
  // from the member's CeyPass wallet). CeyPass must allow our client the
  // scope first, or it refuses every sign-in
  @IsOptional()
  @IsIn(['true', 'false'])
  CEYPASS_WALLET_PAYMENTS?: string;

  // CeyPass server API key (ak_live_<id>.sk_live_<secret>). With
  // CEYPASS_CLIENT_ID it turns on the Mini App's CeyPass check at launch
  @ValidateIf(whenSet('CEYPASS_API_KEY'))
  @Matches(/^ak_[A-Za-z0-9_]+\.sk_[A-Za-z0-9_-]+$/, {
    message: 'CEYPASS_API_KEY must look like ak_live_<id>.sk_live_<secret>',
  })
  CEYPASS_API_KEY?: string;

  // CeyPass's Didit application ID: members' Didit KYC is handed to CeyPass
  // as a Didit share token for it (ceypass-import.ts). Unset, KYC isn't pushed
  @ValidateIf(whenSet('CEYPASS_DIDIT_APP_ID'))
  @IsUUID()
  CEYPASS_DIDIT_APP_ID?: string;

  // CeyPass webhook signing secret (the app's webhook in CeyPass, URL
  // BASE_URL/ceypass/webhook): kyc.updated keeps members' KYC current.
  // Required in production once the API key is set (else every event is 401)
  @ValidateIf(
    (env: EnvironmentVariables) =>
      !!env.CEYPASS_WEBHOOK_SECRET ||
      (isProduction(env) && !!env.CEYPASS_API_KEY),
  )
  @IsString()
  @MinLength(16)
  CEYPASS_WEBHOOK_SECRET?: string;

  // Express "trust proxy": hops in front of us (Railway's edge), so req.ip is
  // the real client for the login rate limits. A number of hops, or a
  // comma-separated list of proxy IPs/CIDRs. Required in production: unset,
  // every client looks like the proxy and shares one limit.
  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  TRUST_PROXY?: string;

  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  TELEGRAM_BOT_TOKEN?: string;

  // Admin dashboard (Better Auth). Optional in development: Better Auth then
  // uses its built-in dev secret and http://localhost:PORT.
  @ValidateIf(isProduction)
  @IsString()
  @MinLength(32)
  BETTER_AUTH_SECRET?: string;

  // Public URL of this API, e.g. https://api.example.com
  @ValidateIf(isProduction)
  @IsUrl({ require_tld: false, require_protocol: true })
  BASE_URL?: string;

  // Better Auth's URL; defaults to BASE_URL
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  BETTER_AUTH_URL?: string;

  // 'none' lets a dev/staging dashboard on another site (vercel.app vs
  // railway.app) keep its session. Refused in production; Safari still blocks it.
  @IsOptional()
  @IsIn(['lax', 'none'])
  @Validate(NotNoneInProduction)
  ADMIN_COOKIE_SAME_SITE?: string;

  // Comma-separated admin dashboard origin(s), e.g. https://admin.example.com
  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  ADMIN_APP_URL?: string;

  // Resend (admin invites and password resets). Unset: nothing is emailed,
  // and the dashboard shows the invite link to pass on instead.
  @IsOptional()
  @IsString()
  RESEND_API_KEY?: string;

  // Sender on a domain verified in Resend, e.g. BitcoinDeepa <admin@bitcoindeepa.com>
  @IsOptional()
  @IsString()
  EMAIL_FROM?: string;

  // PayHere
  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  PAYHERE_MERCHANT_ID?: string;

  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  PAYHERE_MERCHANT_SECRET?: string;

  // OAuth app: settlement confirms every payment with PayHere before paying
  // out, and plan cancellation goes through the same API.
  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  PAYHERE_APP_ID?: string;

  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  PAYHERE_APP_SECRET?: string;

  @IsOptional()
  @IsIn(['sandbox', 'live'])
  PAYHERE_ENV?: string;

  // Where PayHere sends the payer back after paying / cancelling. Required in
  // production: unset, the checkout link carried the text "undefined".
  @ValidateIf(presentOrProduction('PAYHERE_RETURN_URL'))
  @IsUrl({ require_tld: false, require_protocol: true })
  PAYHERE_RETURN_URL?: string;

  @ValidateIf(presentOrProduction('PAYHERE_CANCEL_URL'))
  @IsUrl({ require_tld: false, require_protocol: true })
  PAYHERE_CANCEL_URL?: string;

  // Where PayHere posts payment results. Defaults to BASE_URL +
  // /transaction/payhere-webhook (BASE_URL is required in production)
  @ValidateIf(whenSet('PAYHERE_NOTIFY_URL'))
  @IsUrl({ require_tld: false, require_protocol: true })
  PAYHERE_NOTIFY_URL?: string;

  // Didit KYC: without the key and workflow, KYC answers 503 (and every
  // buy, plan and sale needs KYC), so both are required in production
  @ValidateIf(presentOrProduction('DIDIT_API_KEY'))
  @IsString()
  @IsNotEmpty()
  DIDIT_API_KEY?: string;

  @ValidateIf(presentOrProduction('DIDIT_WORKFLOW_ID'))
  @IsString()
  @IsNotEmpty()
  DIDIT_WORKFLOW_ID?: string;

  // Where Didit sends the member after verifying
  @ValidateIf(whenSet('DIDIT_REDIRECT_URL'))
  @IsUrl({ require_tld: false, require_protocol: true })
  DIDIT_REDIRECT_URL?: string;

  // Didit - unsigned KYC webhooks must never be accepted in production
  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  DIDIT_WEBHOOK_SECRET?: string;

  // Didit console page (https://<host>/console/<org>/<app>/...): links Lark
  // KYC-in-review messages to the session
  @IsOptional()
  @IsString()
  DIDIT_CONSOLE_PATH?: string;

  // Lark KYC group (custom bot webhook): a message per session that needs a
  // manual decision. Unset = no message
  @IsOptional()
  @IsString()
  LARK_KYC_WEBHOOK_URL?: string;

  @IsOptional()
  @IsString()
  LARK_KYC_WEBHOOK_SECRET?: string;

  // Web Push (the web/PWA app's notifications, like CeyFi): a VAPID key pair,
  // base64url (`bun run push:vapid-keys`). Both unset = push off: nothing is
  // sent and GET /push/key answers null, so the app hides the switch.
  // Changing the pair makes every device subscribe again (the app does it on
  // its next start). VAPID_SUBJECT: a mailto: or https: contact for the push
  // services (default mailto:support@bitcoindeepa.com)
  @ValidateIf(whenSet('VAPID_PUBLIC_KEY'))
  @Matches(/^B[A-Za-z0-9_-]{86}$/, {
    message: 'VAPID_PUBLIC_KEY must be a base64url P-256 public key (87 chars)',
  })
  VAPID_PUBLIC_KEY?: string;

  @ValidateIf(whenSet('VAPID_PRIVATE_KEY'))
  @Matches(/^[A-Za-z0-9_-]{43}$/, {
    message:
      'VAPID_PRIVATE_KEY must be a base64url P-256 private key (43 chars)',
  })
  VAPID_PRIVATE_KEY?: string;

  @ValidateIf(whenSet('VAPID_SUBJECT'))
  @Matches(/^(mailto:\S+@\S+|https:\/\/\S+)$/, {
    message: 'VAPID_SUBJECT must be a mailto: or https: URL',
  })
  VAPID_SUBJECT?: string;

  // Bitcoin / fees
  @IsOptional()
  @IsIn(['true', 'false'])
  ENABLE_BITCOIN_TRACKING?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  PAYHERE_FEE_BASIS_POINTS?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  BITCOINDEEPA_FEE_BASIS_POINTS?: number;

  // CoinMarketCap: the wallet's 24h change only (display); unset = 0
  @ValidateIf(whenSet('COINMARKETCAP_API_KEY'))
  @IsString()
  COINMARKETCAP_API_KEY?: string;

  // CoinMarketCap 24h change cache (display only), seconds
  @IsOptional()
  @IsInt()
  @Min(1)
  BTC_PRICE_CACHE_TTL?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  REDIS_TTL_DEFAULT?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  BITCOINDEEPA_TIMEOUT?: number;

  // Telegram IDs of Bitcoin Deepa's own bot wallets, for the admin
  // dashboard's liquidity widget (GET /admin/liquidity). Optional: a wallet
  // without one shows as not configured.
  @IsOptional()
  @Matches(/^\d+$/)
  BITCOINDEEPA_TG_ID_DCA?: string;

  @IsOptional()
  @Matches(/^\d+$/)
  BITCOINDEEPA_TG_ID_CEYLONCASH_MULTISIG?: string;

  // BitcoinDeepa bot wallet API (Ed25519-signed). Required in production:
  // without them every payout stops (HMAC is gone, there is no fallback).
  // A key that is set must parse as Ed25519 in any environment.
  @ValidateIf(isProduction)
  @IsUrl({ require_tld: false, require_protocol: true })
  BITCOINDEEPA_API_URL?: string;

  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  BITCOINDEEPA_WALLET_ID?: string;

  // The bot key: one Ed25519 key pair signs everything we send the bot - the
  // DCA wallet's API (payouts, collect requests) and P2P (users' own wallets:
  // login via /api/v1/init, then /api/v1/p2p/* naming the user with
  // X-BDB-User). Its public key is both the wallet's ed25519_public_key and
  // the bot's api.p2p.service_public_key. A different one per environment.
  // If it leaks it can pay from the DCA wallet and from any linked user's
  // wallet up to the bot's daily_limit: keep it in the secret store.
  @ValidateIf(presentOrProduction('BITCOINDEEPA_PRIVATE_KEY_PEM'))
  @Validate(IsEd25519PrivateKeyPem)
  BITCOINDEEPA_PRIVATE_KEY_PEM?: string;

  // P2P sends (users' own wallets, relayed to the bot's /api/v1/p2p). On by
  // default; P2P_ENABLED=false switches it off (/p2p/* answers 503), and it
  // is off without BITCOINDEEPA_PRIVATE_KEY_PEM.
  @IsOptional()
  @IsIn(['true', 'false'])
  P2P_ENABLED?: string;

  // Shared secret the bot sends as X-Callback-Secret on its deposit callback
  // (the bot's dca.callback_secret, the same value). Required in production:
  // without it every callback is refused and low-balance payments that ran
  // out of attempts wait for someone to press Retry. When set elsewhere, the
  // callback requires it too.
  @ValidateIf(presentOrProduction('BITCOINDEEPA_CALLBACK_SECRET'))
  @IsString()
  @MinLength(16)
  BITCOINDEEPA_CALLBACK_SECRET?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  BITCOINDEEPA_SEND_TIMEOUT?: number;

  // One-time buys (whole LKR). Defaults in buy.service.ts.
  @IsOptional()
  @IsInt()
  @Min(1)
  BUY_MIN_LKR?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  BUY_MAX_LKR?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  BUY_DAILY_MAX_LKR?: number;

  // Minutes a checkout can be paid; later payments are held for review
  @IsOptional()
  @IsInt()
  @Min(1)
  BUY_ORDER_TTL_MINUTES?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  BUY_LINKS_PER_HOUR?: number;

  // How old a logged BTC/LKR rate may be and still price a payment when the
  // live price is down (0 = never use it). Capped (15 min, see
  // MAX_FALLBACK_MAX_AGE_SECONDS): the payment is settled automatically, so a
  // typo must not price it at an hours-old rate.
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(900)
  EXCHANGE_RATE_FALLBACK_MAX_AGE_SECONDS?: number;

  // Sell flow (CeyPay aggregator off-ramp). Off unless SELL_ENABLED=true:
  // the sell and bank-account endpoints answer 503 and its crons don't run.
  @IsOptional()
  @IsIn(['true', 'false'])
  SELL_ENABLED?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  BITCOINDEEPA_SELL_FEE_BASIS_POINTS?: number;

  // Flat bank transfer charge (LKR) taken off each sale (default 30)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000)
  SELL_BANK_CHARGE_LKR?: number;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(600)
  SELL_QUOTE_TTL_SECONDS?: number;

  // How long a confirmed sale waits for the user to approve the payment
  // (default 300). At most the bot's own 15-minute request expiry.
  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(900)
  SELL_COLLECT_WINDOW_SECONDS?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  SELL_MIN_SATS?: number;

  // Largest single sale (default 5,000,000 sats)
  @IsOptional()
  @IsInt()
  @Min(1)
  SELL_MAX_SATS?: number;

  // Most a member can sell in a rolling 24 hours (default 20,000,000 sats)
  @IsOptional()
  @IsInt()
  @Min(1)
  SELL_DAILY_MAX_SATS?: number;

  // CeyPay's USDT/LKR rate prices every buy, DCA payment and sale, so its API
  // is required in production even with selling off
  @ValidateIf(isProduction)
  @IsUrl({ require_tld: false })
  CEYPAY_API_URL?: string;

  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  CEYPAY_API_KEY_ID?: string;

  @ValidateIf(isProduction)
  @IsString()
  @IsNotEmpty()
  CEYPAY_API_SECRET?: string;

  // ED25519 public key (PEM or base64 DER) CeyPay signs webhooks with
  @ValidateIf(sellRequired)
  @IsString()
  @IsNotEmpty()
  CEYPAY_WEBHOOK_PUBLIC_KEY?: string;

  // Defaults to BASE_URL + /sell/ceypay-webhook
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  CEYPAY_WEBHOOK_URL?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  CEYPAY_TIMEOUT?: number;

  // Cloudflare R2 (bank statements, private bucket)
  @ValidateIf(sellRequired)
  @IsString()
  @IsNotEmpty()
  R2_ACCOUNT_ID?: string;

  @ValidateIf(sellRequired)
  @IsString()
  @IsNotEmpty()
  R2_ACCESS_KEY_ID?: string;

  @ValidateIf(sellRequired)
  @IsString()
  @IsNotEmpty()
  R2_SECRET_ACCESS_KEY?: string;

  @ValidateIf(sellRequired)
  @IsString()
  @IsNotEmpty()
  R2_BUCKET?: string;

  // Optional S3-compatible endpoint override (local MinIO / tests)
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  R2_ENDPOINT?: string;

  // Admin dashboard URL for Telegram alert links; defaults to the first
  // ADMIN_APP_URL origin
  @IsOptional()
  @IsUrl({ require_tld: false })
  ADMIN_DASHBOARD_URL?: string;

  // Read-only DB MCP for admins (src/modules/mcp): 'true' mounts POST /mcp and
  // makes the admin sign-in an OAuth server for it
  @IsOptional()
  @IsIn(['true', 'false'])
  MCP_DB_ENABLED?: string;

  // Exact public URL of the endpoint, e.g. https://api.bitcoindeepa.com/mcp
  @ValidateIf(mcpEnabled)
  @IsUrl({ require_tld: false, require_protocol: true })
  @Matches(/\/mcp\/?$/, { message: 'MCP_RESOURCE_URL must end with /mcp' })
  MCP_RESOURCE_URL?: string;

  // Secret the MCP Postgres login's password is derived from
  @ValidateIf(mcpEnabled)
  @IsString()
  @MinLength(32)
  MCP_PG_PW?: string;

  // Optional pre-registered OAuth client IDs whose tokens /mcp accepts
  // (bun run mcp:client:create). Claude itself needs none: it uses CIMD
  @IsOptional()
  @IsString()
  MCP_OAUTH_ALLOWED_CLIENT_IDS?: string;

  // Origins allowed to host Client ID Metadata Document clients, comma-separated
  // (default https://claude.ai,https://claude.com; empty = none)
  @IsOptional()
  @IsString()
  MCP_OAUTH_CLIENT_METADATA_ORIGINS?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5000)
  MCP_DB_MAX_ROWS?: number;

  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(120000)
  MCP_DB_STATEMENT_TIMEOUT_MS?: number;
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });
  const problems = errors.map(
    (e) => `${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`,
  );
  if (problems.length > 0) {
    const details = problems.join('\n  ');
    throw new Error(`Invalid environment configuration:\n  ${details}`);
  }
  return validated;
}
