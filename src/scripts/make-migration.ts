/**
 * Creates a migration whose name sorts after every existing one (#84):
 * like `npx knex migrate:make`, but while the newest file is dated in the
 * future it uses the newest timestamp + 1 s instead of the current time.
 *
 * "Every existing one" includes origin/dev and origin/main (when fetched),
 * not only this checkout: a hotfix migration made on main must also sort
 * after dev's newest, or the back-merge into dev can't pass the order check
 * (and by then it has run in production, so it can't be renamed).
 *
 *   bun run migration:make add_something
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { MIGRATION_FILE, nextMigrationPrefix } from '../utils/migration-order';

const DIR = path.resolve('src/migrations');
const BRANCHES = ['origin/dev', 'origin/main'];

/** A branch's migrations; none when the ref isn't fetched (best effort) */
function migrationsOn(ref: string): string[] {
  try {
    return execFileSync(
      'git',
      ['ls-tree', '--name-only', `${ref}:src/migrations`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
      .split('\n')
      .filter(Boolean);
  } catch {
    console.warn(`(${ref} not found: run git fetch to include its migrations)`);
    return [];
  }
}

const name = process.argv[2];
if (!name || !/^[a-z0-9_]+$/.test(name)) {
  console.error('usage: migration:make <snake_case_name>');
  process.exit(2);
}
const existing = [
  ...fs.readdirSync(DIR),
  ...BRANCHES.flatMap(migrationsOn),
].filter((f) => MIGRATION_FILE.test(f));
const file = `${nextMigrationPrefix(existing)}_${name}.ts`;
fs.writeFileSync(
  path.join(DIR, file),
  `import type { Knex } from 'knex';

// Compatible with the previous release: it keeps serving while this runs,
// and a rollback starts it against the new schema.
export async function up(knex: Knex): Promise<void> {}

export async function down(knex: Knex): Promise<void> {}
`,
);
console.log(`Created src/migrations/${file}`);
