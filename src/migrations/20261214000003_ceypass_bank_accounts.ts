import type { Knex } from 'knex';

/**
 * Bank accounts added on CeyPass (its own page, or verified there for
 * another Ceylon Cash app). CeyPass keeps the statement and reviews it, so
 * these rows have no `statement_key`, and `account_number` holds only the
 * last 4 digits: the full number is read from CeyPass once, to register the
 * account with CeyPay, and CeyPay keeps it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user_bank_account', (table) => {
    table.text('ceypass_bank_account_id').nullable();
    table.text('statement_key').nullable().alter();
  });
  await knex.raw(`
    CREATE UNIQUE INDEX uq_user_bank_account_ceypass
      ON user_bank_account (ceypass_bank_account_id)
      WHERE is_active AND ceypass_bank_account_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP INDEX IF EXISTS uq_user_bank_account_ceypass');
  // Rows from CeyPass have no statement: they can't stay once it is required
  await knex('user_bank_account')
    .whereNotNull('ceypass_bank_account_id')
    .update({ is_active: false, statement_key: '' });
  await knex.schema.alterTable('user_bank_account', (table) => {
    table.dropColumn('ceypass_bank_account_id');
    table.text('statement_key').notNullable().alter();
  });
}
