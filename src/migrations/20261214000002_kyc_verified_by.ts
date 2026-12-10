import type { Knex } from 'knex';

/**
 * Who approved the member's KYC: 'didit' (our own Didit sessions) or
 * 'ceypass' (CeyPass runs it). A CeyPass sync never takes away a Didit
 * approval, so a member verified before CeyPass ran KYC keeps it. Every
 * approval so far came from Didit.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.text('kyc_verified_by').nullable();
  });
  await knex.raw(`
    ALTER TABLE "user" ADD CONSTRAINT user_kyc_verified_by_check
      CHECK (kyc_verified_by IN ('didit', 'ceypass'))
  `);
  await knex('user')
    .where('kyc_status', 'APPROVED')
    .update({ kyc_verified_by: 'didit' });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('kyc_verified_by');
  });
}
