import type { Knex } from 'knex';

// Sign in with CeyPass: one row per sign-in in progress (state + PKCE
// verifier), like telegram_login_attempt. A separate table, so the Telegram
// callback (this release's and the previous one's) can never take a CeyPass
// attempt. link_user_id is set when a signed-in member connects CeyPass to
// their account instead of signing in. Single use, 10 minutes; expired rows
// go with the daily session cleanup.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('ceypass_login_attempt', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
    table.binary('state_hash').notNullable();
    table.string('code_verifier', 128).notNullable();
    table.string('return_to', 512).notNullable();
    table
      .text('link_user_id')
      .nullable()
      .references('id')
      .inTable('user')
      .onDelete('CASCADE');
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.timestamp('expires_at', { useTz: true }).notNullable();
    table.index(['expires_at']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('ceypass_login_attempt');
}
