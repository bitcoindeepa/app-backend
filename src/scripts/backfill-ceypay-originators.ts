/**
 * One-off: post every member CeyPay already knows (user.ceypay_user_id) with
 * the originator record built from their approved Didit ID. CeyPay keeps
 * users created before it required one as legacy, and refuses their new
 * off-ramps until they are re-posted. The sell flow also re-posts a member
 * on that refusal, so this only saves the first sale after the change a
 * round trip, and finds members whose KYC can't supply a record up front.
 *
 *   bun run backfill:ceypay-originators            # dry run: builds each record, posts nothing
 *   bun run backfill:ceypay-originators --execute  # posts them to CeyPay
 *
 * Uses the DB from .env / NODE_ENV, DIDIT_API_KEY / DIDIT_BASE_URL and the
 * CEYPAY_API_* credentials. Prints no identity details.
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import { knex as createKnex, type Knex } from 'knex';
import config from '../../knexfile';
import { DiditService } from '../modules/didit/didit.service';
import { CeyPayService } from '../modules/ceypay/ceypay.service';
import { postCeyPayOriginator } from '../modules/ceypay/ceypay-originator.service';
import {
  OriginatorUnavailableError,
  originatorFromDecision,
} from '../modules/ceypay/originator';

const DELAY_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row {
  id: string;
  kyc_status: string;
  kyc_session_id: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
}

async function main() {
  const execute = process.argv.includes('--execute');
  const env = process.env.NODE_ENV || 'development';
  const db: Knex = createKnex((config as Record<string, Knex.Config>)[env]);
  const didit = new DiditService(new ConfigService());
  const ceyPay = new CeyPayService();
  const counts = { posted: 0, ready: 0, unavailable: 0, failed: 0 };

  try {
    const rows = await db<Row>('user')
      .select(
        'id',
        'kyc_status',
        'kyc_session_id',
        'address',
        'city',
        'country',
      )
      .whereNotNull('ceypay_user_id')
      .orderBy('created_at');
    console.log(
      `${rows.length} member(s) registered with CeyPay (${execute ? 'EXECUTE' : 'dry run'}, ${env})`,
    );

    for (const row of rows) {
      await sleep(DELAY_MS);
      try {
        if (execute) {
          await postCeyPayOriginator(db, didit, ceyPay, row.id);
          counts.posted++;
          console.log(`  ${row.id}: posted`);
        } else {
          if (row.kyc_status !== 'APPROVED' || !row.kyc_session_id) {
            throw new OriginatorUnavailableError(
              `KYC is ${row.kyc_status}${row.kyc_session_id ? '' : ', no Didit session'}`,
            );
          }
          const decision = await didit.getDecision(row.kyc_session_id);
          const o = originatorFromDecision(decision, row.kyc_session_id, row);
          counts.ready++;
          console.log(`  ${row.id}: ready (${o.idType}, ${o.nationality})`);
        }
      } catch (error) {
        if (error instanceof OriginatorUnavailableError) {
          counts.unavailable++;
          console.log(`  ${row.id}: can't build a record: ${error.message}`);
        } else {
          counts.failed++;
          console.log(`  ${row.id}: failed: ${(error as Error).message}`);
        }
      }
    }
    console.log(
      `Done: ${execute ? `${counts.posted} posted` : `${counts.ready} ready`}, ${counts.unavailable} without a usable KYC record, ${counts.failed} failed${execute ? '' : ' (dry run, nothing posted)'}`,
    );
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
