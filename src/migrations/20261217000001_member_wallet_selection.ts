import type { Knex } from 'knex';

// Multi-wallet behaviour (member-wallet.ts):
// - member_wallet.last_used_at: when the wallet was last opened in the Mini
//   App (a Telegram wallet). The web picks the most recently used one when
//   the member hasn't chosen.
// - user_session.wallet_id: the wallet this session works with. A Mini App
//   session's is fixed (the Telegram account it was opened from); a web
//   session's is the one chosen in the switcher (POST /wallets/select), null
//   until then. A closed or deleted wallet falls back to the default.

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('member_wallet', (table) => {
    table.timestamp('last_used_at', { useTz: true }).nullable();
  });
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
  await knex.schema.alterTable('member_wallet', (table) => {
    table.dropColumn('last_used_at');
  });
}
