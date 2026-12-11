import type { Knex } from 'knex';

/**
 * What we pushed to CeyPass for a member (CeyPassImportService): their Didit
 * KYC (`user.ceypass_kyc_import`) and each verified bank account
 * (`user_bank_account.ceypass_import`), with when. The value is CeyPass's
 * final answer (`attached`, `already_verified`, `duplicate`, `conflict`,
 * ...) or why it was refused or skipped; null = not pushed yet (pushed again
 * at a later launch, hourly). Nullable, no defaults: the previous release
 * never reads or writes them.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.text('ceypass_kyc_import').nullable();
    table.timestamp('ceypass_kyc_imported_at', { useTz: true }).nullable();
  });
  await knex.schema.alterTable('user_bank_account', (table) => {
    table.text('ceypass_import').nullable();
    table.timestamp('ceypass_imported_at', { useTz: true }).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user_bank_account', (table) => {
    table.dropColumn('ceypass_imported_at');
    table.dropColumn('ceypass_import');
  });
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('ceypass_kyc_imported_at');
    table.dropColumn('ceypass_kyc_import');
  });
}
