import type { Knex } from 'knex';

// The web app no longer asks for the passkey on open unless the member turns
// it on. Existing members are moved too: "true" was the default, so a choice
// can't be told apart from it. Sends and sale payments still need a passkey
// approval each.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.raw(
    'ALTER TABLE "user" ALTER COLUMN passkey_lock_on_open SET DEFAULT false',
  );
  await knex('user')
    .where('passkey_lock_on_open', true)
    .update({ passkey_lock_on_open: false });
}

// Only the default goes back: members' earlier values aren't kept
export async function down(knex: Knex): Promise<void> {
  await knex.schema.raw(
    'ALTER TABLE "user" ALTER COLUMN passkey_lock_on_open SET DEFAULT true',
  );
}
