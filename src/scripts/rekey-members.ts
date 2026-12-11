/**
 * One-off: give every Telegram member their account ID as `user.id` (one
 * member = one ID; see src/modules/user/member-id.ts and rekey-members.ts).
 * Run after the release with migration 20261214000004 (FKs ON UPDATE
 * CASCADE) is live. Safe while the app serves: one member per short
 * transaction, idempotent, and a member whose row is busy is skipped (run it
 * again).
 *
 *   bun run rekey:members            # dry run: prints what it would do
 *   bun run rekey:members --execute  # writes
 *
 * Uses the DB from .env / NODE_ENV. A rollback to a release from before this
 * PR after --execute breaks Telegram login for re-keyed members (it looks
 * them up by user.id = Telegram ID).
 */
import 'dotenv/config';
import { knex as createKnex, type Knex } from 'knex';
import config from '../../knexfile';
import {
  membersToRekey,
  rekeyMember,
  type RekeyResult,
} from '../modules/user/rekey-members';

async function main() {
  const execute = process.argv.includes('--execute');
  const env = process.env.NODE_ENV || 'development';
  const db: Knex = createKnex((config as Record<string, Knex.Config>)[env]);
  const counts: Record<RekeyResult['outcome'], number> = {
    rekeyed: 0,
    would_rekey: 0,
    skipped: 0,
    busy: 0,
    gone: 0,
  };
  try {
    const ids = await membersToRekey(db);
    console.log(
      `${ids.length} member(s) whose id is still their Telegram ID (${execute ? 'EXECUTE' : 'dry run'}, ${env})`,
    );
    for (const id of ids) {
      const result = await rekeyMember(db, id, { execute });
      counts[result.outcome]++;
      if (result.outcome !== 'rekeyed' && result.outcome !== 'would_rekey') {
        console.log(
          `  ${id}: ${result.outcome}${result.reason ? ` (${result.reason})` : ''}`,
        );
      } else if (!execute) {
        console.log(`  ${id} -> ${result.newId}`);
      }
    }
    console.log(
      `Done: ${counts.rekeyed} re-keyed, ${counts.would_rekey} to re-key, ${counts.skipped} skipped (check them), ${counts.busy} busy (run again), ${counts.gone} gone${execute ? '' : ' (dry run, nothing written)'}`,
    );
    if (counts.skipped > 0 || counts.busy > 0) process.exitCode = 2;
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
