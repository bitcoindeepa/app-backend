import type { Knex } from 'knex';

// When the ID document the member verified with expires (Didit's
// `expiration_date`), so they can be reminded before it does. Didit only
// tells us once it has expired ("Kyc Expired"), with no warning beforehand.
// kyc_expiry_reminder_sent_for = the expiry date the reminder went out for:
// a new verification with another document gets its own reminder.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.date('kyc_document_expires_on').nullable();
    table.date('kyc_expiry_reminder_sent_for').nullable();
    table.index(
      ['kyc_document_expires_on'],
      'user_kyc_document_expires_on_idx',
    );
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropIndex(
      ['kyc_document_expires_on'],
      'user_kyc_document_expires_on_idx',
    );
    table.dropColumn('kyc_expiry_reminder_sent_for');
    table.dropColumn('kyc_document_expires_on');
  });
}
