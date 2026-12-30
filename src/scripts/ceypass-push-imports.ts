/**
 * Pushes to CeyPass what we verified for every linked, not retired member
 * not pushed yet: their Didit KYC and the bank accounts we verified
 * ourselves (`ceypass-import.ts`, the same push the app makes at connect).
 * Members linked before the push existed get theirs this way; the app also
 * retries at Mini App launch, so this only saves them waiting for it.
 *
 *   bun run ceypass:push-imports            # dry run: lists who would be pushed
 *   bun run ceypass:push-imports --execute  # pushes them, one member at a time
 *
 * Uses the DB from .env / NODE_ENV, CEYPASS_URL / CEYPASS_API_KEY,
 * CEYPASS_DIDIT_APP_ID, DIDIT_API_KEY / DIDIT_BASE_URL and R2. Idempotent:
 * final answers are recorded and never sent again. Prints no identity details.
 */
import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import { knex as createKnex, type Knex } from 'knex';
import config from '../../knexfile';
import { DiditService } from '../modules/didit/didit.service';
import { R2StorageService } from '../modules/storage/r2-storage.service';
import { CeyPassApiService } from '../modules/ceypass/ceypass-api.service';
import {
  banksToPush,
  diditKycToPush,
  membersWithImportsToPush,
  pushImports,
} from '../modules/ceypass/ceypass-import';

const DELAY_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface PushSummary {
  members: number;
  pushed: number;
  retryLater: number;
  failed: number;
  /** What was recorded, counted (`kyc:attached`, `bank:duplicate`, ...) */
  answers: Record<string, number>;
}

export async function run(
  db: Knex,
  {
    execute,
    log = console.log,
    ceypass = new CeyPassApiService(),
    didit = new DiditService(new ConfigService()),
    storage = new R2StorageService(),
    delayMs = DELAY_MS,
  }: {
    execute: boolean;
    log?: (line: string) => void;
    ceypass?: Pick<CeyPassApiService, 'importKyc' | 'importBankAccount'>;
    didit?: Pick<DiditService, 'createShareToken'>;
    storage?: Pick<R2StorageService, 'getObject'>;
    delayMs?: number;
  },
): Promise<PushSummary> {
  const summary: PushSummary = {
    members: 0,
    pushed: 0,
    retryLater: 0,
    failed: 0,
    answers: {},
  };
  const ids = await membersWithImportsToPush(db);
  summary.members = ids.length;
  log(
    `${ids.length} linked member(s) with something to push to CeyPass (${execute ? 'EXECUTE' : 'dry run'})`,
  );
  for (const id of ids) {
    if (!execute) {
      const kyc = !!(await diditKycToPush(
        db('user').where('user.id', id),
      ).first('user.id'));
      const banks = (await banksToPush(db, id)).length;
      log(`  ${id}: ${kyc ? 'KYC + ' : ''}${banks} bank account(s)`);
      continue;
    }
    try {
      const result = await pushImports(
        {
          knex: db,
          ceypass,
          didit,
          storage,
          diditAppId: process.env.CEYPASS_DIDIT_APP_ID || undefined,
          log: () => undefined,
        },
        id,
      );
      const recorded = [
        ...(result.kyc ? [`kyc:${result.kyc}`] : []),
        ...result.banks.map((b) => `bank:${b.result}`),
      ];
      for (const answer of recorded) {
        summary.answers[answer] = (summary.answers[answer] ?? 0) + 1;
      }
      if (result.retryLater) summary.retryLater++;
      if (recorded.length > 0) summary.pushed++;
      log(
        `  ${id}: ${recorded.join(', ') || 'nothing final'}${result.retryLater ? ' (rest not answered: run again later)' : ''}`,
      );
      for (const notice of result.notices) log(`    ! ${notice.message}`);
    } catch (error) {
      summary.failed++;
      log(`  ${id}: failed (${(error as Error).message})`);
    }
    if (delayMs > 0) await sleep(delayMs);
  }
  if (execute) {
    const answers = Object.entries(summary.answers)
      .map(([k, n]) => `${k} ${n}`)
      .join(', ');
    log(
      `Done: ${summary.pushed} member(s) pushed, ${summary.retryLater} to run again, ${summary.failed} failed${answers ? ` (${answers})` : ''}`,
    );
  } else {
    log('Dry run, nothing sent or written');
  }
  return summary;
}

async function main() {
  const execute = process.argv.includes('--execute');
  const env = process.env.NODE_ENV || 'development';
  const db: Knex = createKnex((config as Record<string, Knex.Config>)[env]);
  try {
    if (execute && !process.env.CEYPASS_DIDIT_APP_ID) {
      console.warn(
        'CEYPASS_DIDIT_APP_ID is not set: KYC is not pushed, and bank accounts of members with Didit KYC wait for it',
      );
    }
    console.log(`Database: ${env}`);
    const summary = await run(db, { execute });
    if (summary.failed > 0 || summary.retryLater > 0) process.exitCode = 2;
  } finally {
    await db.destroy();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
