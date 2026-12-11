import type { Knex } from 'knex';

// - retired_at / retired_into: a member folded into another one when CeyPass
//   showed both are the same person (the switchover, ceypass-switchover.ts).
//   Only a member without data is ever retired. A retired member can't sign
//   in (their sessions end, logins skip them); the row stays for the record.
//   retired_into follows the other member's id (ON UPDATE CASCADE).
// - telegram_question: 'pending' while the app should ask a member who
//   joined with Sign in with CeyPass whether they also use Telegram; cleared
//   when they answer or get a Telegram ID.
// All nullable with no default: the previous release never reads or writes
// them.

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.timestamp('retired_at', { useTz: true }).nullable();
    table
      .string('retired_into')
      .nullable()
      .references('id')
      .inTable('user')
      .onUpdate('CASCADE')
      .onDelete('SET NULL');
    table.text('telegram_question').nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('telegram_question');
    table.dropColumn('retired_into');
    table.dropColumn('retired_at');
  });
}
