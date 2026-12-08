import type { Knex } from 'knex';

// A sale's refund above the bot's approval threshold answers 202 with the
// id of the send waiting for approval in Telegram. The order stays REFUNDING
// with that id, and a cron follows it with /send/status/{id} (#114).
// Null on every other order, and on orders from before.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('sell_order', (table) => {
    table.string('refund_send_id', 128).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('sell_order', (table) => {
    table.dropColumn('refund_send_id');
  });
}
