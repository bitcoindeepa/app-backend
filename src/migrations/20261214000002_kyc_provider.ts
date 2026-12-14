import type { Knex } from 'knex';

/**
 * Who runs the member's KYC: 'didit' (our own Didit sessions) or 'ceypass'.
 * Didit stays in charge (its webhooks apply, CeyPass's NOT_STARTED changes
 * nothing, a Didit approval is kept) until CeyPass reports a status of its
 * own. Every member who started KYC so far did it on Didit.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.text('kyc_provider').nullable();
  });
  await knex.raw(`
    ALTER TABLE "user" ADD CONSTRAINT user_kyc_provider_check
      CHECK (kyc_provider IN ('didit', 'ceypass'))
  `);
  await knex('user')
    .whereNot('kyc_status', 'NOT_STARTED')
    .orWhereNotNull('kyc_session_id')
    .update({ kyc_provider: 'didit' });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('kyc_provider');
  });
}
