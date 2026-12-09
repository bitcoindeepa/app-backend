/**
 * CI check for migration order (#84): every migration this change adds must
 * sort after every migration on the base, and none on the base may be
 * renamed or removed (a database that applied it would run it again, or
 * stop recognising it).
 *
 *   ts-node src/scripts/check-migration-order.ts <base-ref> [<production-ref>]
 *
 * CI runs it against the PR's base branch, and on every push to dev/main
 * against the commit before the push: that second run catches two PRs that
 * each passed on their own but were merged in the wrong order.
 *
 * <production-ref> lists the migrations already applied in production: CI
 * passes origin/main, or on a push to main the commit before the push (the
 * pushed migrations haven't run yet). A back-merge of main into dev brings hotfix migrations that may
 * sort before dev's newest; they can't be renamed, so they only warn.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { checkMigrationOrder, newestMigration } from '../utils/migration-order';

const DIR = 'src/migrations';

const migrationsAt = (ref: string): string[] =>
  execFileSync('git', ['ls-tree', '--name-only', `${ref}:${DIR}`], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);

function main(): number {
  const [base, productionRef] = process.argv.slice(2);
  if (!base) {
    console.error('usage: check-migration-order <base-ref> [<production-ref>]');
    return 2;
  }
  const headNames = fs
    .readdirSync(path.resolve(DIR))
    .filter((f) => f.endsWith('.ts'));
  const { problems, warnings, added } = checkMigrationOrder({
    base,
    baseNames: migrationsAt(base),
    headNames,
    production: productionRef ? migrationsAt(productionRef) : [],
  });

  for (const w of warnings) console.warn(`Warning: ${w}`);
  if (problems.length) {
    console.error(`Migration order check failed against ${base}:`);
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log(
    `Migration order OK against ${base} (${added.length} added, newest ${newestMigration(headNames)})`,
  );
  return 0;
}

process.exit(main());
