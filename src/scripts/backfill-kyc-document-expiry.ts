/**
 * One-off: store when the ID document expires for members who were
 * KYC-approved before kyc_document_expires_on existed, read from each
 * member's Didit session, so the daily reminder covers them too. Members
 * whose document is due within the reminder window get it on the next run.
 *
 *   bun run backfill:kyc-document-expiry            # dry run: prints what it would do
 *   bun run backfill:kyc-document-expiry --execute  # writes
 *
 * Uses the DB from .env / NODE_ENV and DIDIT_API_KEY / DIDIT_BASE_URL.
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import { knex as createKnex, type Knex } from 'knex';
import config from '../../knexfile';
import { DiditService } from '../modules/didit/didit.service';

const DELAY_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row {
  id: string;
  kyc_session_id: string | null;
}

async function main() {
  const execute = process.argv.includes('--execute');
  const env = process.env.NODE_ENV || 'development';
  const db: Knex = createKnex((config as Record<string, Knex.Config>)[env]);
  const didit = new DiditService(new ConfigService());
  const today = new Date().toISOString().slice(0, 10);
  const counts = { stored: 0, expired: 0, missing: 0, failed: 0 };

  try {
    const rows = await db<Row>('user')
      .select('id', 'kyc_session_id')
      .where('kyc_status', 'APPROVED')
      .whereNull('kyc_document_expires_on')
      .orderBy('created_at');
    console.log(
      `${rows.length} approved member(s) without a document expiry date (${execute ? 'EXECUTE' : 'dry run'}, ${env})`,
    );

    for (const row of rows) {
      if (!row.kyc_session_id) {
        counts.missing++;
        console.log(`  ${row.id}: no Didit session`);
        continue;
      }
      await sleep(DELAY_MS);
      let expiresOn: string | null;
      try {
        const session = await didit.getSession(row.kyc_session_id);
        expiresOn =
          session?.status === 'Approved' ? session.documentExpiresOn : null;
      } catch (error) {
        counts.failed++;
        console.log(`  ${row.id}: lookup failed: ${(error as Error).message}`);
        continue;
      }
      if (!expiresOn) {
        counts.missing++;
        console.log(`  ${row.id}: Didit has no expiry date for the document`);
        continue;
      }

      // Already past and still approved: Didit's expiration mode for that
      // document is "Allow expired" (or it hasn't caught up). Stored anyway;
      // the reminder skips past dates
      const past = expiresOn < today;
      if (past) counts.expired++;
      console.log(
        `  ${row.id}: ${expiresOn}${past ? ' (already expired)' : ''}`,
      );
      if (!execute) continue;

      await db('user')
        .where({ id: row.id, kyc_session_id: row.kyc_session_id })
        .whereNull('kyc_document_expires_on')
        .update({ kyc_document_expires_on: expiresOn });
      counts.stored++;
    }
    console.log(
      `Done: ${counts.stored} stored, ${counts.expired} already expired, ${counts.missing} without a date, ${counts.failed} failed${execute ? '' : ' (dry run, nothing written)'}`,
    );
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
