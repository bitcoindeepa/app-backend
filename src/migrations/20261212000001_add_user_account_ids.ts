import type { Knex } from 'knex';

// Members get the IDs the move to CeyPass needs, next to user.id (which never
// changes):
// - account_id: the UUID the bot also uses for the member's wallet. For a
//   Telegram member it is uuidv5 of their Telegram ID (member-id.ts), worked
//   out here for everyone already signed up.
// - telegram_id: the Telegram ID as its own column; null for members who join
//   without Telegram (their user.id is then their account ID).
// - ceypass_link_id: the member's CeyPass link (`lnk_...`, the sign-in token's
//   link_id), set on their first Sign in with CeyPass.
//
// All nullable: the previous release keeps inserting members without them
// while this runs, and the app works the same values out from user.id
// (accountIdOf / telegramIdOf) when a row has none. Logins fill them in.

// Frozen copy of member-id.ts's ACCOUNT_ID_NAMESPACE (migrations don't import
// app code). Never change it: every wallet's account ID depends on it.
const ACCOUNT_ID_NAMESPACE = '484eb627-3584-4d97-af4a-5f90609c1f57';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.uuid('account_id').nullable().unique();
    table.bigInteger('telegram_id').nullable().unique();
    table.text('ceypass_link_id').nullable().unique();
  });

  // uuid_generate_v5 is uuid-ossp's (created by the package table's
  // migration); the same namespace as the bot and member-id.ts. Every id today is a
  // Telegram ID (at most 19 digits fits a bigint; Telegram's are 52 bits).
  await knex.raw(
    `UPDATE "user"
        SET account_id = uuid_generate_v5(?::uuid, id),
            telegram_id = id::bigint
      WHERE id ~ '^[1-9][0-9]{0,18}$'
        AND account_id IS NULL`,
    [ACCOUNT_ID_NAMESPACE],
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('user', (table) => {
    table.dropColumn('ceypass_link_id');
    table.dropColumn('telegram_id');
    table.dropColumn('account_id');
  });
}
