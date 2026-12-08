import type { Knex } from 'knex';

/**
 * The analytics role reads an allow-list, not every table (#90).
 *
 * 20251113131734_create_analytics_readonly_user granted SELECT on every
 * table and set a default privilege, so each table created since was
 * readable too: user_session (token hashes, IPs), telegram_login_attempt
 * (PKCE verifiers), user_passkey, passkey_login_attempt, user_bank_account
 * (account numbers and names), audit_log, ... Only the admin_* tables were
 * revoked one by one.
 *
 * Now: the default privilege is gone, everything is revoked, and the role
 * gets SELECT on the tables below only. A new table is not readable by it
 * unless a migration adds it here (or grants it) on purpose.
 *
 * user_public also loses kyc_session_id and kyc_rejection_reason: the
 * reason is free text from Didit and can carry personal details.
 *
 * Without the role (CI, a fresh database without
 * ANALYTICS_READONLY_PASSWORD) only the view changes.
 */
export const ANALYTICS_READONLY_TABLES = [
  'package',
  'subscription',
  'transaction',
  'buy_order',
  'sell_order',
  'exchange_rate_log',
  'user_public',
] as const;

const USER_PUBLIC_COLUMNS = [
  'id',
  'created_at',
  'updated_at',
  'kyc_status',
  'kyc_verified_at',
];

const OLD_USER_PUBLIC_COLUMNS = [
  'id',
  'created_at',
  'updated_at',
  'kyc_status',
  'kyc_session_id',
  'kyc_verified_at',
  'kyc_rejection_reason',
];

const ifRoleExists = (sql: string) => `
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analytics_readonly') THEN
      ${sql}
    END IF;
  END
  $$;
`;

async function createUserPublic(knex: Knex, columns: string[]): Promise<void> {
  // Dropped first: CREATE OR REPLACE VIEW can't remove columns.
  await knex.raw(`DROP VIEW IF EXISTS user_public`);
  await knex.raw(
    `CREATE VIEW user_public AS SELECT ${columns.join(', ')} FROM "user"`,
  );
}

export async function up(knex: Knex): Promise<void> {
  await createUserPublic(knex, USER_PUBLIC_COLUMNS);

  // Only tables that exist: a table renamed or dropped later must not make
  // this migration fail on a fresh database.
  const quoted = ANALYTICS_READONLY_TABLES.map((t) => `'${t}'`).join(', ');

  await knex.raw(
    ifRoleExists(`
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        REVOKE ALL ON TABLES FROM analytics_readonly;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        REVOKE ALL ON SEQUENCES FROM analytics_readonly;
      REVOKE ALL ON ALL TABLES IN SCHEMA public FROM analytics_readonly;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM analytics_readonly;
      DECLARE
        rel text;
      BEGIN
        FOR rel IN
          SELECT c.relname FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname IN (${quoted})
        LOOP
          EXECUTE format('GRANT SELECT ON %I TO analytics_readonly', rel);
        END LOOP;
      END;
    `),
  );
}

export async function down(knex: Knex): Promise<void> {
  // Puts the old view columns back. The broad grants are deliberately not
  // restored: rolling back must not reopen sessions and bank accounts.
  await createUserPublic(knex, OLD_USER_PUBLIC_COLUMNS);
  await knex.raw(
    ifRoleExists(`GRANT SELECT ON user_public TO analytics_readonly;`),
  );
}
