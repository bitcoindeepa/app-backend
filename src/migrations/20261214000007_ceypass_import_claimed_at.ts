import type { Knex } from 'knex';

/**
 * When CeyPass answered our import claim for this member (`POST
 * /v1/import/claim`, CeyPassImportService), whatever it said. Null for a
 * linked member = claim again (Mini App launch, GET /auth/me, hourly): the
 * import script runs only once. Nullable, no default: the previous release
 * never reads or writes it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.timestamp('ceypass_import_claimed_at', { useTz: true }).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('ceypass_import_claimed_at');
  });
}
