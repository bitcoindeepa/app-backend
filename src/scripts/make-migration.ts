/**
 * Creates a migration whose name sorts after every existing one (#84):
 * like `npx knex migrate:make`, but while the newest file is dated in the
 * future it uses the newest timestamp + 1 s instead of the current time.
 *
 *   bun run migration:make add_something
 */
import * as fs from 'fs';
import * as path from 'path';
import { MIGRATION_FILE, nextMigrationPrefix } from '../utils/migration-order';

const DIR = path.resolve('src/migrations');
const name = process.argv[2];
if (!name || !/^[a-z0-9_]+$/.test(name)) {
  console.error('usage: migration:make <snake_case_name>');
  process.exit(2);
}
const existing = fs.readdirSync(DIR).filter((f) => MIGRATION_FILE.test(f));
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
