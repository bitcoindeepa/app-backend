import type { Knex } from 'knex';

// user_session.wallet_id: a Mini App session's wallet, fixed (the Telegram
// account it was opened from; member-wallet.ts). Unused on the web: each tab
// names its own wallet in the X-Wallet-Id header. A closed or deleted wallet
// falls back to the member's primary one.

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user_session', (table) => {
    table
      .uuid('wallet_id')
      .nullable()
      .references('id')
      .inTable('member_wallet')
      .onDelete('SET NULL');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user_session', (table) => {
    table.dropColumn('wallet_id');
  });
}
