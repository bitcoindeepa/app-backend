/**
 * CI check for migration order (#84): every migration this change adds must
 * sort after every migration on the base, and none on the base may be
 * renamed or removed (a database that applied it would run it again, or
 * stop recognising it).
 *
 *   ts-node src/scripts/check-migration-order.ts <base-ref>
 *
 * CI runs it against the PR's base branch, and on every push to dev/main
 * against the commit before the push: that second run catches two PRs that
 * each passed on their own but were merged in the wrong order.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  duplicateTimestamps,
  malformedMigrations,
  newestMigration,
  nextMigrationPrefix,
  outOfOrder,
} from '../utils/migration-order';

const DIR = 'src/migrations';

function main(): number {
  const base = process.argv[2];
  if (!base) {
    console.error('usage: check-migration-order <base-ref>');
    return 2;
  }
  const baseNames = execFileSync(
    'git',
    ['ls-tree', '--name-only', `${base}:${DIR}`],
    { encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean);
  const headNames = fs
    .readdirSync(path.resolve(DIR))
    .filter((f) => f.endsWith('.ts'));
  const added = headNames.filter((n) => !baseNames.includes(n));
  const removed = baseNames.filter((n) => !headNames.includes(n));

  const problems: string[] = [];
  for (const name of malformedMigrations(added)) {
    problems.push(`${name}: name must be YYYYMMDDhhmmss_snake_case.ts`);
  }
  for (const ts of duplicateTimestamps(headNames)) {
    problems.push(`timestamp ${ts} is used by more than one migration`);
  }
  const late = outOfOrder(added, baseNames);
  if (late.length) {
    const prefix = nextMigrationPrefix(headNames);
    for (const name of late) {
      problems.push(
        `${name} sorts before ${newestMigration(baseNames)}.ts on ${base}: ` +
          `a database that already applied that one would run this after it. ` +
          `Rename it to start with ${prefix} (or later).`,
      );
    }
  }
  for (const name of removed) {
    problems.push(
      `${name} exists on ${base} but not here: never rename or delete a migration that may be applied`,
    );
  }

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
