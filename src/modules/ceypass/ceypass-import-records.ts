import type { Knex } from 'knex';

/**
 * The member's CeyPass link changed (another account, or support took it
 * off): what we recorded about handing their KYC and bank accounts over
 * (ceypass-import.ts) was about the old one. Forgotten, so a new link gets
 * them too; the same one again just answers that it has them. Accounts added
 * on CeyPass itself are not ours to hand over: untouched.
 */
export async function forgetImports(
  trx: Knex.Transaction,
  userId: string,
): Promise<void> {
  await trx('user')
    .where('id', userId)
    .whereNotNull('ceypass_kyc_import')
    .update({ ceypass_kyc_import: null });
  await trx('user_bank_account')
    .where('user_id', userId)
    .whereNotNull('ceypass_import')
    .whereNotNull('statement_key')
    .update({ ceypass_import: null, ceypass_bank_account_id: null });
}
