import type { Knex } from 'knex';

// member_wallet: the bot wallets a member owns, and which one each money
// record uses (multi-wallet plan: one member per CeyPass account, one wallet
// per Telegram account plus an optional web wallet). Groundwork only: every
// member has exactly the one wallet the backend uses today, named the same
// way (member-wallet.ts botUserIdOf), so nothing behaves differently.
//
// - kind 'telegram': the bot's wallet of a Telegram account (telegram_id).
// - kind 'web': an app wallet, named by its v4 account ID (app_account_id),
//   which is the member's user.id. A web member who added Telegram keeps
//   using it (the backend names them by user.id), so they get a web wallet.
// - closed_at: a wallet no longer used (its member was retired by the
//   switchover). Open wallets' telegram_id / app_account_id are unique.
//
// wallet_id on subscription, buy_order, transaction and sell_order: the
// wallet the record pays into or collects from. Nullable: the previous
// release keeps inserting rows without it while this runs; a null is read
// as the member's own wallet (user_id), which is the same wallet today.
//
// Every FK to user(id) is ON UPDATE CASCADE (rekey:members, migration
// 20261214000004), this one too.

export const MEMBER_WALLET_KINDS = ['telegram', 'web'] as const;

/** Money records that pay into or collect from a member's bot wallet */
export const WALLET_TABLES = [
  'subscription',
  'buy_order',
  'transaction',
  'sell_order',
] as const;

const TELEGRAM_ID = `'^[1-9][0-9]{0,15}$'`;
// A v4 (random) account ID: an app wallet (member-id.ts isAppAccountId)
const APP_ACCOUNT_ID = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-46-9a-f][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$'`;

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('member_wallet', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table
      .string('user_id')
      .notNullable()
      .references('id')
      .inTable('user')
      .onUpdate('CASCADE')
      // Nothing deletes members; if something ever does, as before
      .onDelete('CASCADE');
    table
      .enu('kind', [...MEMBER_WALLET_KINDS], {
        useNative: true,
        enumName: 'enum_member_wallet_kind',
      })
      .notNullable();
    table.bigInteger('telegram_id').nullable();
    table.uuid('app_account_id').nullable();
    table.text('label').nullable();
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.timestamp('closed_at', { useTz: true }).nullable();
    table.index(['user_id'], 'idx_member_wallet_user');
  });
  await knex.raw(`
    ALTER TABLE member_wallet ADD CONSTRAINT member_wallet_kind_check CHECK (
      (kind = 'telegram' AND telegram_id IS NOT NULL AND app_account_id IS NULL)
      OR (kind = 'web' AND app_account_id IS NOT NULL AND telegram_id IS NULL)
    )`);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_member_wallet_telegram_open
      ON member_wallet (telegram_id) WHERE closed_at IS NULL`);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_member_wallet_app_account
      ON member_wallet (app_account_id)`);

  // One wallet per member: the one the backend names today (user.id).
  // Retired members' wallets are closed when they were retired.
  await knex.raw(`
    INSERT INTO member_wallet (user_id, kind, app_account_id, closed_at)
    SELECT id, 'web', id::uuid, retired_at
      FROM "user"
     WHERE id ~ ${APP_ACCOUNT_ID}`);
  await knex.raw(`
    INSERT INTO member_wallet (user_id, kind, telegram_id, closed_at)
    SELECT u.id, 'telegram',
           COALESCE(u.telegram_id, CASE WHEN u.id ~ ${TELEGRAM_ID} THEN u.id::bigint END),
           u.retired_at
      FROM "user" u
     WHERE NOT u.id ~ ${APP_ACCOUNT_ID}
       AND COALESCE(u.telegram_id, CASE WHEN u.id ~ ${TELEGRAM_ID} THEN u.id::bigint END) IS NOT NULL
       -- An old-shape id whose Telegram ID another live member now holds (the
       -- switchover moved it): no wallet is created (its records keep
       -- wallet_id null and fall back to user.id)
       AND (u.retired_at IS NOT NULL OR u.telegram_id IS NOT NULL OR NOT EXISTS (
             SELECT 1 FROM "user" o
              WHERE o.id <> u.id AND o.telegram_id = u.id::bigint))`);

  for (const name of WALLET_TABLES) {
    await knex.schema.alterTable(name, (table) => {
      table
        .uuid('wallet_id')
        .nullable()
        .references('id')
        .inTable('member_wallet')
        .onDelete('SET NULL');
    });
    await knex.raw(
      `UPDATE ?? AS r
          SET wallet_id = w.id
         FROM member_wallet w
        WHERE w.user_id = r.user_id
          AND r.wallet_id IS NULL`,
      [name],
    );
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const name of WALLET_TABLES) {
    await knex.schema.alterTable(name, (table) => {
      table.dropColumn('wallet_id');
    });
  }
  await knex.schema.dropTableIfExists('member_wallet');
  await knex.raw('DROP TYPE IF EXISTS enum_member_wallet_kind');
}
