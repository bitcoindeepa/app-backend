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
 * Run it only after the bot's dev → main release: a re-keyed member is named
 * to the bot by their account ID, which older bots refuse (they read only
 * Telegram IDs), so balances, sends and sales would break for them. Before
 * anything is written the script asks the bot (one read, GET
 * /api/v1/p2p/me for a member about to be re-keyed, by account ID; see
 * rekey-bot-probe.ts), and the dry run prints that answer too. --execute
 * refuses unless the bot found the member by account ID. Needs the bot API
 * env (BITCOINDEEPA_API_URL, BITCOINDEEPA_PRIVATE_KEY_PEM) and a host the
 * bot's P2P allowlist lets in, so run it where the app runs. When the bot
 * can't be asked from there (or none of the probed members has a wallet),
 * check the bot's release by hand and add --bot-accepts-account-ids; it
 * never overrides a bot that answered it doesn't take account IDs.
 *
 * Uses the DB from .env / NODE_ENV. A rollback to a release from before this
 * PR after --execute breaks Telegram login for re-keyed members (it looks
 * them up by user.id = Telegram ID).
 */
import 'dotenv/config';
import { knex as createKnex, type Knex } from 'knex';
import config from '../../knexfile';
import { P2pBotClient } from '../modules/p2p/p2p-bot.client';
import {
  executeBlockedReason,
  probeBotAcceptsAccountIds,
} from '../modules/user/rekey-bot-probe';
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
    if (ids.length === 0) return;
    const probe = await probeBotAcceptsAccountIds(new P2pBotClient(), ids);
    console.log(`Bot accepts account IDs: ${probe.outcome} (${probe.detail})`);
    if (execute) {
      const blocked = executeBlockedReason(probe, {
        botAcceptsAccountIds: process.argv.includes(
          '--bot-accepts-account-ids',
        ),
      });
      if (blocked) {
        console.error(`Not re-keying anyone: ${blocked}`);
        process.exitCode = 1;
        return;
      }
    }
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
